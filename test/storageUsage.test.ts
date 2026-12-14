import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { DATA_FILES_KEY } from "../src/background/engine/dataFiles";
import { PACKAGE_MODULES_KEY, PACKAGE_TYPINGS_KEY } from "../src/shared/packageImports";

function makeArea(initial: Record<string, any> = {}, quota?: number) {
    const store: Record<string, any> = { ...initial };
    return {
        store,
        area: {
            ...(quota ? { QUOTA_BYTES: quota } : {}),
            get(keys: any, cb?: (d: any) => void) {
                let out: Record<string, any>;
                if (keys === null || keys === undefined) out = { ...store };
                else if (typeof keys === "string") out = keys in store ? { [keys]: store[keys] } : {};
                else if (Array.isArray(keys)) {
                    out = {};
                    for (const k of keys) if (k in store) out[k] = store[k];
                } else {
                    out = { ...keys };
                    for (const k of Object.keys(keys)) if (k in store) out[k] = store[k];
                }
                if (cb) {
                    cb(out);
                    return;
                }
                return Promise.resolve(out);
            },
            set(items: Record<string, any>, cb?: () => void) {
                Object.assign(store, items);
                if (cb) {
                    cb();
                    return;
                }
                return Promise.resolve();
            },
            remove(keys: string | string[], cb?: () => void) {
                for (const k of Array.isArray(keys) ? keys : [keys]) delete store[k];
                if (cb) {
                    cb();
                    return;
                }
                return Promise.resolve();
            },
        },
    };
}

describe("storageUsage", () => {
    let local: ReturnType<typeof makeArea>;
    let session: ReturnType<typeof makeArea>;

    beforeEach(async () => {
        vi.resetModules();
        (globalThis as any).indexedDB = new IDBFactory();
        const pkgJson = JSON.stringify({
            name: "alpha-tweak",
            dependencies: { tangitweak: "^0.43.0", dayjs: "1.11.13" },
        });
        const dayjsUrl = "https://unpkg.com/dayjs@1.11.13";
        local = makeArea({
            resScripts: {
                s1: { id: "s1", code: `import dayjs from "dayjs";\nimport { x } from "./helper";\nexport default x;`, enabled: true, createdAt: 1, updatedAt: 1, error: null, meta: { name: "alpha/index", active: true, routes: [] } },
                s2: { id: "s2", code: `export const x = "${"a".repeat(400)}";`, enabled: true, createdAt: 1, updatedAt: 1, error: null, meta: { name: "alpha/helper", active: false, routes: [] } },
                s3: { id: "s3", code: `console.log("standalone");`, enabled: false, createdAt: 1, updatedAt: 1, error: null, meta: { name: "beta", active: false, routes: [] } },
            },
            resScriptOrder: ["s1", "s2", "s3"],
            [DATA_FILES_KEY]: {
                d1: { id: "d1", path: "alpha/package.json", text: pkgJson, savedAt: 1 },
                d2: { id: "d2", path: "alpha/data.json", text: JSON.stringify({ payload: "z".repeat(600) }), savedAt: 1 },
                d3: { id: "d3", path: "loose.json", text: JSON.stringify({ loose: true }), savedAt: 1 },
            },
            resParams: { s1: { limit: 10 } },
            [PACKAGE_MODULES_KEY]: {
                aliases: { [dayjsUrl]: `${dayjsUrl}/dayjs.min.js` },
                modules: { [`${dayjsUrl}/dayjs.min.js`]: { js: "module.exports = {};", requires: {} } },
            },
            [PACKAGE_TYPINGS_KEY]: {
                files: { "unpkg.com/dayjs@1.11.13/index.d.ts": "export default function dayjs(): any;" },
                tops: { [dayjsUrl]: ["unpkg.com/dayjs@1.11.13/index.d.ts"] },
            },
            resAnalyzeCache: { s1: { closureSig: "abc", analyzed: { meta: { name: "alpha/index" }, paramDefs: {}, error: null, deps: [] } } },
        });
        session = makeArea(
            {
                ttPages: { p1: { tabId: 1 } },
            },
            10 * 1024 * 1024
        );
        (globalThis as any).chrome = {
            runtime: { lastError: undefined, getURL: (p: string) => `chrome-extension://test/${p}` },
            storage: {
                local: { ...local.area, onChanged: { addListener: () => {} } },
                session: session.area,
            },
            tabs: { query: (_q: any, cb: any) => cb([]) },
        };
        const storeDb = await import("../src/background/engine/storeDb");
        await storeDb.set("s1", "$store:prefs", { theme: "dark", items: [1, 2, 3] });
        await storeDb.set("deleted-id", "stale", "x".repeat(300));
    });

    it("collects global and per-tweak storage/memory breakdown with shared package attribution", async () => {
        const { collectStorageUsage } = await import("../src/background/storageUsage");
        const snapshots = await import("../src/background/engine/snapshots");
        await snapshots.setMany({
            "ttStores.s1": { v: 2, keys: ["prefs", "log@1.1.a"] },
            "ttStores.s1.prefs": { rev: 1, data: { theme: "dark" } },
            "ttStores.s1.log@1.1.a": { rev: 2, data: { payload: "y".repeat(500) } },
        });
        const report = await collectStorageUsage();

        expect(report.summary.localBytes).toBeGreaterThan(0);
        expect(report.summary.sessionBytes).toBeGreaterThan(0);
        expect(report.summary.sessionQuota).toBe(10 * 1024 * 1024);
        expect(report.counts.orphanStores).toBe(1);
        expect(report.counts.orphanBytes).toBeGreaterThan(300);

        // Global buckets cover persistent storage, session cache, and live memory
        const orphanBucket = report.global.find((b) => b.id === "orphans");
        expect(orphanBucket?.warn).toBe(true);
        expect(report.global.find((b) => b.id === "analyzeCache")?.count).toBe(1);
        expect(report.global.find((b) => b.id === "sessionStores")?.count).toBe(3);

        // Per-tweak groups alpha/index + alpha/helper + alpha/*.json under "alpha-tweak"
        const alpha = report.tweaks.find((t) => t.name === "alpha-tweak");
        expect(alpha).toBeDefined();
        expect(alpha!.scriptCount).toBe(2);
        expect(alpha!.fileCount).toBe(2);
        expect(alpha!.codeBytes).toBeGreaterThan(400);
        expect(alpha!.filesBytes).toBeGreaterThan(600);
        expect(alpha!.storeDiskBytes).toBeGreaterThan(0);
        expect(alpha!.sessionBytes).toBeGreaterThan(500);
        expect(alpha!.sharedPackageCount).toBe(1);
        expect(alpha!.sharedPackageBytes).toBeGreaterThan(0);

        const beta = report.tweaks.find((t) => t.name === "beta");
        expect(beta).toBeDefined();
        expect(beta!.enabled).toBe(false);

        const unbundled = report.tweaks.find((t) => t.id === "__unbundled__");
        expect(unbundled?.fileCount).toBe(1);

        // Sorted largest-first
        expect(report.tweaks[0].id).toBe(alpha!.id);
    });

    it("lists each tweak's stores over 256 KB, biggest first", async () => {
        await (await import("../src/background/engine/storeDb")).set("s1", "$store:seen", { ids: "x".repeat(300 * 1024) });
        const { collectStorageUsage } = await import("../src/background/storageUsage");
        const report = await collectStorageUsage();
        const alpha = report.tweaks.find((t) => t.name === "alpha-tweak")!;
        expect(alpha.bigStores).toEqual([{ name: "seen", scope: "global", bytes: expect.any(Number) }]);
        expect(alpha.bigStores![0].bytes).toBeGreaterThan(300 * 1024);
        expect(report.tweaks.find((t) => t.name === "beta")!.bigStores).toBeUndefined();
    });

    it("cleanupStorage('caches') clears analyze cache and orphaned script storage without touching active tweaks", async () => {
        const { cleanupStorage } = await import("../src/background/storageUsage");
        const after = await cleanupStorage("caches");

        expect(after.counts.orphanStores).toBe(0);
        const storeDb = await import("../src/background/engine/storeDb");
        expect(Object.keys(await storeDb.all())).toEqual(["s1"]);
        expect(local.store.resAnalyzeCache).toBeUndefined();
        expect(after.tweaks.find((t) => t.name === "alpha-tweak")?.storeDiskBytes).toBeGreaterThan(0);
    });

    it("cleanupStorage('caches') keeps every tweak's data when the script list can't be read", async () => {
        const { cleanupStorage } = await import("../src/background/storageUsage");
        const chromeApi = (globalThis as any).chrome;
        const get = chromeApi.storage.local.get;
        let failNext = true;
        chromeApi.storage.local.get = (keys: any, cb?: (d: any) => void) => {
            if (keys === null && cb && failNext) {
                failNext = false;
                chromeApi.runtime.lastError = { message: "read failed" };
                cb({});
                chromeApi.runtime.lastError = undefined;
                return;
            }
            return get(keys, cb);
        };
        await cleanupStorage("caches");
        const storeDb = await import("../src/background/engine/storeDb");
        expect(Object.keys(await storeDb.all()).sort()).toEqual(["deleted-id", "s1"]);
    });

    it("sizes the engine's in-memory caches: each parsed AST node and each wide-char string", async () => {
        const { parseScriptSource } = await import("../src/shared/scriptSource");
        const { codeOnlyCached } = await import("../src/shared/codeScan");
        const { collectStorageUsage } = await import("../src/background/storageUsage");
        const row = (r: { global: { id: string; bytes: number; count?: number }[] }, id: string) => r.global.find((b) => b.id === id)!;

        const before = await collectStorageUsage();
        // 200 × (export, declaration, declarator, id, call, callee, 2 literals) = 1,600 nodes
        parseScriptSource(Array.from({ length: 200 }, (_, i) => `export const v${i} = f(${i}, "s${i}");`).join("\n"));
        codeOnlyCached("const π = 1;");
        const after = await collectStorageUsage();

        expect(row(after, "parseCache").count).toBe(row(before, "parseCache").count! + 1);
        expect(row(after, "parseCache").bytes - row(before, "parseCache").bytes).toBeGreaterThanOrEqual(1600 * 150);
        expect(row(after, "codeScanCache").bytes - row(before, "codeScanCache").bytes).toBe(2 * "const π = 1;".length);
        const caches = after.global.filter((b) => b.kind === "cache");
        expect(caches.map((b) => b.id)).toEqual(["parseCache", "codeScanCache", "onSiteCode", "minifiedCode", "reloadSignatures", "packagesInMemory", "supportFiles"]);
        expect(after.summary.cacheBytes).toBe(caches.reduce((n, b) => n + b.bytes, 0));
    });

    it("onSite code counts a package unit once, however many tweaks register it", async () => {
        const pkg = "P".repeat(10_000);
        vi.doMock("../src/background/userScripts", async (orig) => ({
            ...(await orig<typeof import("../src/background/userScripts")>()),
            wantedSite: () => [
                { id: "a", routes: [], units: ["a-own", pkg] },
                { id: "b", routes: [], units: ["b-own", pkg] },
            ],
        }));
        const { collectStorageUsage } = await import("../src/background/storageUsage");
        const row = (await collectStorageUsage()).global.find((b) => b.id === "onSiteCode")!;
        expect(row.bytes).toBe(10_000 + 2 * "a-own".length);
        expect(row.detail).toBe("2 scripts, 3 units");
    });
});

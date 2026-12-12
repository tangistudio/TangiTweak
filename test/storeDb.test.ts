import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it, vi } from "vitest";

let local: Map<string, unknown>;
let failSet: ((items: Record<string, unknown>) => boolean) | null;

/** a fresh background over the same IndexedDB and chrome.storage.local: the service worker restarted */
const workerRestart = () => {
    vi.resetModules();
    return import("../src/background/engine/scriptStore");
};
const storeDb = () => import("../src/background/engine/storeDb");

beforeEach(() => {
    (globalThis as any).indexedDB = new IDBFactory();
    local = new Map();
    failSet = null;
    const pick = (k: any) => {
        const keys = k === null ? [...local.keys()] : Array.isArray(k) ? k : [k];
        return Object.fromEntries(keys.filter((x: string) => local.has(x)).map((x: string) => [x, structuredClone(local.get(x))]));
    };
    (globalThis as any).chrome = {
        storage: {
            local: {
                onChanged: { addListener: () => {} },
                get: (k: any, cb: any) => cb(pick(k)),
                set: (o: Record<string, unknown>, cb?: () => void) => {
                    if (failSet?.(o)) {
                        (globalThis as any).chrome.runtime.lastError = { message: "quota" };
                        cb?.();
                        (globalThis as any).chrome.runtime.lastError = undefined;
                        return;
                    }
                    for (const [k, v] of Object.entries(o)) local.set(k, structuredClone(v));
                    cb?.();
                },
                remove: (keys: string[], cb?: () => void) => (keys.forEach((k) => local.delete(k)), cb?.()),
            },
        },
        runtime: { lastError: undefined, sendMessage: () => {} },
    };
});

const OLD = {
    hits: 3,
    "$store:prefs": { theme: "dark", list: [1, 2, { deep: null }] },
    "$store:": ["scratch"],
};

describe("tweak data in IndexedDB", () => {
    it("moves the old resStore values over without loss, then removes them", async () => {
        local.set("resStore.s1", OLD);
        local.set("resStore.s2", { "$store:big": { text: "x".repeat(300_000) } });
        local.set("resParams", { s1: { p: 1 } });

        const s = await workerRestart();
        expect(await s.scriptStorageAll("s1")).toEqual(OLD);
        expect((await s.scriptStorageAll("s2"))["$store:big"].text.length).toBe(300_000);
        expect(await s.scriptStorageGet("s1", "hits")).toBe(3);

        expect([...local.keys()].sort()).toEqual(["resParams", "resStoresInIdb"]);
        // and it's there after another restart, read from IndexedDB alone
        const again = await workerRestart();
        expect(await again.scriptStorageAll("s1")).toEqual(OLD);
    });

    it("a move that stopped before the mark is done again on the next start, nothing lost or doubled", async () => {
        local.set("resStore.s1", OLD);
        failSet = (o) => "resStoresInIdb" in o;
        const first = await workerRestart();
        // couldn't finish: this run keeps using the old value
        expect(await first.scriptStorageAll("s1")).toEqual(OLD);
        const { getDebugBuffer } = await import("../src/shared/debugLog");
        expect(getDebugBuffer().find((e) => e.src === "stores")).toMatchObject({ level: "warn", msg: expect.stringContaining("stays in chrome.storage.local"), data: { error: "quota" } });
        await first.scriptStorageSet("s1", "hits", 4);
        expect((local.get("resStore.s1") as any).hits).toBe(4);

        failSet = null;
        const second = await workerRestart();
        expect(await second.scriptStorageAll("s1")).toEqual({ ...OLD, hits: 4 });
        expect(local.has("resStore.s1")).toBe(false);
    });

    it("old values found after the move are stale and only removed", async () => {
        local.set("resStoresInIdb", 1);
        local.set("resStore.s1", OLD);
        const s = await workerRestart();
        expect(await s.scriptStorageAll("s1")).toEqual({});
        expect(local.has("resStore.s1")).toBe(false);
    });

    it("writes one key at a time; the others aren't read or rewritten", async () => {
        const s = await workerRestart();
        await s.scriptStorageSet("s1", "$store:a", { n: 1 }, true);
        const db = await storeDb();
        const put = vi.spyOn(IDBObjectStore.prototype, "put");
        const getAll = vi.spyOn(IDBObjectStore.prototype, "getAll");
        await s.scriptStorageSet("s1", "$store:b", { n: 2 }, true);
        expect(put).toHaveBeenCalledTimes(1);
        expect(put.mock.calls[0][1]).toEqual(["s1", "$store:b"]);
        expect(getAll).not.toHaveBeenCalled();
        put.mockRestore();
        getAll.mockRestore();
        expect(await db.getAll("s1")).toEqual({ "$store:a": { n: 1 }, "$store:b": { n: 2 } });
    });

    it("sets and deletes made at once all land, in order", async () => {
        const s = await workerRestart();
        await Promise.all([s.scriptStorageSet("s1", "a", 1), s.scriptStorageSet("s1", "b", 2), s.scriptStorageDelete("s1", "a"), s.scriptStorageSet("s1", "c", 3)]);
        expect(await s.scriptStorageAll("s1")).toEqual({ b: 2, c: 3 });
    });

    it("keeps values as JSON, as chrome.storage did", async () => {
        const s = await workerRestart();
        await s.scriptStorageSet("s1", "when", { at: new Date(0), m: new Map([[1, 2]]), gone: undefined });
        expect(await s.scriptStorageGet("s1", "when")).toEqual({ at: "1970-01-01T00:00:00.000Z", m: {} });
        await s.scriptStorageSet("s1", "when", undefined);
        expect(await s.scriptStorageAll("s1")).toEqual({});
    });

    it("without IndexedDB, before the move, the old chrome.storage values stay in use", async () => {
        delete (globalThis as any).indexedDB;
        local.set("resStore.s1", OLD);
        const s = await workerRestart();
        await s.scriptStorageSet("s1", "hits", 5);
        expect(local.get("resStore.s1")).toEqual({ ...OLD, hits: 5 });
        expect(local.has("resStoresInIdb")).toBe(false);
    });

    it("without IndexedDB after the move, reads fail rather than show empty data", async () => {
        local.set("resStoresInIdb", 1);
        delete (globalThis as any).indexedDB;
        const s = await workerRestart();
        await expect(s.scriptStorageAll("s1")).rejects.toThrow(/IndexedDB/);
    });

    it("removeScripts drops only those scripts' keys", async () => {
        const s = await workerRestart();
        await s.scriptStorageSet("s1", "a", 1);
        await s.scriptStorageSet("s10", "a", 2);
        const db = await storeDb();
        await db.removeScripts(["s1"]);
        expect(await db.all()).toEqual({ s10: { a: 2 } });
    });
});

/**
 * Phase 1 incremental graph & background caches:
 * - scriptGraph computes per-script transitive closure signatures
 * - sandboxCore recompiles only dirty scripts (and their importers)
 * - compileHost primes analyze cache from compileManyForStorage and only asks
 *   the sandbox to analyze dirty / store-using scripts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import "../src/shared/transpile";
import { scriptGraph } from "../src/shared/moduleGraph";
import { rangeUrl } from "../src/shared/packageImports";
import { Endpoint } from "../src/shared/wire";

describe("scriptGraph", () => {
    it("editing a leaf invalidates only its transitive importers, not unrelated scripts", () => {
        const base = [
            { id: "leaf", name: "app/leaf", code: `export const v = 1;` },
            { id: "mid", name: "app/mid", code: `import { v } from "./leaf"; export const m = v + 1;` },
            { id: "entry", name: "app/entry", code: `import { m } from "./mid"; console.log(m);` },
            { id: "other", name: "other/index", code: `export const x = 42;` },
        ];
        const g1 = scriptGraph(base, {}, []);
        const g2 = scriptGraph(
            base.map((s) => (s.id === "leaf" ? { ...s, code: `export const v = 2;` } : s)),
            {},
            []
        );

        expect(g2.sigs.get("leaf")).not.toBe(g1.sigs.get("leaf"));
        expect(g2.sigs.get("mid")).not.toBe(g1.sigs.get("mid"));
        expect(g2.sigs.get("entry")).not.toBe(g1.sigs.get("entry"));
        expect(g2.sigs.get("other")).toBe(g1.sigs.get("other"));
        expect([...(g1.closures.get("entry") ?? [])].sort()).toEqual(["entry", "leaf", "mid"]);
    });

    it("handles cyclic imports deterministically and invalidates both sides on change", () => {
        const s1 = [
            { id: "a", name: "a", code: `import { b } from "./b"; export const a = 1; void b;` },
            { id: "b", name: "b", code: `import { a } from "./a"; export const b = 2; void a;` },
        ];
        const g1 = scriptGraph(s1, {}, []);
        const g2 = scriptGraph(
            [s1[0], { ...s1[1], code: `import { a } from "./a"; export const b = 3; void a;` }],
            {},
            []
        );
        expect(g2.sigs.get("a")).not.toBe(g1.sigs.get("a"));
        expect(g2.sigs.get("b")).not.toBe(g1.sigs.get("b"));
    });

    it("scopes param, data-file, package.json, package-module and missing-file invalidation", () => {
        const pkgUrl = rangeUrl("pkg", "1.0.0", "")!;
        const scripts = [
            { id: "a", name: "app/a", code: `import d from "./data.json"; import p from "pkg"; void d; void p;` },
            { id: "b", name: "other/b", code: `import m from "./missing"; void m;` },
        ];
        const data = [
            { path: "app/package.json", text: `{"dependencies":{"tangitweak":"^0.40.0","pkg":"1.0.0"}}` },
            { path: "app/data.json", text: `{"k":1}` },
        ];
        const pkgs = {
            aliases: {},
            modules: { [pkgUrl]: { js: `module.exports = 1;`, requires: {} } },
            failed: {},
        };
        const g0 = scriptGraph(scripts, { a: { n: 1 }, b: { n: 1 } }, data, pkgs);

        // param change on a leaves b untouched
        const gParam = scriptGraph(scripts, { a: { n: 2 }, b: { n: 1 } }, data, pkgs);
        expect(gParam.sigs.get("a")).not.toBe(g0.sigs.get("a"));
        expect(gParam.sigs.get("b")).toBe(g0.sigs.get("b"));

        // data file change leaves b untouched
        const gData = scriptGraph(scripts, { a: { n: 1 }, b: { n: 1 } }, [data[0], { path: "app/data.json", text: `{"k":2}` }], pkgs);
        expect(gData.sigs.get("a")).not.toBe(g0.sigs.get("a"));
        expect(gData.sigs.get("b")).toBe(g0.sigs.get("b"));

        // package module change leaves b untouched
        const gPkg = scriptGraph(scripts, { a: { n: 1 }, b: { n: 1 } }, data, {
            ...pkgs,
            modules: { [pkgUrl]: { js: `module.exports = 2;`, requires: {} } },
        });
        expect(gPkg.sigs.get("a")).not.toBe(g0.sigs.get("a"));
        expect(gPkg.sigs.get("b")).toBe(g0.sigs.get("b"));

        // creating previously missing file invalidates b, not a
        const gMissing = scriptGraph([...scripts, { id: "m", name: "other/missing", code: `export default 9;` }], { a: { n: 1 }, b: { n: 1 } }, data, pkgs);
        expect(gMissing.sigs.get("b")).not.toBe(g0.sigs.get("b"));
        expect(gMissing.sigs.get("a")).toBe(g0.sigs.get("a"));
    });
});

async function makeSandboxCaller() {
    vi.resetModules();
    const m = await import("../src/background/sandboxCore");
    const pending = new Map<string, (r: any) => void>();
    let seq = 0;
    const hostWire = new Endpoint((msg) => void m.receiveInSandbox({ kind: "wire", msg }));
    hostWire.handle("store.init", () => ({}));
    m.connectSandbox((raw) => {
        if (raw.kind === "sandboxResult") {
            pending.get(raw.reqId)?.(raw.result);
            pending.delete(raw.reqId);
        } else if (raw.kind === "reverse") {
            void m.receiveInSandbox({ kind: "reverseResult", reqId: raw.reqId, result: null });
        } else if (raw.kind === "wire") {
            hostWire.receive(raw.msg);
        }
    });
    return (payload: any): Promise<any> =>
        new Promise((resolve) => {
            const reqId = `req_${++seq}`;
            pending.set(reqId, resolve);
            void m.receiveInSandbox({ kind: "sandboxCall", reqId, payload });
        });
}

describe("sandboxCore incremental cache", () => {
    beforeEach(() => {
        (globalThis as any).__phase1Runs = { a: 0, b: 0 };
    });

    it("recompiles only the changed script and leaves unrelated scripts cached", async () => {
        const call = await makeSandboxCaller();
        const a1 = {
            id: "a",
            name: "a",
            enabled: true,
            updatedAt: 1,
            code: `import { tweak } from "tangitweak"; globalThis.__phase1Runs.a++; tweak.onSite("*://x.test/*", () => 1);`,
        };
        const b = {
            id: "b",
            name: "b",
            enabled: true,
            updatedAt: 1,
            code: `import { tweak } from "tangitweak"; globalThis.__phase1Runs.b++; tweak.onSite("*://y.test/*", () => 2);`,
        };

        await call({ op: "analyze", scripts: [a1, b], paramValues: {}, dataFiles: [], packages: { aliases: {}, modules: {}, failed: {} } });
        expect((globalThis as any).__phase1Runs).toEqual({ a: 1, b: 1 });

        const a2 = { ...a1, updatedAt: 2, code: `import { tweak } from "tangitweak"; globalThis.__phase1Runs.a++; tweak.onSite("*://x.test/*", () => 99);` };
        await call({ op: "analyze", scripts: [a2, b], paramValues: {}, dataFiles: [], packages: { aliases: {}, modules: {}, failed: {} } });
        expect((globalThis as any).__phase1Runs).toEqual({ a: 2, b: 1 });

        // scoped ids only evaluates/returns requested ids
        const scoped = await call({ op: "analyze", scripts: [a2, b], paramValues: {}, dataFiles: [], packages: { aliases: {}, modules: {}, failed: {} }, ids: ["a"] });
        expect(Object.keys(scoped.results)).toEqual(["a"]);
        expect((globalThis as any).__phase1Runs).toEqual({ a: 2, b: 1 });
    });

    it("invalidates an importer when its imported library changes, while keeping unrelated scripts cached", async () => {
        const call = await makeSandboxCaller();
        const lib1 = { id: "lib", name: "lib", enabled: false, updatedAt: 1, code: `export const host = "a.test";` };
        const imp = {
            id: "a",
            name: "a",
            enabled: true,
            updatedAt: 1,
            code: `import { tweak } from "tangitweak"; import { host } from "./lib"; globalThis.__phase1Runs.a++; tweak.onSite("*://" + host + "/*", () => {});`,
        };
        const other = {
            id: "b",
            name: "b",
            enabled: true,
            updatedAt: 1,
            code: `import { tweak } from "tangitweak"; globalThis.__phase1Runs.b++; tweak.onSite("*://other.test/*", () => {});`,
        };

        await call({ op: "analyze", scripts: [lib1, imp, other], paramValues: {}, dataFiles: [], packages: { aliases: {}, modules: {}, failed: {} } });
        expect((globalThis as any).__phase1Runs).toEqual({ a: 1, b: 1 });

        const lib2 = { ...lib1, updatedAt: 2, code: `export const host = "b.test";` };
        const res = await call({ op: "analyze", scripts: [lib2, imp, other], paramValues: {}, dataFiles: [], packages: { aliases: {}, modules: {}, failed: {} } });
        expect((globalThis as any).__phase1Runs).toEqual({ a: 2, b: 1 });
        expect(res.results.a.meta.routes[0].url).toEqual(["*://b.test/*"]);
    });
});

describe("compileHost analyze cache priming & partial analyze", () => {
    const origFactory = (globalThis as any).__ttSandboxLink;
    afterEach(() => {
        (globalThis as any).__ttSandboxLink = origFactory;
        vi.doUnmock("../src/background/engine/dataFiles");
        vi.doUnmock("../src/background/engine/packageImports");
        vi.doUnmock("../src/background/engine/stores");
        vi.doUnmock("../src/background/engine/logs");
        vi.unstubAllGlobals();
    });

    it("primes analyzeScripts from compileManyForStorage for store-free scripts and requests only store scripts", async () => {
        const sessionStore: Record<string, any> = {};
        vi.stubGlobal("chrome", {
            storage: {
                session: {
                    get: async (k: string) => ({ [k]: sessionStore[k] }),
                    set: async (v: any) => Object.assign(sessionStore, v),
                    remove: async (k: string) => {
                        delete sessionStore[k];
                    },
                },
            },
        });
        vi.resetModules();

        const rpcCalls: Array<{ op: string; ids?: string[] }> = [];
        (globalThis as any).__ttSandboxLink = (server: any) => {
            let inner: any;
            const hostWire = new Endpoint((msg) => inner.wire(msg));
            hostWire.handle("store.init", () => ({}));
            inner = origFactory({
                ...server,
                wire: (msg: any) => {
                    hostWire.receive(msg);
                    server.wire?.(msg);
                },
            });
            return {
                ...inner,
                call: (payload: any) => {
                    rpcCalls.push({ op: payload.op, ids: payload.ids });
                    return inner.call(payload);
                },
            };
        };

        const bundlePkg = { path: "app/package.json", text: `{"dependencies":{"tangitweak":"^0.40.0"}}` };
        const bundlePkg2 = { path: "app2/package.json", text: `{"dependencies":{"tangitweak":"^0.40.0"}}` };
        vi.doMock("../src/background/engine/dataFiles", () => ({
            ensureDataFiles: async () => [bundlePkg, bundlePkg2],
            dataFilesSig: () => "pkg",
        }));
        vi.doMock("../src/background/engine/packageImports", () => ({
            ensurePackages: async () => ({ aliases: {}, modules: {}, failed: {} }),
            loadPackages: async () => ({ aliases: {}, modules: {}, failed: {} }),
            packagesSnapshot: () => ({ aliases: {}, modules: {}, failed: {} }),
            packagesSig: () => "",
        }));
        vi.doMock("../src/background/engine/stores", () => ({
            SW_EPOCH: "e1",
            storeOwner: {
                init: async () => ({}),
                subscribe: () => () => {},
            },
        }));
        vi.doMock("../src/background/engine/logs", () => ({ log: () => {} }));

        const { compileManyForStorage, analyzeScripts } = await import("../src/background/compileHost");
        const plain = {
            id: "s1",
            name: "app/index",
            enabled: true,
            updatedAt: 1,
            code: `import { tweak } from "tangitweak"; tweak.onSite("*://plain.test/*", () => {});`,
            meta: { name: "app/index", match: [], active: true, routes: [] },
        };
        const stateful = {
            id: "s2",
            name: "app2/index",
            enabled: true,
            updatedAt: 1,
            code: `import { tweak } from "tangitweak"; const st = tweak.globalStore("s", { n: 1 }); tweak.onSite("*://state.test/*", () => st.get());`,
            meta: { name: "app2/index", match: [], active: true, routes: [] },
        };

        await compileManyForStorage([plain, stateful], ["s1", "s2"], {});
        rpcCalls.length = 0;

        const analyzed = await analyzeScripts([plain, stateful] as any, {});
        expect(analyzed.has("s1")).toBe(true);
        expect(analyzed.has("s2")).toBe(true);
        // s1 was primed by compileManyForStorage; only s2 needed sandbox analyze
        expect(rpcCalls).toEqual([{ op: "analyze", ids: ["s2"] }]);

        // Second analyzeScripts with no changes hits cache completely (0 sandbox RPCs)
        rpcCalls.length = 0;
        await analyzeScripts([plain, stateful] as any, {});
        expect(rpcCalls).toEqual([]);
    });
});

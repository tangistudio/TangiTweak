/**
 * saveScript resilience: when the MV3 sandbox compile RPC fails
 * (compileForStorage → the "sandbox compile failed" sentinel), the stored
 * script keeps its PREVIOUS meta/paramDefs instead of being corrupted into
 * one with no handlers (active: false). A failed toggle/edit must never
 * destroy the stored routes.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

const store: Record<string, any> = {};
(globalThis as any).chrome = {
    storage: {
        local: {
            onChanged: { addListener: () => {} },
            get: (k: any, cb: any) => {
                const keys = k === null ? Object.keys(store) : Array.isArray(k) ? k : [k];
                cb(Object.fromEntries(keys.filter((x: string) => x in store).map((x: string) => [x, structuredClone(store[x])])));
            },
            set: (o: any, cb?: any) => (Object.assign(store, structuredClone(o)), cb?.()),
        },
    },
    runtime: { lastError: undefined, sendMessage: () => {} },
};

let compileGate: Promise<unknown> = Promise.resolve();
/** the ids each compile was asked for */
const compileCalls: string[][] = [];
// compileForStorage is mocked per-test; saveScript imports it directly
const compileResult: any = { meta: { active: true, name: "x", match: ["*://*/*"], routes: [{ kind: "onRequest", index: 0, url: ["*://*/*"], exclude: [] }] }, paramDefs: { p: { type: "number", default: 1 } }, error: null };
vi.mock("../src/background/compileHost", () => ({
    compileForStorage: () => Promise.resolve(structuredClone(compileResult)),
    compileManyForStorage: (items: any[], ids: string[]) => (compileCalls.push(ids), compileGate.then(() => new Map(items.map((x) => [x.id, structuredClone(compileResult)])))),
    SANDBOX_COMPILE_FAILED: "sandbox compile failed",
}));

import { getScript, saveScript, saveScriptChecked, saveScriptsBatch, newId, scriptStorageAll, scriptStorageDelete, scriptStorageSet, setEnabled, setScriptLayer, loadScriptLayers, saveDataFile, saveDataFileChecked } from "../src/background/engine/scriptStore";
import { recordScriptError, getScriptProblems, clearScriptErrors } from "../src/background/engine/logs";
import { defaultMeta } from "../src/shared/metaParser";

describe("saveScript sandbox-failure resilience", () => {
    beforeEach(() => {
        for (const k of Object.keys(store)) delete store[k];
        compileResult.meta = { active: true, name: "x", match: ["*://*/*"], routes: [{ kind: "onRequest", index: 0, url: ["*://*/*"], exclude: [] }] };
        compileResult.paramDefs = { p: { type: "number", default: 1 } };
        compileResult.error = null;
    });

    it("a good save stores the compiled meta", async () => {
        const s = await saveScript({ id: newId(), name: "Good", code: "x" });
        expect(s.meta.active).toBe(true);
        expect(s.paramDefs?.p).toBeTruthy();
    });

    it("a failed sandbox compile keeps the previous meta/paramDefs", async () => {
        const id = newId();
        const good = await saveScript({ id, name: "Mine", code: "x" });
        compileResult.meta = { ...defaultMeta() }; // active: false
        compileResult.paramDefs = {};
        compileResult.error = "sandbox compile failed";
        const again = await saveScript({ id, code: "x" });
        expect(again.meta.active).toBe(true); // not corrupted to no handlers
        expect(again.meta.name).toBe("Mine"); // name kept
        expect(again.paramDefs?.p).toBeTruthy();
        expect(good.meta.active).toBe(true);
    });

    it("a first save with a failed sandbox compile stores defaults (nothing to keep)", async () => {
        compileResult.error = "sandbox compile failed";
        compileResult.meta = { ...defaultMeta() };
        const s = await saveScript({ id: newId(), name: "Fresh", code: "x" });
        expect(s.meta.active).toBe(false);
        expect(s.meta.name).toBe("Fresh"); // name still applies
        void s;
    });

    it("saveScriptsBatch clears runtime errors on dependants when an imported module changes", async () => {
        await clearScriptErrors();
        const lib = await saveScript({ id: newId(), name: "bonsai/shared/ui/top-layer", code: "export const v = 1;" });
        const mid = await saveScript({ id: newId(), name: "bonsai/features/cs", code: `import { v } from "../shared/ui/top-layer"; export const x = v;` });
        const entry = await saveScript({ id: newId(), name: "bonsai/index", code: `import { x } from "./features/cs"; console.log(x);` });
        recordScriptError(entry.id, "[bonsai/index] boom");
        await new Promise((r) => setTimeout(r, 350));
        expect((await getScriptProblems()).get(entry.id)).toBe("error");

        await saveScriptsBatch([{ id: lib.id, code: "export const v = 2;" }]);
        await new Promise((r) => setTimeout(r, 50));
        expect((await getScriptProblems()).has(entry.id)).toBe(false);
        void mid;
    });

    it("an aborted saveScriptsBatch rejects mid-compile and stores nothing", async () => {
        compileGate = new Promise(() => {}); // a compile that never ends
        const ctl = new AbortController();
        const saving = saveScriptsBatch([{ id: newId(), name: "a", code: "x" }], ctl.signal);
        await new Promise((r) => setTimeout(r, 20));
        ctl.abort(new DOMException("cancelled", "AbortError"));
        await expect(saving).rejects.toThrow("cancelled");
        expect(Object.keys(store.resScripts ?? {})).toEqual([]);
        compileGate = Promise.resolve();
    });

    it("serializes concurrent saveScript calls so neither write overwrites the other", async () => {
        let releaseFirst!: () => void;
        const firstGate = new Promise<void>((r) => (releaseFirst = r));
        let firstPaused = false;
        compileGate = new Promise<void>((r) => {
            void firstGate.then(r);
        });
        const idA = newId();
        const idB = newId();
        // Start first save (blocks inside compileManyForStorage)
        const pA = saveScript({ id: idA, name: "alpha", code: "export const a = 1;" });
        await new Promise((r) => setTimeout(r, 15));
        firstPaused = true;
        // Kick off second save while first is mid-compile; it must queue behind pA instead of racing on resScripts
        const pB = saveScript({ id: idB, name: "beta", code: "export const b = 2;" });
        expect(firstPaused).toBe(true);
        compileGate = Promise.resolve();
        releaseFirst();
        await Promise.all([pA, pB]);
        expect(Object.keys(store.resScripts ?? {}).sort()).toEqual([idA, idB].sort());
        expect(store.resScriptOrder).toContain(idA);
        expect(store.resScriptOrder).toContain(idB);
    });

    it("saveScriptsBatch of thousands of scripts finds dependants quickly", async () => {
        const batch = Array.from({ length: 4000 }, (_, i) => ({ id: "s" + i, name: "f/m" + i, code: `import "./m${(i + 1) % 10}";` }));
        const t0 = performance.now();
        await saveScriptsBatch(batch);
        expect(performance.now() - t0).toBeLessThan(2000);
    });
});

describe("saves and the write queue", () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    beforeEach(() => {
        for (const k of Object.keys(store)) delete store[k];
        compileGate = Promise.resolve();
    });

    it("a save over a text that moved on since the editor loaded it is a conflict, also when two saves race", async () => {
        const id = newId();
        await saveScript({ id, name: "alpha", code: "v0" });
        // two editors loaded v0; both save at once
        const [one, two] = await Promise.all([saveScriptChecked({ id, code: "v1" }, "v0"), saveScriptChecked({ id, code: "v2" }, "v0")]);
        expect([one, two].map((r: any) => r.conflict ?? r.code)).toEqual(["v1", "changed"]);
        expect((two as any).code).toBe("v1");
        expect((await getScript(id))!.code).toBe("v1");
        // the same text again isn't a conflict; a deleted script is one
        expect(((await saveScriptChecked({ id, code: "v1" }, "v0")) as any).code).toBe("v1");
        expect(await saveScriptChecked({ id: newId(), code: "x" }, "v0")).toEqual({ conflict: "deleted" });
    });

    it("data files: the same check", async () => {
        const d = await saveDataFile({ path: "a/cfg.json", text: "0" });
        const [one, two] = await Promise.all([saveDataFileChecked({ id: d.id, text: "1" }, "0"), saveDataFileChecked({ id: d.id, text: "2" }, "0")]);
        expect([(one as any).text, two]).toEqual(["1", { conflict: "changed", text: "1" }]);
    });

    it("two layer changes at once both land", async () => {
        await Promise.all([setScriptLayer("a", "base"), setScriptLayer("b", "override")]);
        expect(await loadScriptLayers()).toEqual({ a: "base", b: "override" });
    });

    it("a switch doesn't wait for another tweak's compile", async () => {
        const [a, b] = [newId(), newId()];
        await saveScript({ id: a, name: "alpha", code: "1" });
        await saveScript({ id: b, name: "beta", code: "1" });
        let release!: () => void;
        compileGate = new Promise<void>((r) => (release = r));
        const saving = saveScript({ id: a, code: "2" });
        await sleep(10);
        let switched = false;
        const switching = setEnabled(b, false).then(() => (switched = true));
        await sleep(20);
        expect(switched).toBe(true);
        release();
        await Promise.all([saving, switching]);
        expect((await getScript(a))!.code).toBe("2");
        expect((await getScript(b))!.enabled).toBe(false);
    });

    it("a save whose compile started before another save landed compiles again before it writes", async () => {
        const [a, b] = [newId(), newId()];
        let release!: () => void;
        compileGate = new Promise<void>((r) => (release = r));
        compileCalls.length = 0;
        const saving = saveScript({ id: a, name: "alpha", code: "1" });
        await sleep(10);
        compileGate = Promise.resolve();
        await saveScript({ id: b, name: "beta", code: "2" });
        release();
        await saving;
        expect(compileCalls.filter((ids) => ids.includes(a))).toHaveLength(2);
        expect(Object.keys(store.resScripts).sort()).toEqual([a, b].sort());
    });
});

describe("per-script storage", () => {
    it("writes at the same time to one script's storage keep every key", async () => {
        // e.g. two stores' persist timers firing together, or tweak.storage.set during a store save
        const id = newId();
        await Promise.all([scriptStorageSet(id, "a", 1), scriptStorageSet(id, "b", 2), scriptStorageSet(id, "c", 3)]);
        expect(await scriptStorageAll(id)).toEqual({ a: 1, b: 2, c: 3 });
        await Promise.all([scriptStorageSet(id, "d", 4), scriptStorageDelete(id, "a")]);
        expect(await scriptStorageAll(id)).toEqual({ b: 2, c: 3, d: 4 });
    });
});

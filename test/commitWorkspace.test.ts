/**
 * commitWorkspace (engine/scriptStore.ts): a change to several files at once
 * (a package update, the Editor's Import…) downloads what it needs before the
 * write queue, then lands in one storage write.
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

const compiled = { meta: { active: false, name: "x", match: [], routes: [] }, paramDefs: {}, error: null };
vi.mock("../src/background/compileHost", () => ({
    compileManyForStorage: (items: any[]) => Promise.resolve(new Map(items.map((x) => [x.id, structuredClone(compiled)]))),
    SANDBOX_COMPILE_FAILED: "sandbox compile failed",
}));
/** what each download was asked for */
const downloads: { scripts: string[]; data: string[] }[] = [];
vi.mock("../src/background/engine/packageImports", () => ({
    ensurePackages: async (items: { name: string }[], opts: { data?: { path: string }[] } = {}) => {
        downloads.push({ scripts: items.map((i) => i.name).sort(), data: (opts.data ?? []).map((d) => d.path) });
        return false;
    },
    packagesSig: () => "",
    packageUrlsIn: () => new Set(),
    prunePackages: async () => {},
}));

const { commitWorkspace, listScripts, listDataFiles, saveScript } = await import("../src/background/engine/scriptStore");

beforeEach(() => {
    for (const k of Object.keys(store)) delete store[k];
    downloads.length = 0;
});

describe("commitWorkspace", () => {
    it("a package.json alone (an Import of just it): its bundle's stored scripts download its new dependencies, before the write", async () => {
        await saveScript({ id: "a", name: "app/index", code: `import x from "left-pad";` });
        await saveScript({ id: "o", name: "other/index", code: "" });
        downloads.length = 0;
        await commitWorkspace({ data: [{ id: "d1", path: "app/package.json", text: JSON.stringify({ name: "app", dependencies: { "left-pad": "1.3.0" } }) }] });
        expect(downloads).toEqual([{ scripts: ["app/index"], data: ["app/package.json"] }]);
        expect((await listDataFiles()).map((d) => d.path)).toEqual(["app/package.json"]);
    });

    it("lands in one storage write, and an invalid data file fails the whole change (or, with onInvalid, is left out)", async () => {
        const writes: string[][] = [];
        const set = (globalThis as any).chrome.storage.local.set;
        (globalThis as any).chrome.storage.local.set = (o: any, cb?: any) => (writes.push(Object.keys(o).sort()), set(o, cb));
        try {
            await expect(commitWorkspace({ scripts: [{ id: "s", name: "kit/index", code: "" }], data: [{ id: "d", path: "kit/../x.json", text: "{}" }] })).rejects.toThrow(/invalid data file path/);
            expect(writes).toEqual([]);
            const failed: string[] = [];
            await commitWorkspace({ folders: ["kit/empty"], scripts: [{ id: "s", name: "kit/index", code: "" }], data: [{ id: "d", path: "kit/../x.json", text: "{}" }, { id: "e", path: "kit/cfg.json", text: "{}" }], onInvalid: (why) => failed.push(why) });
            expect(failed).toHaveLength(1);
            expect(writes).toHaveLength(1);
            expect(writes[0]).toEqual(expect.arrayContaining(["resScripts", "resDataFiles", "resFolders"]));
        } finally {
            (globalThis as any).chrome.storage.local.set = set;
        }
        expect((await listScripts()).map((s) => s.meta.name)).toEqual(["kit/index"]);
        expect((await listDataFiles()).map((d) => d.path)).toEqual(["kit/cfg.json"]);
    });
});

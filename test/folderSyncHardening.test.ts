import { describe, it, expect, beforeEach, vi } from "vitest";
import { pathDir, seedBundle } from "./bundleHelper";

// in-memory chrome.storage + directory handle (with a backup subfolder)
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
            remove: (k: any, cb?: any) => ((Array.isArray(k) ? k : [k]).forEach((x: string) => delete store[x]), cb?.()),
        },
    },
    runtime: { lastError: undefined, sendMessage: () => {} },
};
type F = Map<string, { text: string; t: number }>;
const files: F = new Map();
const backups: F = new Map();
let clock = 1;
function fakeDir(m: F, name: string): any {
    return pathDir(m, { tick: () => clock++, dots: true, special: (p) => (p === ".tangitweak-backup" ? fakeDir(backups, p) : undefined) }, "", name);
}
const dir = fakeDir(files, "d");
vi.mock("../src/shared/folderSync", async (orig) => ({ ...(await orig<any>()), loadSavedHandle: async () => dir, saveHandle: async () => {}, clearSavedHandle: async () => {} }));

const put = (name: string, text: string) => files.set(name, { text, t: clock++ });
const ss = () => import("../src/background/engine/scriptStore");
const all = async () => (await (await ss()).listScripts()).map((s) => ({ id: s.id, name: s.meta.name, code: s.code })).sort((a, b) => a.name.localeCompare(b.name));
const scriptFiles = () => [...files.keys()].filter((n) => n.endsWith(".ts") && n !== "tt-api.d.ts").sort();

async function started() {
    await import("../src/shared/transpile");
    const sync = await import("../src/background/folderSync");
    await sync.startFromStoredHandle({ fresh: true });
    return sync;
}

beforeEach(async () => {
    const sync = await import("../src/background/folderSync");
    await sync.stop();
    vi.resetModules();
    files.clear();
    backups.clear();
    for (const k of Object.keys(store)) delete store[k];
});

describe("folder sync: the background is the only writer", () => {
    it("store save, rename and delete reach the folder", async () => {
        const sync = await started();
        const { saveScript, deleteScript } = await ss();
        await saveScript({ id: "a", code: "// one", name: "alpha" });
        await sync.flush();
        expect(files.get("alpha.ts")?.text).toBe("// one");

        await saveScript({ id: "a", code: "// two", name: "beta" });
        await sync.flush();
        expect(scriptFiles()).toEqual(["beta.ts"]);
        expect(files.get("beta.ts")?.text).toBe("// two");

        await deleteScript("a");
        await sync.flush();
        expect(scriptFiles()).toEqual([]);
        await sync.flush();
        expect(await all()).toEqual([]); // the delete doesn't bounce back as an import
        await sync.stop();
    });

    it("a manager save racing a poll is not reverted", async () => {
        put("x.ts", "// disk");
        const sync = await started();
        const { saveScript } = await ss();
        const id = (await all())[0].id;
        const save = saveScript({ id, code: "// mine", name: "x" });
        const poll = sync.flush();
        await Promise.all([save, poll]);
        await sync.flush();
        await sync.flush();
        expect((await all())[0].code).toBe("// mine");
        expect(files.get("x.ts")?.text).toBe("// mine");
        await sync.stop();
    });

    it("a slow drive reporting an earlier write back doesn't revert a newer save", async () => {
        const sync = await started();
        const { saveScript } = await ss();
        await saveScript({ id: "a", code: "// one", name: "alpha" });
        await sync.flush();
        await saveScript({ id: "a", code: "// two", name: "alpha" });
        await sync.flush();
        expect(files.get("alpha.ts")?.text).toBe("// two");
        put("alpha.ts", "// one"); // the drive delivers the first write late
        await sync.flush();
        expect((await all())[0].code).toBe("// two");
        await sync.flush();
        expect(files.get("alpha.ts")?.text).toBe("// two"); // rewritten
        expect(backups.size).toBe(0);
        await sync.stop();
    });

    it("a write skipped while a file's mtime moved is retried after the poll", async () => {
        const sync = await started();
        const { saveScript } = await ss();
        await saveScript({ id: "a", code: "// one", name: "alpha" });
        await sync.flush();
        put("alpha.ts", "// one"); // same text, new mtime (drive flushed its timestamp)
        await saveScript({ id: "a", code: "// two", name: "alpha" });
        await sync.flush(); // reconcile skips (unseen change), then the poll sees the old text
        expect((await all())[0].code).toBe("// two");
        await sync.flush();
        expect(files.get("alpha.ts")?.text).toBe("// two");
        await sync.stop();
    });

    it("an external edit back to an old text after the echo window is still pulled", async () => {
        const now = vi.spyOn(Date, "now");
        let t = 1_000_000;
        now.mockImplementation(() => t);
        const sync = await started();
        const { saveScript } = await ss();
        await saveScript({ id: "a", code: "// one", name: "alpha" });
        await sync.flush();
        await saveScript({ id: "a", code: "// two", name: "alpha" });
        await sync.flush();
        t += 120_000;
        put("alpha.ts", "// one");
        await sync.flush();
        expect((await all())[0].code).toBe("// one");
        now.mockRestore();
        await sync.stop();
    });

    it("moving a tweak's entry to another bundle moves its data folder file", async () => {
        const sync = await started();
        const { saveScript } = await ss();
        const code = `import { tweak } from "tangitweak"; tweak.params({ n: { type: "number", default: 1 } });`;
        await seedBundle("old");
        await seedBundle("new");
        await saveScript({ id: "p", code, name: "old/index" });
        await sync.flush();
        put("old/.tweak/settings.json", JSON.stringify({ enabled: true, params: { n: 9 } }));
        await sync.flush();
        await saveScript({ id: "p", code, name: "new/index" });
        await sync.flush();
        expect(JSON.parse(files.get("new/.tweak/settings.json")!.text)).toEqual({ enabled: true, params: { n: 9 } });
        expect(files.has("old/.tweak/settings.json")).toBe(false);
        await sync.stop();
    });
});

describe("folder sync: external edits", () => {
    it("renames are matched by content and keep the script id", async () => {
        put("a.ts", "// A");
        put("b.ts", "// B");
        const sync = await started();
        const ids = Object.fromEntries((await all()).map((s) => [s.name, s.id]));
        files.set("a2.ts", files.get("a.ts")!);
        files.delete("a.ts");
        files.set("b2.ts", files.get("b.ts")!);
        files.delete("b.ts");
        await sync.flush();
        const now = await all();
        expect(now.map((s) => s.name)).toEqual(["a2", "b2"]);
        expect(now.find((s) => s.name === "a2")!.id).toBe(ids.a);
        expect(now.find((s) => s.name === "b2")!.id).toBe(ids.b);
        await sync.stop();
    });

    it("rename + edit in one go is a delete and a create", async () => {
        put("a.ts", "// A");
        const sync = await started();
        files.delete("a.ts");
        put("z.ts", "// Z edited");
        await sync.flush();
        expect((await all()).map((s) => [s.name, s.code])).toEqual([["z", "// Z edited"]]);
        await sync.stop();
    });

    it("both sides changed: the disk edit wins and the store copy is backed up", async () => {
        put("c.ts", "// base");
        const sync = await started();
        const { saveScript } = await ss();
        const id = (await all())[0].id;
        await saveScript({ id, code: "// store edit", name: "c" });
        put("c.ts", "// disk edit");
        await sync.flush();
        await sync.flush();
        const code = (await all())[0].code;
        expect(files.get("c.ts")?.text).toBe(code);
        const kept = [...backups.values()].map((b) => b.text);
        expect(kept.length).toBe(1);
        expect([code, ...kept].sort()).toEqual(["// disk edit", "// store edit"]);
        await sync.stop();
    });

    it("an external delete doesn't drop unsynced store changes", async () => {
        put("d.ts", "// base");
        const sync = await started();
        const { saveScript } = await ss();
        const id = (await all())[0].id;
        await saveScript({ id, code: "// unsynced", name: "d" });
        files.delete("d.ts");
        await sync.flush();
        await sync.flush();
        expect((await all()).map((s) => s.code)).toEqual(["// unsynced"]);
        expect(files.get("d.ts")?.text).toBe("// unsynced");
        await sync.stop();
    });

    it("a file differing only in letter case from a script isn't imported", async () => {
        const sync = await started();
        const { saveScript } = await ss();
        await saveScript({ id: "f", code: "// foo", name: "foo" });
        await sync.flush();
        put("Foo.ts", "// other");
        await sync.flush();
        expect((await all()).map((s) => s.name)).toEqual(["foo"]);
        await sync.stop();
    });

    it("a broken settings.json is never overwritten", async () => {
        const sync = await started();
        put("settings.json", "{ oops\n");
        await sync.flush();
        const { saveScript } = await ss();
        await saveScript({ id: "s", code: "// s", name: "s" });
        await sync.flush();
        expect(files.get("settings.json")?.text).toBe("{ oops\n");
        expect(files.get("s.ts")?.text).toBe("// s");
        await sync.stop();
    });
});

describe("folder sync: worker restart keeps the merge base", () => {
    it("only-one-side changes while down resolve without a conflict backup", async () => {
        put("m.ts", "// m0");
        put("n.ts", "// n0");
        let sync = await started();
        const { saveScript } = await ss();
        const ids = Object.fromEntries((await all()).map((s) => [s.name, s.id]));
        sync.halt();
        await saveScript({ id: ids.m, code: "// m store", name: "m" }); // store-only change
        put("n.ts", "// n disk"); // disk-only change
        vi.resetModules();
        await import("../src/shared/transpile");
        sync = await import("../src/background/folderSync");
        await sync.startFromStoredHandle();
        await sync.flush();
        const by = Object.fromEntries((await all()).map((s) => [s.name, s.code]));
        expect(by).toEqual({ m: "// m store", n: "// n disk" });
        expect(files.get("m.ts")?.text).toBe("// m store");
        expect(backups.size).toBe(0);
        await sync.stop();
    });
});

describe("folder sync: FileSystemObserver", () => {
    it("pulls targeted external edits without full directory rescans and ignores noise", async () => {
        let emit: ((records: any[]) => void) | null = null;
        let disconnected = 0;
        (globalThis as any).FileSystemObserver = class {
            constructor(cb: (records: any[]) => void) { emit = cb; }
            async observe() {}
            disconnect() { disconnected++; }
        };
        try {
            put("a.ts", "// v1");
            put("b.ts", "// stay");
            const sync = await started();
            expect(emit).toBeTruthy();

            const valuesSpy = vi.spyOn(dir, "values");
            // Noise events (.crswap, dot folders) must not scan at all
            emit!([
                { type: "appeared", relativePathComponents: ["a.ts.crswap"] },
                { type: "modified", relativePathComponents: [".git", "index"] },
                { type: "modified", relativePathComponents: [".DS_Store"] },
            ]);
            await new Promise((r) => setTimeout(r, 200));
            expect(valuesSpy).not.toHaveBeenCalled();

            // Targeted external edit on a known script updates only that script without walking dir.values()
            put("a.ts", "// v2");
            emit!([{ type: "modified", relativePathComponents: ["a.ts"] }]);
            await new Promise((r) => setTimeout(r, 200));
            expect(valuesSpy).not.toHaveBeenCalled();
            expect(Object.fromEntries((await all()).map((s) => [s.name, s.code]))).toEqual({ a: "// v2", b: "// stay" });

            valuesSpy.mockRestore();
            await sync.stop();
            expect(disconnected).toBeGreaterThan(0);
        } finally {
            delete (globalThis as any).FileSystemObserver;
        }
    });

    it("falls back to polling when FileSystemObserver emits errored", async () => {
        let emit: ((records: any[]) => void) | null = null;
        let disconnected = 0;
        (globalThis as any).FileSystemObserver = class {
            constructor(cb: (records: any[]) => void) { emit = cb; }
            async observe() {}
            disconnect() { disconnected++; }
        };
        try {
            put("a.ts", "// v1");
            const sync = await started();
            expect(emit).toBeTruthy();

            const valuesSpy = vi.spyOn(dir, "values");
            put("a.ts", "// after-error");
            emit!([{ type: "errored", relativePathComponents: [] }]);
            await new Promise((r) => setTimeout(r, 1200));
            expect(disconnected).toBeGreaterThan(0);
            expect(valuesSpy).toHaveBeenCalled();
            expect((await all()).map((s) => s.code)).toEqual(["// after-error"]);

            valuesSpy.mockRestore();
            await sync.stop();
        } finally {
            delete (globalThis as any).FileSystemObserver;
        }
    });

    it("applying .tweak/settings.json from disk does not overwrite it back to the pre-apply enabled state", async () => {
        const sync = await started();
        const { saveScript } = await ss();
        await seedBundle("my-tweak");
        await saveScript({ id: "t", code: `import { tweak } from "tangitweak"; tweak.onPage({ url: "*://example.com/*" }, () => {});`, name: "my-tweak/index" });
        await sync.flush();
        const entry = async () => (await (await ss()).listScripts()).find((s) => s.meta.name === "my-tweak/index")!;
        expect((await entry()).enabled).toBe(true);

        // External edit disables the tweak on disk: pollTweakData must not re-export the stale pre-apply target
        put("my-tweak/.tweak/settings.json", JSON.stringify({ enabled: false }, null, 2) + "\n");
        await sync.flush();
        expect((await entry()).enabled).toBe(false);
        expect(JSON.parse(files.get("my-tweak/.tweak/settings.json")!.text).enabled).toBe(false);

        // Flip back on from disk and verify it also sticks without bouncing
        put("my-tweak/.tweak/settings.json", JSON.stringify({ enabled: true }, null, 2) + "\n");
        await sync.flush();
        expect((await entry()).enabled).toBe(true);
        expect(JSON.parse(files.get("my-tweak/.tweak/settings.json")!.text).enabled).toBe(true);

        await sync.stop();
    });

    it("polling settles rapid sibling edits into one batch instead of importing a half-updated bundle", async () => {
        const sync = await started();
        put("pkg/a.ts", "// a1");
        put("pkg/b.ts", "// b1");
        await sync.flush();

        const storeMod = await ss();
        const batchSpy = vi.spyOn(storeMod, "saveScriptsBatch");
        // First edit triggers the poll; second edit lands 40 ms later during the 120 ms settle window
        put("pkg/a.ts", "// a2");
        const flushDone = sync.flush();
        await new Promise((r) => setTimeout(r, 40));
        put("pkg/b.ts", "// b2");
        await flushDone;

        expect(batchSpy).toHaveBeenCalledTimes(1);
        expect(Object.fromEntries((await all()).map((s) => [s.name, s.code]))).toEqual({
            "pkg/a": "// a2",
            "pkg/b": "// b2",
        });
        batchSpy.mockRestore();
        await sync.stop();
    });
});

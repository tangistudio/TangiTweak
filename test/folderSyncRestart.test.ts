import { describe, it, expect, beforeEach, vi } from "vitest";

// in-memory chrome.storage + directory handle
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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const files = new Map<string, { text: string; t: number }>();
/** what the File System Access API throws for an entry that isn't there */
const notFound = () => Object.assign(new Error("nf"), { name: "NotFoundError" });
let clock = 1;
/** runs as the folder is listed */
let onList: (() => void) | null = null;
const dir = {
    name: "d",
    async *values() {
        for (const [name, f] of files) onList?.(), yield { kind: "file", name, getFile: async () => ({ lastModified: f.t, size: f.text.length, text: async () => f.text }) };
    },
    async getFileHandle(name: string, o?: any) {
        if (!files.has(name)) {
            if (!o?.create) throw notFound();
            files.set(name, { text: "", t: clock++ });
        }
        return {
            getFile: async () => ({ lastModified: files.get(name)!.t, size: files.get(name)!.text.length, text: async () => files.get(name)!.text }),
            createWritable: async () => ({ write: async (t: string) => files.set(name, { text: t, t: clock++ }), close: async () => {} }),
        };
    },
    // a flat folder: no subfolders
    async getDirectoryHandle(): Promise<never> {
        throw notFound();
    },
    async removeEntry(n: string) {
        files.delete(n);
    },
};
vi.mock("../src/shared/folderSync", async (orig) => ({ ...(await orig<any>()), loadSavedHandle: async () => dir, saveHandle: async () => {}, clearSavedHandle: async () => {} }));

const put = (name: string, text: string) => files.set(name, { text, t: clock++ });
const names = async () => (await (await import("../src/background/engine/scriptStore")).listScripts()).map((s) => s.meta.name).sort();

beforeEach(async () => {
    const sync = await import("../src/background/folderSync");
    await sync.stop();
    vi.resetModules(); // a fresh module graph = a restarted service worker
    files.clear();
    for (const k of Object.keys(store)) delete store[k];
});

describe("scripts folder sync", () => {
    it("reports a saved folder needing permission, then clears the warning on reconnect or disconnect", async () => {
        const sync = await import("../src/background/folderSync");
        const listener = vi.fn();
        const off = sync.onStatusChange(listener);
        Object.assign(dir, { queryPermission: async () => "prompt" });
        try {
            await sync.initFromStorage();
            expect(listener).toHaveBeenLastCalledWith({ active: false, paused: true, path: "d", activity: "idle" });
            await sync.startFromStoredHandle();
            expect(sync.getStatus()).toMatchObject({ active: true, paused: false });
            await sync.stop();
            expect(listener).toHaveBeenLastCalledWith({ active: false, paused: false, path: "", activity: "idle" });
        } finally { off(); Reflect.deleteProperty(dir, "queryPermission"); }
    });
    it("Settings → Cancel stops a picked folder's first sync and forgets the folder", async () => {
        put("a.ts", "// a");
        put("b.ts", "// b");
        const sync = await import("../src/background/folderSync");
        onList = () => sync.cancelPick("pick-1");
        try {
            await expect(sync.startFromStoredHandle({ fresh: true, token: "pick-1" })).rejects.toMatchObject({ name: "AbortError" });
        } finally {
            onList = null;
        }
        expect(sync.getStatus().active).toBe(false);
        expect(await names()).toEqual([]);
        // the next pick isn't affected
        await sync.startFromStoredHandle({ fresh: true, token: "pick-2" });
        expect(sync.getStatus().active).toBe(true);
        expect(await names()).toEqual(["a", "b"]);
        await sync.stop();
    });

    it("imports files added while the worker was stopped", async () => {
        put("a.ts", "// a");
        let sync = await import("../src/background/folderSync");
        await sync.startFromStoredHandle({ fresh: true });
        await sleep(1200);
        expect(await names()).toEqual(["a"]); // a fresh pick imports existing files

        sync.halt(); // the worker goes down
        put("b.ts", "// b"); // copied in while the worker is down
        vi.resetModules();
        sync = await import("../src/background/folderSync");
        await sync.startFromStoredHandle(); // resume (initFromStorage path)
        expect(await names()).toEqual(["a", "b"]);
        await sync.stop();
    });

    it("keeps any valid file name as-is; renames only names a script can't round-trip", async () => {
        const sync = await import("../src/background/folderSync");
        await sync.startFromStoredHandle({ fresh: true });
        put("my script (copy).ts", "// kept");
        put("a:b.ts", "// v1"); // legal on Linux, not on Windows
        await sleep(1500);
        expect(await names()).toEqual(["a:b", "my script (copy)"]);
        expect(files.get("my script (copy).ts")?.text).toBe("// kept");
        expect(files.has("a:b.ts")).toBe(false);
        expect(files.get("a_b.ts")?.text).toBe("// v1");

        put("a_b.ts", "// v2");
        await sleep(1500);
        const ss = await import("../src/background/engine/scriptStore");
        expect((await ss.listScripts()).find((s) => s.meta.name === "a:b")?.code).toBe("// v2");
        await sync.stop();
    });

    it("an unrelated delete in the same poll doesn't swallow a new file", async () => {
        put("notes.ts", "// not a script yet");
        const sync = await import("../src/background/folderSync");
        await sync.startFromStoredHandle({ fresh: true });
        files.delete("notes.ts");
        put("new.ts", "// new");
        await sleep(1500);
        expect(await names()).toEqual(["new"]);
        await sync.stop();
    });

    it("fresh pick: two-way initial sync, newer side wins on conflicts", async () => {
        const ss = await import("../src/background/engine/scriptStore");
        await ss.saveScript({ id: "s1", code: "// only in ext", name: "ext only" });
        await ss.saveScript({ id: "s2", code: "// ext newer", name: "ext newer" });
        await ss.saveScript({ id: "s3", code: "// ext older", name: "file newer" });
        await ss.saveScript({ id: "s4", code: "// same", name: "same" });
        const saved = Object.fromEntries((await ss.listScripts()).map((s) => [s.meta.name, s.updatedAt]));
        files.set("file only.ts", { text: "// only in folder", t: 1 });
        files.set("ext newer.ts", { text: "// file older", t: saved["ext newer"] - 1000 });
        files.set("file newer.ts", { text: "// file newer", t: saved["file newer"] + 1000 });
        files.set("same.ts", { text: "// same", t: 1 });

        const sync = await import("../src/background/folderSync");
        await sync.startFromStoredHandle({ fresh: true });

        const byName = Object.fromEntries((await ss.listScripts()).map((s) => [s.meta.name, s.code]));
        expect(byName).toEqual({
            "ext only": "// only in ext",
            "ext newer": "// ext newer",
            "file newer": "// file newer",
            same: "// same",
            "file only": "// only in folder",
        });
        expect(files.get("ext only.ts")?.text).toBe("// only in ext");
        expect(files.get("ext newer.ts")?.text).toBe("// ext newer");
        expect(files.get("file newer.ts")?.text).toBe("// file newer");

        // nothing echoes back on the next polls
        await sleep(1200);
        expect((await ss.listScripts()).length).toBe(5);
        await sync.stop();
    });

    it("reconnect imports a snapshotted file whose script is missing", async () => {
        put("kept.ts", "// kept");
        let sync = await import("../src/background/folderSync");
        await sync.startFromStoredHandle({ fresh: true });
        const ss = await import("../src/background/engine/scriptStore");
        const s = (await ss.listScripts())[0];
        sync.halt();
        await ss.deleteScript(s.id); // removed while the folder wasn't connected
        vi.resetModules();
        sync = await import("../src/background/folderSync");
        await sync.startFromStoredHandle(); // reconnect
        expect(await names()).toEqual(["kept"]);
        await sync.stop();
    });

    it("a .tsx file is a script named with its .tsx, written back to the same file", async () => {
        put("Panel.tsx", "export const P = () => <div />;");
        put("Panel.ts", "// a .ts of the same stem is another script");
        const sync = await import("../src/background/folderSync");
        await sync.startFromStoredHandle({ fresh: true });
        expect(await names()).toEqual(["Panel", "Panel.tsx"]);
        const ss = await import("../src/background/engine/scriptStore");
        const s = (await ss.listScripts()).find((x) => x.meta.name === "Panel.tsx")!;
        await ss.saveScript({ id: s.id, code: "export const P = () => <span />;" });
        await sleep(1200);
        expect(files.get("Panel.tsx")?.text).toBe("export const P = () => <span />;");
        expect([...files.keys()].filter((f) => /\.tsx?$/.test(f) && !f.endsWith(".d.ts")).sort()).toEqual(["Panel.ts", "Panel.tsx"]);
        await sync.stop();
    });

    it("a script renamed while the folder wasn't watched moves its file (no copy under the old name)", async () => {
        put("Panel.ts", "export const P = () => <div />;");
        let sync = await import("../src/background/folderSync");
        await sync.startFromStoredHandle({ fresh: true });
        const ss = await import("../src/background/engine/scriptStore");
        const s = (await ss.listScripts())[0];
        sync.halt();
        await ss.saveScript({ id: s.id, code: s.code, name: "Panel.tsx" });
        vi.resetModules();
        sync = await import("../src/background/folderSync");
        await sync.startFromStoredHandle(); // resume
        expect(await names()).toEqual(["Panel.tsx"]);
        expect([...files.keys()].filter((f) => /\.tsx?$/.test(f) && !f.endsWith(".d.ts"))).toEqual(["Panel.tsx"]);
        expect(files.get("Panel.tsx")?.text).toBe("export const P = () => <div />;");
        await sync.stop();
    });

    it("…keeping an edit made to the file meanwhile (both changes apply)", async () => {
        put("a.ts", "// a");
        let sync = await import("../src/background/folderSync");
        await sync.startFromStoredHandle({ fresh: true });
        const ss = await import("../src/background/engine/scriptStore");
        const s = (await ss.listScripts())[0];
        sync.halt();
        await ss.saveScript({ id: s.id, code: s.code, name: "b" });
        put("a.ts", "// a, edited");
        vi.resetModules();
        sync = await import("../src/background/folderSync");
        await sync.startFromStoredHandle();
        expect(await names()).toEqual(["b"]);
        expect(files.has("a.ts")).toBe(false);
        expect(files.get("b.ts")?.text).toBe("// a, edited");
        await sync.stop();
    });

    it("every .ts file is a script named exactly after it (no renaming)", async () => {
        put("Redirect_a_URL.ts", "// a");
        put("x.script.ts", "// b");
        put("my notes (v2).ts", "// c");
        const sync = await import("../src/background/folderSync");
        await sync.startFromStoredHandle({ fresh: true });
        expect([...files.keys()].filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts")).sort()).toEqual(["Redirect_a_URL.ts", "my notes (v2).ts", "x.script.ts"]);
        expect(await names()).toEqual(["Redirect_a_URL", "my notes (v2)", "x.script"]);
        await sync.stop();
    });
});

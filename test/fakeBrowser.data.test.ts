/**
 * Data integrity across the extension's contexts, in the fake browser
 * (test/fakeBrowser): what a worker restart, a failed read or two writers at
 * once must never lose. Each test runs the built dist-chrome.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { FakeBrowser, type FakeBrowserOptions } from "./fakeBrowser/browser";
import { ensureBuilt } from "./fakeBrowser/ensureBuilt";
import { saveTweak } from "./e2eTweak";

beforeAll(() => ensureBuilt(), 180_000);

let browser: FakeBrowser | undefined;
afterEach(async () => {
    await browser?.close();
    browser = undefined;
});

async function launch(opts: FakeBrowserOptions = {}) {
    browser = await FakeBrowser.launch({ userScripts: "on", ...opts });
    const editor = browser.extensionClient();
    return { b: browser, send: editor.send, idle: (quietMs?: number) => editor.send({ type: "whenIdle", ...(quietMs === undefined ? {} : { quietMs }) }) };
}

const NOTES = `import { tweak } from "tangitweak"; export const notes = tweak.globalStore("notes", { v: 0 });`;
const STORE_FILE = "notes/.tweak/stores/notes.json";

/** the store file's JSON as the Editor sees it (null: there's none) */
async function storeFile(send: (m: unknown) => Promise<any>, path = STORE_FILE): Promise<unknown> {
    const files: { path: string; text: string }[] = (await send({ type: "getTweakDataFiles" })).files;
    const f = files.find((x) => x.path === path);
    return f ? JSON.parse(f.text) : null;
}

/** the extension syncs the fake browser's origin-private folder (what the Editor's folder picker hands the worker) */
async function syncFolder(b: FakeBrowser, send: (m: unknown) => Promise<any>): Promise<void> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = b.idb.open("resoverride", 1);
        req.onupgradeneeded = () => req.result.createObjectStore("handles");
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
    await new Promise((resolve, reject) => {
        const tx = db.transaction("handles", "readwrite");
        tx.objectStore("handles").put(b.fs.rootHandle(), "scriptFolder");
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
    });
    db.close();
    expect(await send({ type: "folderSyncAdopt", fresh: true })).toEqual({ ok: true });
}

/** a file in the synced folder (null: it isn't there) */
async function disk(b: FakeBrowser, path: string): Promise<string | null> {
    const parts = path.split("/");
    try {
        let dir: any = b.fs.rootHandle();
        for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p);
        return await (await (await dir.getFileHandle(parts[parts.length - 1])).getFile()).text();
    } catch {
        return null;
    }
}

/** another program writes a file in the synced folder */
async function writeDisk(b: FakeBrowser, path: string, text: string): Promise<void> {
    const parts = path.split("/");
    let dir: any = b.fs.rootHandle();
    for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p, { create: true });
    const w = await (await dir.getFileHandle(parts[parts.length - 1], { create: true })).createWritable();
    await w.write(text);
    await w.close();
}

/** chrome.storage.local reads of `key` fail the next `times` times (as when Chrome's storage backend is busy or broken) */
function failLocalReads(b: FakeBrowser, key: string, times: number): () => void {
    const area = b.storage.local;
    const get = area.get.bind(area);
    let left = times;
    area.get = (keys?: unknown) => {
        const wanted = keys == null ? [key] : Array.isArray(keys) ? keys : [keys];
        if (left > 0 && wanted.includes(key)) {
            left--;
            throw new Error("IO error: simulated read failure");
        }
        return get(keys);
    };
    return () => void (area.get = get);
}

/** polls `read` until `ok` (or `ms` pass); returns the last value */
async function waitFor<T>(read: () => Promise<T> | T, ok: (v: T) => boolean, ms = 5000): Promise<T> {
    const end = Date.now() + ms;
    let v = await read();
    while (!ok(v) && Date.now() < end) {
        await new Promise((r) => setTimeout(r, 25));
        v = await read();
    }
    return v;
}

describe("fake browser: a read that fails is not an empty answer", () => {
    it("a save while the script list can't be read fails, and the other tweaks (and their files) stay", async () => {
        const { b, send, idle } = await launch();
        await saveTweak(send, "a", "alpha", "// alpha");
        await saveTweak(send, "b", "beta", "// beta");
        await idle();
        await syncFolder(b, send);
        await idle(400);
        expect(await disk(b, "beta/index.ts")).toBe("// beta");

        const restore = failLocalReads(b, "resScripts", 100);
        const saved = await send({ type: "saveScript", id: "a", name: "alpha/index", code: "// alpha 2", base: "// alpha" });
        restore();
        expect(saved.error).toMatch(/read failed/);
        await idle(400);
        expect((await send({ type: "listScripts" })).map((s: any) => s.meta.name).sort()).toEqual(["alpha/index", "beta/index"]);
        expect(await disk(b, "beta/index.ts")).toBe("// beta");
        expect(await disk(b, "beta/.tweak/settings.json")).not.toBeNull();

        // a read that fails once is tried again: the save goes through
        failLocalReads(b, "resScripts", 1);
        expect((await send({ type: "saveScript", id: "a", name: "alpha/index", code: "// alpha 2", base: "// alpha" })).code).toBe("// alpha 2");
        await idle(400);
        expect(await disk(b, "alpha/index.ts")).toBe("// alpha 2");
        expect(await disk(b, "beta/index.ts")).toBe("// beta");
    });

    it("a data folder file that can't be read is applied once it can be, not skipped", async () => {
        const { b, send, idle } = await launch();
        await saveTweak(send, "a", "alpha", "// alpha");
        await idle();
        await syncFolder(b, send);
        await idle(400);
        const path = "alpha/.tweak/settings.json";
        const handle: any = Object.getPrototypeOf(await (await (await b.fs.rootHandle().getDirectoryHandle("alpha")).getDirectoryHandle(".tweak")).getFileHandle("settings.json"));
        const getFile = handle.getFile;
        let failures = 0;
        handle.getFile = async function (this: any) {
            if (failures < 2 && this.path.join("/") === path) {
                failures++;
                throw new DOMException("simulated read failure", "NotReadableError");
            }
            return getFile.call(this);
        };
        try {
            await writeDisk(b, path, JSON.stringify({ enabled: false }));
            const enabled = await waitFor(async () => (await send({ type: "listScripts" })).find((s: any) => s.id === "a").enabled, (on) => on === false, 8000);
            expect(failures).toBe(2);
            expect(enabled).toBe(false);
        } finally {
            handle.getFile = getFile;
        }
    });
});

describe("fake browser: folder sync writes only what changed", () => {
    it("saving one tweak's data file in the Editor leaves another tweak's unseen disk edit alone", async () => {
        const { b, send, idle } = await launch();
        await saveTweak(send, "a", "alpha", "// alpha");
        await saveTweak(send, "b", "beta", "// beta");
        await idle();
        await syncFolder(b, send);
        await idle(400);
        // another profile turns beta off in the folder; this one hasn't read it yet
        const proto: any = Object.getPrototypeOf(b.fs);
        const changed = proto.changed;
        proto.changed = function () {};
        try {
            await writeDisk(b, "beta/.tweak/settings.json", JSON.stringify({ enabled: false }));
            expect(await send({ type: "applyTweakDataFile", path: "alpha/.tweak/settings.json", text: JSON.stringify({ enabled: false }) })).toEqual({});
        } finally {
            proto.changed = changed;
        }
        expect(JSON.parse((await disk(b, "beta/.tweak/settings.json"))!)).toEqual({ enabled: false });
        expect(JSON.parse((await disk(b, "alpha/.tweak/settings.json"))!)).toEqual({ enabled: false });
    });
});

describe("fake browser: saved stores", () => {
    it("a saved store is there after the worker restarts", async () => {
        const { b, send, idle } = await launch();
        await saveTweak(send, "s1", "notes", NOTES);
        await idle();
        expect(await send({ type: "applyTweakDataFile", path: STORE_FILE, text: JSON.stringify({ v: 1 }) })).toEqual({});
        await idle(600);
        b.stopWorker();
        await idle();
        expect(await storeFile(send)).toEqual({ v: 1 });
        expect(b.errors).toEqual([]);
    });

    it("an edit saved just before the worker stops is there after it restarts (the restart copy isn't older)", async () => {
        const { b, send, idle } = await launch();
        await saveTweak(send, "s1", "notes", NOTES);
        await idle();
        expect(await send({ type: "applyTweakDataFile", path: STORE_FILE, text: JSON.stringify({ v: 1 }) })).toEqual({});
        // the copy kept for a restart takes {v: 1} (1.5 s after a change)
        await new Promise((r) => setTimeout(r, 1650));
        expect(await send({ type: "applyTweakDataFile", path: STORE_FILE, text: JSON.stringify({ v: 2 }) })).toEqual({});
        // saved; the worker stops before the restart copy's next turn
        b.stopWorker();
        await idle();
        expect(await storeFile(send)).toEqual({ v: 2 });
        // and it stays: the next save doesn't bring {v: 1} back
        await new Promise((r) => setTimeout(r, 700));
        b.stopWorker();
        await idle();
        expect(await storeFile(send)).toEqual({ v: 2 });
        expect(b.errors).toEqual([]);
    });

    it("after an update from a version that kept tweak data in chrome.storage.local, the tweak finds it there", async () => {
        const { b, send, idle } = await launch();
        // what 0.43 saved: the tweak's store (and a tweak.storage key) in one resStore value
        b.storage.local.set({ "resStore.s1": { "$store:notes": { v: 41 }, hits: 3 } });
        await saveTweak(send, "s1", "notes", NOTES);
        await idle();
        expect(await storeFile(send)).toEqual({ v: 41 });
        // kept, for going back to an older version
        expect(b.storage.local.get("resStore.s1")).toEqual({ "resStore.s1": { "$store:notes": { v: 41 }, hits: 3 } });
        expect(b.errors).toEqual([]);
    });
});

describe("fake browser: two writers at once", () => {
    it("two Editors saving over the same text: one saves, the other gets a conflict", async () => {
        const { b, send, idle } = await launch();
        const other = b.extensionClient().send;
        await saveTweak(send, "s1", "abc", "export const n = 0;");
        await idle();
        const save = (to: (m: unknown) => Promise<any>, n: number) => to({ type: "saveScript", id: "s1", name: "abc/index", code: `export const n = ${n};`, base: "export const n = 0;" });
        const results = await Promise.all([save(send, 1), save(other, 2)]);
        expect(results.map((r) => r.conflict ?? r.code)).toEqual(["export const n = 1;", "changed"]);
        expect(results[1].code).toBe("export const n = 1;");
        const d = await send({ type: "saveDataFile", path: "abc/v.json", text: "0" });
        const data = await Promise.all([send({ type: "saveDataFile", id: d.id, text: "1", base: "0" }), other({ type: "saveDataFile", id: d.id, text: "2", base: "0" })]);
        expect(data.map((r) => r.conflict ?? r.text)).toEqual(["1", "changed"]);
    });

    it("turning a tweak off doesn't wait for another tweak's npm download", async () => {
        const { b, send, idle } = await launch();
        await saveTweak(send, "a", "alpha", "// alpha");
        await send({ type: "saveDataFile", path: "beta/package.json", text: JSON.stringify({ name: "beta", version: "1.0.0", tangitweak: {}, dependencies: { "slow-dep": "1.0.0" } }) });
        await idle();
        const worker: any = b.worker!.global;
        const fetch = worker.fetch;
        let started!: () => void;
        const downloading = new Promise<void>((r) => (started = r));
        let release!: () => void;
        const held = new Promise<void>((r) => (release = r));
        worker.fetch = async (url: unknown, ...rest: unknown[]) => {
            if (!String(url).includes("unpkg.com")) return fetch(url, ...rest);
            started();
            await held;
            return new worker.Response("offline", { status: 503 });
        };
        try {
            const saving = send({ type: "saveScript", id: "b", name: "beta/index", code: `import x from "slow-dep"; export const y = x;` });
            await downloading;
            await send({ type: "setEnabled", id: "a", enabled: false });
            expect((await send({ type: "listScripts" })).find((s: any) => s.id === "a").enabled).toBe(false);
            release();
            expect((await saving).id).toBe("b");
        } finally {
            release();
            worker.fetch = fetch;
        }
    });
});

describe("fake browser: the Editor's view of the tweaks' data folders", () => {
    it("lists the files without their texts, reads only the ones asked for, and names the tweaks whose data changed", async () => {
        const { b, send, idle } = await launch();
        const changes: string[][] = [];
        // what the Editor hears on its "logs" port
        const port = b.extensionClient().chrome.runtime.connect({ name: "logs" });
        port.onMessage.addListener((m: any) => void (m?.type === "tweakDataChanged" && changes.push(m.scriptIds)));
        await saveTweak(send, "s1", "notes", NOTES);
        await saveTweak(send, "s2", "other", `import { tweak } from "tangitweak"; export const o = tweak.globalStore("o", { n: 1 });`);
        await idle(400);
        // the stores' first saves (half a second after they're declared)
        await new Promise((r) => setTimeout(r, 800));
        changes.length = 0;
        expect(await send({ type: "applyTweakDataFile", path: STORE_FILE, text: JSON.stringify({ v: 5 }) })).toEqual({});
        await idle(400);
        const list: any[] = (await send({ type: "listTweakDataFiles" })).files;
        expect(list.map((f) => f.path)).toEqual(expect.arrayContaining(["notes/.tweak/settings.json", STORE_FILE, "other/.tweak/settings.json", "other/.tweak/stores/o.json"]));
        expect(list.filter((f) => "text" in f)).toEqual([]);
        const read: any[] = (await send({ type: "readTweakDataFiles", paths: [STORE_FILE, "notes/.tweak/stores/gone.json"] })).files;
        expect(read.map((f) => [f.path, f.text === null ? null : JSON.parse(f.text)])).toEqual([
            [STORE_FILE, { v: 5 }],
            ["notes/.tweak/stores/gone.json", null],
        ]);
        // only the tweak whose store changed: the Editor reads that one's open files again
        expect(changes.flat()).toContain("s1");
        expect(changes.flat()).not.toContain("s2");
    });
});

import { describe, it, expect, beforeEach, vi } from "vitest";
import { pathDir, seedBundle } from "./bundleHelper";

// in-memory chrome.storage + directory handle
const store: Record<string, any> = {};
const listeners: ((c: any, area: string) => void)[] = [];
(globalThis as any).chrome = {
    storage: {
        local: {
            onChanged: { addListener: (l: any) => listeners.push(l) },
            get: (k: any, cb: any) => {
                const keys = k === null ? Object.keys(store) : Array.isArray(k) ? k : [k];
                cb(Object.fromEntries(keys.filter((x: string) => x in store).map((x: string) => [x, structuredClone(store[x])])));
            },
            set: (o: any, cb?: any) => {
                Object.assign(store, structuredClone(o));
                cb?.();
                const c = Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { newValue: v }]));
                for (const l of listeners) l(c, "local");
            },
        },
    },
    runtime: { lastError: undefined, sendMessage: () => {} },
};
const files = new Map<string, { text: string; t: number }>();
let clock = 1;
const fsOpts: Parameters<typeof pathDir>[1] = { tick: () => clock++, dots: true };
const dir = pathDir(files, fsOpts);
vi.mock("../src/shared/folderSync", async (orig) => ({ ...(await orig<any>()), loadSavedHandle: async () => dir, saveHandle: async () => {}, clearSavedHandle: async () => {} }));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
    files.clear();
    for (const k of Object.keys(store)) delete store[k];
});

const CODE = `import { tweak } from "tangitweak"; tweak.params({ n: { type: "number", default: 1 } });`;
const json = (p: string) => JSON.parse(files.get(p)!.text);

describe("settings.json folder sync", () => {
    it("holds the globals only: exported, applied from disk, never rewritten when stable, and a broken one is left alone", async () => {
        const sync = await import("../src/background/folderSync");
        const ss = await import("../src/background/engine/scriptStore");
        await seedBundle("s");
        await ss.saveScript({ id: ss.newId(), name: "s/index", code: CODE });
        await sync.startFromStoredHandle();
        await sleep(600);
        expect(files.get("settings.json")!.text).toBe("{}\n");
        expect(files.has("settings.schema.json")).toBe(false);

        files.set("settings.json", { text: JSON.stringify({ logLevel: "warn" }, null, 2) + "\n", t: clock++ });
        await sleep(1500);
        expect(store.resLogLevel).toBe("warn");
        const stable = files.get("settings.json")!;
        await sleep(1500);
        expect(files.get("settings.json")).toBe(stable);

        files.set("settings.json", { text: "{ broken\n", t: clock++ });
        await sleep(1500);
        expect(store.resLogLevel).toBe("warn");
        expect(files.get("settings.json")!.text).toBe("{ broken\n");
        await sync.stop();
    }, 20000);

    it("a settings.json save in the Editor is written out to the synced folder without echo", async () => {
        const sync = await import("../src/background/folderSync");
        const { applySettingsText } = await import("../src/background/settingsFile");
        await sync.startFromStoredHandle();
        await sleep(600);
        const edited = JSON.stringify({ logLevel: "error" }, null, 2) + "\n";
        expect((await applySettingsText(edited)).error).toBeUndefined();
        await sync.exportSettingsFrom();
        expect(files.get("settings.json")!.text).toBe(edited);
        const stamp = files.get("settings.json")!.t;
        await sleep(1500); // the poll must not bounce it back
        expect(files.get("settings.json")!.t).toBe(stamp);
        expect(store.resLogLevel).toBe("error");
        await sync.stop();
    }, 20000);

    it("a Settings dialog change to any setting reaches settings.json in the folder", async () => {
        const sync = await import("../src/background/folderSync");
        await sync.startFromStoredHandle();
        await sleep(600);
        chrome.storage.local.set({ resStoreCap: 4 });
        await sleep(1500);
        expect(json("settings.json")).toEqual({ storeCap: 4 });
        chrome.storage.local.set({ resTextTypes: ["text/*"] });
        await sleep(1500);
        expect(json("settings.json")).toEqual({ storeCap: 4, textTypes: ["text/*"] });
        await sync.stop();
    }, 20000);
});

describe("a tweak's data folder in the synced folder", () => {
    it("mirrors .tweak/settings.json both ways with only the non-default params, and reports an invalid file without applying it", async () => {
        const sync = await import("../src/background/folderSync");
        const ss = await import("../src/background/engine/scriptStore");
        await seedBundle("s");
        const id = ss.newId();
        await ss.saveScript({ id, name: "s/index", code: CODE });
        await sync.startFromStoredHandle();
        await sleep(600);
        expect(json("s/.tweak/settings.json")).toEqual({ enabled: true });

        await ss.setParamValue(id, "n", 7);
        await sync.flush();
        expect(json("s/.tweak/settings.json")).toEqual({ enabled: true, params: { n: 7 } });
        await ss.setParamValue(id, "n", 1); // back at its default: gone from the file
        await sync.flush();
        expect(json("s/.tweak/settings.json")).toEqual({ enabled: true });

        files.set("s/.tweak/settings.json", { text: JSON.stringify({ enabled: false, params: { n: 9 } }), t: clock++ });
        await sync.flush();
        expect((await ss.getScript(id))!.enabled).toBe(false);
        expect((await ss.getParamValues(id)).n).toBe(9);

        // invalid: reported, not applied, and not overwritten by later changes
        files.set("s/.tweak/settings.json", { text: JSON.stringify({ enabled: true, params: { n: "x" } }), t: clock++ });
        await sync.flush();
        expect((await ss.getScript(id))!.enabled).toBe(false);
        expect((await ss.getParamValues(id)).n).toBe(9);
        await ss.setParamValue(id, "n", 4);
        await sync.flush();
        expect(json("s/.tweak/settings.json").params.n).toBe("x");

        // fixed on disk: applies again
        files.set("s/.tweak/settings.json", { text: JSON.stringify({ enabled: true }), t: clock++ });
        await sync.flush();
        expect((await ss.getScript(id))!.enabled).toBe(true);
        expect((await ss.getParamValues(id)).n).toBe(1);
        // deleted on disk: back to its defaults, and written again
        await ss.setParamValue(id, "n", 3);
        await sync.flush();
        files.delete("s/.tweak/settings.json");
        await ss.setEnabled(id, false); // a queued export must leave the unseen deletion for the poller
        await sync.flush();
        expect((await ss.getParamValues(id)).n).toBe(1);
        expect(json("s/.tweak/settings.json")).toEqual({ enabled: true });
        await sync.stop();
    }, 20000);

    it("writes one stores/<id>.json per persisted global store, applies edits on disk, and deletes a store whose file goes", async () => {
        const sync = await import("../src/background/folderSync");
        const ss = await import("../src/background/engine/scriptStore");
        const { storeOwner } = await import("../src/background/engine/stores");
        await seedBundle("kit");
        const id = ss.newId();
        await ss.saveScript({ id, name: "kit/index", code: "// ok" });
        await ss.saveScript({ id: ss.newId(), name: "kit/helper", code: "// a module" });
        storeOwner.forget(id);
        await sync.startFromStoredHandle({ fresh: true });
        await sleep(300);
        expect([...files.keys()].filter((p) => p.includes("/stores/"))).toEqual([]);

        await storeOwner.replace(id, "flags", { beta: true });
        await storeOwner.replace(id, "cart", { n: 2 });
        await sync.flush();
        expect(json("kit/.tweak/stores/flags.json")).toEqual({ beta: true });
        expect(json("kit/.tweak/stores/cart.json")).toEqual({ n: 2 });

        files.set("kit/.tweak/stores/cart.json", { text: '{"n":9}', t: clock++ });
        files.set("kit/.tweak/stores/extra.json", { text: '{"on":true}', t: clock++ });
        await sync.flush();
        expect(storeOwner.get(id, "cart")?.data).toEqual({ n: 9 });
        expect(storeOwner.get(id, "extra")?.data).toEqual({ on: true });

        files.delete("kit/.tweak/stores/extra.json");
        await sync.flush();
        expect(storeOwner.get(id, "extra")).toBeUndefined();

        // not an object: reported and left alone
        files.set("kit/.tweak/stores/cart.json", { text: "[1]", t: clock++ });
        await sync.flush();
        expect(storeOwner.get(id, "cart")?.data).toEqual({ n: 9 });
        await storeOwner.replace(id, "cart", { n: 10 });
        await sync.flush();
        expect(files.get("kit/.tweak/stores/cart.json")!.text).toBe("[1]");

        // a store deleted in the extension takes its file with it
        await storeOwner.deleteStore(id, "flags");
        await sync.flush();
        expect(files.has("kit/.tweak/stores/flags.json")).toBe(false);
        // the data folder is no script, module or data file
        expect((await ss.listScripts()).map((s) => s.meta.name).sort()).toEqual(["kit/helper", "kit/index"]);
        expect((await ss.listDataFiles()).map((d) => d.path)).toEqual(["kit/package.json"]);
        await sync.stop();
    }, 20000);

    it("changing the Tweak data folder setting moves every tweak's folder; an invalid or taken name is refused", async () => {
        const sync = await import("../src/background/folderSync");
        const ss = await import("../src/background/engine/scriptStore");
        const { setDataFolder, getDataFolder } = await import("../src/background/tweakDataFiles");
        await seedBundle("a");
        await seedBundle("b");
        const a = ss.newId();
        await ss.saveScript({ id: a, name: "a/index", code: CODE });
        await ss.saveScript({ id: ss.newId(), name: "b/index", code: CODE });
        await ss.setParamValue(a, "n", 5);
        await sync.startFromStoredHandle();
        await sleep(600);
        files.set("a/.tweak/notes.md", { text: "mine", t: clock++ });

        for (const bad of ["", "a/b", "..", ".", "node_modules", "s p", "x\\y"]) expect((await setDataFolder(bad)).error).toBeTruthy();
        await ss.saveDataFile({ path: "b/data/keep.json", text: "{}" });
        expect((await setDataFolder("data")).error).toMatch(/b\/data already exists/);
        expect(await getDataFolder()).toBe(".tweak");

        expect(await setDataFolder(".state")).toEqual({});
        expect(store.resDataFolder).toBe(".state");
        await sync.flush();
        await sleep(100);
        await sync.flush();
        expect([...files.keys()].filter((p) => p.startsWith("a/") || p.startsWith("b/")).sort()).toEqual([
            "a/.state/notes.md",
            "a/.state/settings.json",
            "a/index.ts",
            "a/package.json",
            "b/.state/settings.json",
            "b/data/keep.json",
            "b/index.ts",
            "b/package.json",
        ]);
        expect(json("a/.state/settings.json")).toEqual({ enabled: true, params: { n: 5 } });
        expect((await ss.getParamValues(a)).n).toBe(5);
        await sync.stop();
    }, 20000);

    it("resuming or re-calling startFromStoredHandle skips unchanged settings and .tweak files, while applying edits made while stopped", async () => {
        const sync = await import("../src/background/folderSync");
        const ss = await import("../src/background/engine/scriptStore");
        const { clearDebugBuffer, getDebugBuffer } = await import("../src/shared/debugLog");
        await seedBundle("s");
        const id = ss.newId();
        await ss.saveScript({ id, name: "s/index", code: CODE });
        await ss.setParamValue(id, "n", 3);
        await sync.startFromStoredHandle({ fresh: true });
        await sleep(200);

        // redundant startFromStoredHandle while already watching (resumingSame) is a no-op
        clearDebugBuffer();
        await sync.startFromStoredHandle();
        expect(getDebugBuffer().filter((e) => e.src === "sync" && /changed on disk/.test(e.msg))).toEqual([]);

        // clean resume after worker halt: unchanged settings.json and .tweak/settings.json are not re-applied
        sync.halt();
        // Resume an older profile, which kept the data-folder signatures inside folderSyncKnown.
        store.folderSyncKnown.dataSigs = store.folderSyncDataSigs;
        delete store.folderSyncDataSigs;
        clearDebugBuffer();
        const { onBusyChange } = await import("../src/background/engine/busy");
        const busyTransitions: boolean[] = [];
        const offBusy = onBusyChange((b) => busyTransitions.push(b));
        await sync.startFromStoredHandle();
        offBusy();
        expect(busyTransitions).toEqual([true, false]);
        expect(getDebugBuffer().filter((e) => e.src === "sync" && /changed on disk/.test(e.msg))).toEqual([]);

        // edit made on disk while worker was stopped IS applied once on resume
        sync.halt();
        files.set("s/.tweak/settings.json", { text: JSON.stringify({ enabled: true, params: { n: 8 } }), t: clock++ });
        clearDebugBuffer();
        await sync.startFromStoredHandle();
        expect((await ss.getParamValues(id)).n).toBe(8);
        const applied = getDebugBuffer().filter((e) => e.src === "sync" && /s\/\.tweak\/settings\.json changed on disk/.test(e.msg));
        expect(applied).toHaveLength(1);
        // the file is a field, and the line belongs to one numbered sync pass
        expect(applied[0].tags).toEqual({ op: expect.stringMatching(/^sync#\d+$/), file: "s/.tweak/settings.json" });
        await sync.stop();
    }, 20000);
    it("a script change writes only that tweak's data folder, not every tweak's", async () => {
        const sync = await import("../src/background/folderSync");
        const ss = await import("../src/background/engine/scriptStore");
        const { perf } = await import("../src/background/perfMonitor");
        await seedBundle("a");
        await seedBundle("b");
        const a = ss.newId();
        await ss.saveScript({ id: a, name: "a/index", code: CODE });
        await ss.saveScript({ id: ss.newId(), name: "b/index", code: CODE });
        await sync.startFromStoredHandle({ fresh: true });
        await sleep(600);
        const spy = vi.spyOn(perf, "exportTweakData");

        await ss.setEnabled(a, false);
        await sleep(600);
        expect(json("a/.tweak/settings.json")).toEqual({ enabled: false });
        expect(spy.mock.calls.map((c) => c[1])).toEqual([1]);
        spy.mockRestore();
        await sync.stop();
    }, 20000);
    it("turning a tweak off touches only its settings.json, without exporting store values or reconciling the workspace", async () => {
        // watched, not polled: the export is the only thing reading the data folder
        (globalThis as any).FileSystemObserver = class {
            async observe() {}
            disconnect() {}
        };
        try {
            const sync = await import("../src/background/folderSync");
            const ss = await import("../src/background/engine/scriptStore");
            const { storeOwner } = await import("../src/background/engine/stores");
            const { perf } = await import("../src/background/perfMonitor");
            await seedBundle("kit");
            const id = ss.newId();
            await ss.saveScript({ id, name: "kit/index", code: "// ok" });
            storeOwner.forget(id);
            await sync.startFromStoredHandle({ fresh: true });
            await storeOwner.replace(id, "flags", { beta: true });
            await storeOwner.replace(id, "cart", { n: 2 });
            await sync.flush();
            expect(json("kit/.tweak/stores/cart.json")).toEqual({ n: 2 });

            const read = new Set<string>();
            fsOpts.onGetFile = (p) => void read.add(p);
            const stores = vi.spyOn(storeOwner, "exportPersisted");
            const inventory = store.folderSyncKnown;
            const exported = new Promise<void>((r) => vi.spyOn(perf, "exportTweakData").mockImplementationOnce(() => r()));
            await ss.setEnabled(id, false);
            await exported;
            fsOpts.onGetFile = undefined;
            expect(json("kit/.tweak/settings.json")).toEqual({ enabled: false });
            expect([...read]).toEqual(["kit/.tweak/settings.json"]);
            expect(stores).not.toHaveBeenCalled();
            expect(store.folderSyncKnown).toBe(inventory);
            // The worker dies after the next click but before the debounced folder write. Its own previous
            // write is recognized on resume, so the stale file doesn't undo the latest switch in storage.
            await ss.setEnabled(id, true);
            sync.halt();
            await sync.startFromStoredHandle();
            expect((await ss.getScript(id))!.enabled).toBe(true);
            expect(json("kit/.tweak/settings.json")).toEqual({ enabled: true });
            await sync.stop();
        } finally {
            fsOpts.onGetFile = undefined;
            vi.restoreAllMocks();
            delete (globalThis as any).FileSystemObserver;
        }
    }, 20000);
    it("another browser's change to one tweak's data folder reads that folder only, not every tweak's", async () => {
        let emit: ((records: any[]) => void) | null = null;
        (globalThis as any).FileSystemObserver = class {
            constructor(cb: (records: any[]) => void) {
                emit = cb;
            }
            async observe() {}
            disconnect() {}
        };
        try {
            const sync = await import("../src/background/folderSync");
            const ss = await import("../src/background/engine/scriptStore");
            const { perf } = await import("../src/background/perfMonitor");
            await seedBundle("a");
            await seedBundle("b");
            const a = ss.newId();
            await ss.saveScript({ id: a, name: "a/index", code: CODE });
            await ss.saveScript({ id: ss.newId(), name: "b/index", code: CODE });
            await sync.startFromStoredHandle({ fresh: true });
            expect(json("b/.tweak/settings.json")).toEqual({ enabled: true });

            const read = new Set<string>();
            fsOpts.onGetFile = (p) => void (p.includes("/.tweak/") && read.add(p));
            const polled = new Promise<void>((r) => vi.spyOn(perf, "poll").mockImplementationOnce(() => r()));
            files.set("a/.tweak/settings.json", { text: JSON.stringify({ enabled: false }), t: clock++ });
            emit!([{ type: "modified", relativePathComponents: ["a", ".tweak", "settings.json"] }]);
            await polled;
            fsOpts.onGetFile = undefined;
            expect((await ss.getScript(a))!.enabled).toBe(false);
            expect([...read].filter((p) => !p.startsWith("a/"))).toEqual([]);
            await sync.stop();
        } finally {
            fsOpts.onGetFile = undefined;
            vi.restoreAllMocks();
            delete (globalThis as any).FileSystemObserver;
        }
    }, 20000);
    it("a store file moved from one tweak's data folder to another's leaves the first tweak and joins the second", async () => {
        let emit: ((records: any[]) => void) | null = null;
        (globalThis as any).FileSystemObserver = class {
            constructor(cb: (records: any[]) => void) {
                emit = cb;
            }
            async observe() {}
            disconnect() {}
        };
        try {
            const sync = await import("../src/background/folderSync");
            const ss = await import("../src/background/engine/scriptStore");
            const { storeOwner } = await import("../src/background/engine/stores");
            const { perf } = await import("../src/background/perfMonitor");
            await seedBundle("a");
            await seedBundle("b");
            const a = ss.newId();
            const b = ss.newId();
            await ss.saveScript({ id: a, name: "a/index", code: "// ok" });
            await ss.saveScript({ id: b, name: "b/index", code: "// ok" });
            storeOwner.forget(a);
            storeOwner.forget(b);
            await sync.startFromStoredHandle({ fresh: true });
            await storeOwner.replace(b, "cart", { n: 2 });
            await sync.flush();

            const polled = new Promise<void>((r) => vi.spyOn(perf, "poll").mockImplementationOnce(() => r()));
            files.set("a/.tweak/stores/cart.json", files.get("b/.tweak/stores/cart.json")!);
            files.delete("b/.tweak/stores/cart.json");
            emit!([{ type: "moved", relativePathComponents: ["a", ".tweak", "stores", "cart.json"], relativePathMovedFrom: ["b", ".tweak", "stores", "cart.json"] }]);
            await polled;
            expect(storeOwner.get(a, "cart")?.data).toEqual({ n: 2 });
            expect(storeOwner.get(b, "cart")).toBeUndefined();
            await sync.stop();
        } finally {
            vi.restoreAllMocks();
            delete (globalThis as any).FileSystemObserver;
        }
    }, 20000);
    it("turning a tweak back on after the folder turned it off writes it, so the folder doesn't keep it off", async () => {
        const sync = await import("../src/background/folderSync");
        const ss = await import("../src/background/engine/scriptStore");
        await seedBundle("a");
        const a = ss.newId();
        await ss.saveScript({ id: a, name: "a/index", code: CODE });
        await sync.startFromStoredHandle({ fresh: true });
        await sleep(600);

        // another browser syncing the folder (or an editor) turns it off
        files.set("a/.tweak/settings.json", { text: JSON.stringify({ enabled: false }), t: clock++ });
        await sync.flush();
        expect((await ss.getScript(a))!.enabled).toBe(false);

        await ss.setEnabled(a, true);
        await sleep(600);
        expect(json("a/.tweak/settings.json").enabled).toBe(true);
        await sync.stop();
    }, 20000);
    it("another browser's write landing while this one re-exports what it applied is applied, not overwritten", async () => {
        const sync = await import("../src/background/folderSync");
        const ss = await import("../src/background/engine/scriptStore");
        await seedBundle("a");
        const a = ss.newId();
        await ss.saveScript({ id: a, name: "a/index", code: CODE });
        await sync.startFromStoredHandle({ fresh: true });
        await sleep(600);

        // the other browser turns it off, then back on just after the re-export of the "off" took its snapshot
        const path = "a/.tweak/settings.json";
        let applied = false;
        const unlisten = ss.onScriptsChanged(() => (applied = true));
        fsOpts.onGetFile = (p) => {
            if (!applied || p !== path) return;
            fsOpts.onGetFile = undefined;
            files.set(path, { text: JSON.stringify({ enabled: true }), t: clock++ });
        };
        files.set(path, { text: JSON.stringify({ enabled: false }), t: clock++ });
        await sync.flush();
        unlisten();
        expect(fsOpts.onGetFile).toBeUndefined();
        expect(json(path).enabled).toBe(true);
        await sync.flush();
        expect((await ss.getScript(a))!.enabled).toBe(true);
        await sync.stop();
    }, 20000);
});

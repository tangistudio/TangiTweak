import { describe, it, expect, beforeEach, vi } from "vitest";
import { bundlePkg } from "./bundleHelper";

// The synced folder mirrors the explorer: subfolders (empty ones too),
// scripts in them and JSON data files, both ways, without echoes.

const store: Record<string, any> = {};
const storageListeners: ((c: Record<string, any>) => void)[] = [];
(globalThis as any).chrome = {
    storage: {
        local: {
            onChanged: { addListener: (fn: any) => storageListeners.push(fn) },
            get: (k: any, cb: any) => {
                const keys = k === null ? Object.keys(store) : Array.isArray(k) ? k : [k];
                cb(Object.fromEntries(keys.filter((x: string) => x in store).map((x: string) => [x, structuredClone(store[x])])));
            },
            set: (o: any, cb?: any) => {
                const changes: Record<string, any> = {};
                for (const [k, v] of Object.entries(o)) changes[k] = { oldValue: store[k], newValue: v };
                Object.assign(store, structuredClone(o));
                cb?.();
                for (const l of storageListeners) l(changes);
            },
            remove: (k: any, cb?: any) => ((Array.isArray(k) ? k : [k]).forEach((x: string) => delete store[x]), cb?.()),
        },
    },
    runtime: { lastError: undefined, sendMessage: () => {} },
};

interface Dir {
    files: Map<string, { text: string; t: number }>;
    dirs: Map<string, Dir>;
}
const newDir = (): Dir => ({ files: new Map(), dirs: new Map() });
let root = newDir();
/** every write/delete the extension makes in the folder */
const ops: string[] = [];
let clock = 1;
const notFound = () => Object.assign(new Error("nf"), { name: "NotFoundError" });
const fileObj = (f: { text: string; t: number }) => ({ lastModified: f.t, size: f.text.length, text: async () => f.text });

function fakeDir(d: Dir, name: string, prefix = ""): any {
    return {
        kind: "directory",
        name,
        async *values() {
            for (const [n, f] of d.files) yield { kind: "file", name: n, getFile: async () => fileObj(f) };
            for (const [n, sub] of d.dirs) yield fakeDir(sub, n, prefix + n + "/");
        },
        async getFileHandle(n: string, o?: any) {
            if (!d.files.has(n)) {
                if (!o?.create) throw notFound();
                d.files.set(n, { text: "", t: clock++ });
            }
            return {
                getFile: async () => fileObj(d.files.get(n)!),
                createWritable: async () => ({
                    write: async (t: string) => {
                        ops.push(`write ${prefix}${n}`);
                        d.files.set(n, { text: t, t: clock++ });
                    },
                    close: async () => {},
                }),
            };
        },
        async getDirectoryHandle(n: string, o?: any) {
            if (!d.dirs.has(n)) {
                if (!o?.create) throw notFound();
                ops.push(`mkdir ${prefix}${n}`);
                d.dirs.set(n, newDir());
            }
            return fakeDir(d.dirs.get(n)!, n, prefix + n + "/");
        },
        async removeEntry(n: string) {
            const sub = d.dirs.get(n);
            if (sub) {
                if (sub.files.size || sub.dirs.size) throw Object.assign(new Error("not empty"), { name: "InvalidModificationError" });
                d.dirs.delete(n);
            } else if (!d.files.delete(n)) throw notFound();
            ops.push(`delete ${prefix}${n}`);
        },
    };
}
const dirAt = (path: string, create = true): Dir | undefined => {
    let d: Dir | undefined = root;
    for (const seg of path.split("/").filter(Boolean)) {
        if (!d!.dirs.has(seg)) {
            if (!create) return undefined;
            d!.dirs.set(seg, newDir());
        }
        d = d!.dirs.get(seg);
    }
    return d;
};
const split = (p: string) => [p.slice(0, p.lastIndexOf("/") + 1), p.slice(p.lastIndexOf("/") + 1)];
const put = (path: string, text: string) => {
    const [dir, name] = split(path);
    dirAt(dir)!.files.set(name, { text, t: clock++ });
};
const read = (path: string) => {
    const [dir, name] = split(path);
    return dirAt(dir, false)?.files.get(name)?.text;
};
/** every file on disk, by path */
const tree = (d: Dir = root, prefix = ""): string[] => [
    ...[...d.files.keys()].map((n) => prefix + n),
    ...[...d.dirs].flatMap(([n, sub]) => [prefix + n + "/", ...tree(sub, prefix + n + "/")]),
];

/** what the background sent the Editor */
const sent: any[] = [];
vi.mock("../src/background/engine/logs", async (orig) => ({ ...(await orig<any>()), broadcastToUi: (m: any) => sent.push(m) }));
/** the phases of the progress steps sent, in order, repeats collapsed */
const phases = () => sent.filter((m) => m.type === "progress").map((m) => m.phase).filter((p, i, a) => p !== a[i - 1]);

vi.mock("../src/shared/folderSync", async (orig) => ({ ...(await orig<any>()), loadSavedHandle: async () => fakeDir(root, "d"), saveHandle: async () => {}, clearSavedHandle: async () => {} }));

const ss = () => import("../src/background/engine/scriptStore");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function settled(sync: typeof import("../src/background/folderSync")) {
    for (let i = 0; i < 3; i++) {
        await sleep(350);
        await sync.flush();
    }
}
const scripts = async () => (await (await ss()).listScripts()).map((s) => s.meta.name);
const dataPaths = async () => (await (await ss()).listDataFiles()).map((d) => d.path);
const folders = async () => (await ss()).listFolders();
/** the ops on synced files and folders (not the generated support files) */
const syncedOps = () => ops.filter((o) => !/ (settings\.yaml|settings\.schema\.json|tsconfig\.json|tangitweak\.d\.ts|\.tangitweak-backup.*)$/.test(o));

const IMPORTER = `import { tweak } from "tangitweak";\nimport limits from "./mock/rate-limits.json";\ntweak.params({ max: { type: "number", default: limits.max } });`;

/** a synced folder with a folder `mock` (a library, a data file), an importer at the root and an empty folder */
async function setup() {
    put("main.ts", IMPORTER);
    put("mock/helpers.ts", "export const h = 1;");
    put("mock/rate-limits.json", '{ "max": 5 }');
    dirAt("empty");
    await import("../src/shared/transpile"); // registered per module graph (reset between tests)
    const sync = await import("../src/background/folderSync");
    await sync.startFromStoredHandle({ fresh: true });
    await settled(sync);
    ops.length = 0;
    return sync;
}

beforeEach(async () => {
    const sync = await import("../src/background/folderSync");
    await sync.stop();
    vi.resetModules();
    root = newDir();
    ops.length = 0;
    sent.length = 0;
    storageListeners.length = 0;
    for (const k of Object.keys(store)) delete store[k];
});

describe("folder sync: folders and data files", () => {
    it("imports subfolders recursively, skipping dot folders, node_modules and tooling config", async () => {
        put("node_modules/pkg/index.ts", "// no");
        put(".git/hooks/x.ts", "// no");
        // a folder's own package.json and tsconfig.json are data files (a tweak's); lockfiles aren't
        put("mock/package.json", "{}");
        put("mock/tsconfig.json", "{}");
        put("mock/package-lock.json", "{}");
        put("mock/api/types.d.ts", "// no");
        put("mock/api/deep.json", "[1]");
        put("icons/logo.svg", "<svg/>");
        const sync = await setup();
        expect((await scripts()).sort()).toEqual(["main", "mock/helpers"]);
        expect(await dataPaths()).toEqual(["icons/logo.svg", "mock/api/deep.json", "mock/package.json", "mock/rate-limits.json", "mock/tsconfig.json"]);
        expect(await folders()).toEqual(["empty", "icons", "mock", "mock/api"]);
        // a file outside any tweak's folder is kept, flagged
        const main = (await (await ss()).listScripts()).find((s) => s.meta.name === "main")!;
        expect(main.error).toMatch(/^Needs a rewrite:/);
        // lockfiles and node_modules left alone; root package.json is TangiTweak-managed
        expect(read("mock/package.json")).toBe("{}");
        expect(read("mock/package-lock.json")).toBe("{}");
        expect(JSON.parse(read("package.json")!).$comment).toContain("Auto-generated by TangiTweak");
        expect(read("node_modules/pkg/index.ts")).toBe("// no");
        await sync.stop();
    });

    it("writes the built-ins' typings (valtio, React) under .tangitweak/types/builtin/ for external editors", async () => {
        const rt = (globalThis as any).chrome.runtime;
        rt.getURL = (p: string) => `chrome-extension://t/${p}`;
        vi.stubGlobal("fetch", async (url: string) => {
            expect(url).toBe("chrome-extension://t/lib/builtin-types.json");
            return new Response(JSON.stringify({ "valtio/esm/index.d.mts": "export declare const v: 1;", "@types/react/index.d.ts": "export = React;" }));
        });
        try {
            const sync = await setup();
            expect(read(".tangitweak/types/builtin/valtio/esm/index.d.mts")).toBe("export declare const v: 1;");
            expect(read(".tangitweak/types/builtin/@types/react/index.d.ts")).toBe("export = React;");
            // not scripts
            expect((await scripts()).sort()).toEqual(["main", "mock/helpers"]);
            await sync.stop();
        } finally {
            delete rt.getURL;
            vi.unstubAllGlobals();
        }
    });

    it("an edited data file on disk recompiles its importers; invalid JSON is their compile error", async () => {
        // mock is a tweak whose entry imports its data file
        put("mock/package.json", bundlePkg("mock"));
        put("mock/index.ts", IMPORTER.replace("./mock/", "./"));
        const sync = await setup();
        const app = async () => (await (await ss()).listScripts()).find((s) => s.meta.name === "mock/index")!;
        expect((await app()).error).toBeNull();
        expect((await app()).paramDefs?.max.default).toBe(5);
        put("mock/rate-limits.json", '{ "max": 9 }');
        await settled(sync);
        expect((await app()).paramDefs?.max.default).toBe(9);
        put("mock/rate-limits.json", '{ "max": }');
        await settled(sync);
        expect((await app()).error).toMatch(/mock\/rate-limits\.json:1:\d+ is not valid JSON/);
        expect((await (await ss()).listDataFiles()).find((d) => d.path === "mock/rate-limits.json")!.text).toBe('{ "max": }');
        expect(syncedOps()).toEqual([]);
        await sync.stop();
    });

    it("mirrors new folders, data files and scripts in folders to disk, without echo", async () => {
        const sync = await setup();
        const s = await ss();
        await s.createFolder("fixtures/empty");
        await s.saveDataFile({ path: "fixtures/users.json", text: "[]" });
        await s.saveScript({ id: s.newId(), name: "fixtures/seed", code: "// seed" });
        await settled(sync);
        expect(read("fixtures/users.json")).toBe("[]");
        expect(read("fixtures/seed.ts")).toBe("// seed");
        expect(tree()).toContain("fixtures/empty/");
        const before = JSON.stringify(store);
        ops.length = 0;
        await settled(sync);
        expect(ops).toEqual([]);
        expect(JSON.stringify(store)).toBe(before);
        await sync.stop();
    });

    it("an external edit of a data file is only received", async () => {
        const sync = await setup();
        put("mock/rate-limits.json", '{ "max": 6 }');
        await settled(sync);
        expect((await (await ss()).listDataFiles())[0].text).toBe('{ "max": 6 }');
        expect(syncedOps()).toEqual([]);
        await sync.stop();
    });

    it("a folder renamed on disk keeps the scripts and data files (same ids)", async () => {
        const sync = await setup();
        const s = await ss();
        const lib = (await s.listScripts()).find((x) => x.meta.name === "mock/helpers")!;
        const data = (await s.listDataFiles())[0];
        root.dirs.set("fixtures", root.dirs.get("mock")!);
        root.dirs.delete("mock");
        await settled(sync);
        expect((await s.getScript(lib.id))?.meta.name).toBe("fixtures/helpers");
        expect((await s.getDataFile(data.id))?.path).toBe("fixtures/rate-limits.json");
        expect(await folders()).toEqual(["empty", "fixtures"]);
        expect(syncedOps()).toEqual([]);
        await sync.stop();
    });

    it("a folder renamed or deleted in the extension follows on disk", async () => {
        const sync = await setup();
        const s = await ss();
        await s.renameFolder("mock", "fixtures");
        await settled(sync);
        expect(tree().filter((p) => /mock|fixtures/.test(p)).sort()).toEqual(["fixtures/", "fixtures/helpers.ts", "fixtures/rate-limits.json"]);
        await s.deleteFolder("fixtures");
        await s.deleteFolder("empty");
        await settled(sync);
        expect(tree().filter((p) => /mock|fixtures|empty/.test(p))).toEqual([]);
        expect(await dataPaths()).toEqual([]);
        expect(await scripts()).toEqual(["main"]);
        await sync.stop();
    });

    it("a folder holding files TangiTweak doesn't sync stays on disk", async () => {
        put("README.md", "# Docs");
        put("mock/notes.txt", "notes");
        const sync = await setup();
        expect(await dataPaths()).toContain("README.md");
        await (await ss()).deleteFolder("mock");
        await settled(sync);
        expect(tree().filter((p) => p.startsWith("mock"))).toEqual(["mock/", "mock/notes.txt"]);
        await sync.stop();
    });

    it("a data file changed on both sides while stopped keeps a backup at its relative path", async () => {
        let sync = await setup();
        sync.halt();
        const s = await ss();
        await s.saveDataFile({ id: (await s.listDataFiles())[0].id, text: '{ "max": 1 }' });
        put("mock/rate-limits.json", '{ "max": 2 }');
        vi.resetModules();
        await import("../src/shared/transpile");
        sync = await import("../src/background/folderSync");
        await sync.startFromStoredHandle();
        await settled(sync);
        const backups = tree(dirAt(".tangitweak-backup/mock")!).filter((p) => p.startsWith("rate-limits ") && p.endsWith(".json.bak"));
        expect(backups).toHaveLength(1);
        const kept = (await (await ss()).listDataFiles())[0].text;
        expect(read("mock/rate-limits.json")).toBe(kept);
        expect(dirAt(".tangitweak-backup/mock")!.files.get(backups[0])!.text).toBe(kept === '{ "max": 1 }' ? '{ "max": 2 }' : '{ "max": 1 }');
        await sync.stop();
    });

    it("a sync pass lists and reads every file first, then compiles the scripts together and announces the change once", async () => {
        // a tweak whose entry is listed before the data file and library it imports
        put("app/package.json", bundlePkg("app"));
        put("app/index.ts", `${IMPORTER.replace("./mock/", "./")}\nimport { c } from "./c";\nconsole.log(c);`);
        put("app/c.ts", `import { b } from "./b";\nexport const c = b;`);
        put("app/b.ts", "export const b = 1;");
        put("app/rate-limits.json", '{ "max": 5 }');
        await import("../src/shared/transpile");
        const s = await ss();
        let changes = 0;
        s.onScriptsChanged(() => changes++);
        const sync = await import("../src/background/folderSync");
        await sync.startFromStoredHandle({ fresh: true });
        expect(changes).toBe(1);
        expect(phases()).toEqual(["listing", "reading", "compiling", null]);
        const app = async () => (await s.listScripts()).find((x) => x.meta.name === "app/index")!;
        expect((await app()).error).toBeNull();
        expect((await app()).paramDefs?.max.default).toBe(5);

        // a poll bringing several files (a branch switch) is one change too
        await settled(sync);
        sent.length = 0;
        changes = 0;
        put("app/d.ts", "export const d = 2;");
        put("app/b.ts", `import { d } from "./d";\nexport const b = d;`);
        put("app/rate-limits.json", '{ "max": 9 }');
        await settled(sync);
        expect(changes).toBe(1);
        expect(phases()).toEqual(["reading", "compiling", null]);
        expect((await app()).error).toBeNull();
        expect((await app()).paramDefs?.max.default).toBe(9);
        await sync.stop();
    });

    it("Import saves folders, data files and scripts as one change, the scripts compiled together", async () => {
        await import("../src/shared/transpile");
        const s = await ss();
        let changes = 0;
        s.onScriptsChanged(() => changes++);
        const { importFiles } = await import("../src/background/engine/importFiles");
        const r = await importFiles({
            folders: ["app", "empty"],
            dataFiles: [
                { path: "app/package.json", text: bundlePkg("app") },
                { path: "app/rate-limits.json", text: '{ "max": 7 }' },
            ],
            scripts: [
                { id: "a", name: "app/index", code: `${IMPORTER.replace("./mock/", "./")}\nimport { b } from "./b";\nconsole.log(b);` },
                { id: "b", name: "app/b", code: `import { c } from "./c";\nexport const b = c;` },
                { id: "c", name: "app/c", code: "export const c = 1;" },
            ],
            deletes: [],
        });
        expect(r).toEqual({ failed: [] });
        expect(changes).toBe(1);
        expect(phases()).toEqual(["compiling", null]);
        expect(await folders()).toEqual(["app", "empty"]);
        const a = (await s.listScripts()).find((x) => x.id === "a")!;
        expect(a.error).toBeNull();
        expect(a.paramDefs?.max.default).toBe(7);
    });

    it("Import leaves out (and reports) an invalid data file or folder, and saves the rest in one write", async () => {
        await import("../src/shared/transpile");
        const s = await ss();
        const { importFiles } = await import("../src/background/engine/importFiles");
        const set = chrome.storage.local.set;
        let writes = 0;
        (chrome.storage.local as any).set = (o: any, cb?: any) => ((writes += "resScripts" in o ? 1 : 0), (set as any)(o, cb));
        try {
            const r = await importFiles({
                folders: ["ok", "bad:name"],
                dataFiles: [
                    { path: "ok/v.json", text: "{}" },
                    { path: "ok/../x.json", text: "{}" },
                ],
                scripts: [{ id: "k", name: "ok/index", code: "export const k = 1;" }],
                deletes: [],
            });
            expect(r.failed).toHaveLength(2);
            expect(r.failed.join("\n")).toMatch(/bad:name/);
            expect(r.failed.join("\n")).toMatch(/x\.json/);
        } finally {
            (chrome.storage.local as any).set = set;
        }
        expect(writes).toBe(1);
        expect((await s.listDataFiles()).map((d) => d.path)).toContain("ok/v.json");
        expect((await s.listScripts()).map((x) => x.meta.name)).toContain("ok/index");
    });
});

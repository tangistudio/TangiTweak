import { describe, it, expect, vi } from "vitest";
import { PACKAGE_TYPINGS_KEY } from "../src/shared/packageImports";

const store: Record<string, any> = {};
const listeners: ((c: Record<string, any>) => void)[] = [];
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
                for (const l of listeners) l(c);
            },
        },
    },
    runtime: { lastError: undefined, sendMessage: () => {}, getURL: (p: string) => `chrome-extension://x/${p}` },
};
(globalThis as any).fetch = async (url: string) =>
    url.endsWith("/tangitweak-sdk.json")
        ? { ok: true, status: 200, json: async () => ({ "index.d.ts": 'declare module "tangitweak" {}\n' }) }
        : { ok: true, status: 200, text: async () => "declare const tt: any;\n", json: async () => ({}) };

type Entry = { kind: "file"; text: string; t: number } | { kind: "directory"; dir: Dir };
interface Dir {
    name: string;
    entries: Map<string, Entry>;
    values(): AsyncGenerator<any>;
    getDirectoryHandle(n: string, o?: any): Promise<Dir>;
    getFileHandle(n: string, o?: any): Promise<any>;
    removeEntry(n: string, o?: any): Promise<void>;
}
let clock = 1;
function fakeDir(name: string): Dir {
    const entries = new Map<string, Entry>();
    return {
        name,
        entries,
        async *values() {
            for (const [n, e] of [...entries]) {
                if (e.kind === "directory") yield { kind: "directory", name: n };
                else yield { kind: "file", name: n, getFile: async () => ({ lastModified: e.t, size: e.text.length, text: async () => e.text }) };
            }
        },
        async getDirectoryHandle(n: string, o?: any): Promise<Dir> {
            const e = entries.get(n);
            if (e?.kind === "directory") return e.dir;
            if (e) throw Object.assign(new Error("is a file"), { name: "TypeMismatchError" });
            if (!o?.create) throw Object.assign(new Error("nf"), { name: "NotFoundError" });
            const sub = fakeDir(n);
            entries.set(n, { kind: "directory", dir: sub });
            return sub;
        },
        async getFileHandle(n: string, o?: any) {
            let e = entries.get(n);
            if (e?.kind === "directory") throw Object.assign(new Error("is a directory"), { name: "TypeMismatchError" });
            if (!e) {
                if (!o?.create) throw Object.assign(new Error("nf"), { name: "NotFoundError" });
                entries.set(n, (e = { kind: "file", text: "", t: clock++ }));
            }
            const file = () => entries.get(n) as Extract<Entry, { kind: "file" }>;
            return {
                getFile: async () => ({ lastModified: file().t, size: file().text.length, text: async () => file().text }),
                createWritable: async () => ({ write: async (t: string) => entries.set(n, { kind: "file", text: t, t: clock++ }), close: async () => {} }),
            };
        },
        async removeEntry(n: string, o?: any) {
            const e = entries.get(n);
            if (e?.kind === "directory" && e.dir.entries.size && !o?.recursive) throw new Error("not empty");
            entries.delete(n);
        },
    };
}
const root = fakeDir("d");
vi.mock("../src/shared/folderSync", async (orig) => ({ ...(await orig<any>()), loadSavedHandle: async () => root, saveHandle: async () => {}, clearSavedHandle: async () => {} }));

/** every file under `d` as path → text */
function tree(d: Dir, prefix = ""): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [n, e] of d.entries) {
        if (e.kind === "directory") Object.assign(out, tree(e.dir, `${prefix}${n}/`));
        else out[prefix + n] = e.text;
    }
    return out;
}
const typingsOnDisk = () => Object.fromEntries(Object.entries(tree(root)).filter(([p]) => p.startsWith(".tangitweak/") && !p.startsWith(".tangitweak/sdk/") && p !== ".tangitweak/eslint-plugin.mjs"));

describe("folder sync package typings", () => {
    it("mirrors the stored typings under .tangitweak/types and removes stale ones", async () => {
        store[PACKAGE_TYPINGS_KEY] = {
            files: {
                "unpkg.com/a@1.0.0/package.json": '{"types":"./index.d.ts"}',
                "unpkg.com/a@1.0.0/index.d.ts": "export declare const a: number;\n",
                "node_modules/b/package.json": '{"types":"../../unpkg.com/b@2.0.0/index.d.ts"}',
                "unpkg.com/b@2.0.0/index.d.ts": "export declare const b: number;\n",
            },
            tops: {},
        };
        const sync = await import("../src/background/folderSync");
        await sync.startFromStoredHandle({ fresh: true });
        await sync.flush();
        expect(typingsOnDisk()).toEqual(Object.fromEntries(Object.entries(store[PACKAGE_TYPINGS_KEY].files).map(([p, t]) => [`.tangitweak/types/${p}`, t])));
        // dot folders aren't scripts or data files
        for (const k of ["resScripts", "resDataFiles", "resFolders"]) expect(JSON.stringify(store[k] ?? null)).not.toContain(".tangitweak");

        // b no longer imported; a's entry changed
        chrome.storage.local.set({
            [PACKAGE_TYPINGS_KEY]: {
                files: {
                    "unpkg.com/a@1.0.0/package.json": '{"types":"./index.d.ts"}',
                    "unpkg.com/a@1.0.0/index.d.ts": "export declare const a: string;\n",
                },
                tops: {},
            },
        });
        await sync.flush();
        expect(typingsOnDisk()).toEqual({
            ".tangitweak/types/unpkg.com/a@1.0.0/package.json": '{"types":"./index.d.ts"}',
            ".tangitweak/types/unpkg.com/a@1.0.0/index.d.ts": "export declare const a: string;\n",
        });

        // nothing left → the folder goes (the SDK next to it stays)
        chrome.storage.local.set({ [PACKAGE_TYPINGS_KEY]: { files: {}, tops: {} } });
        await sync.flush();
        expect(typingsOnDisk()).toEqual({});
        expect((root.entries.get(".tangitweak") as any).dir.entries.has("types")).toBe(false);
        expect(root.entries.has("tsconfig.json")).toBe(true);
        sync.halt();
    });

    it("skips reading unchanged typings on resume, writes only deltas, and rebuilds if the folder was deleted", async () => {
        store[PACKAGE_TYPINGS_KEY] = {
            files: {
                "unpkg.com/a@1.0.0/index.d.ts": "export declare const a: number;\n",
                "unpkg.com/b@1.0.0/index.d.ts": "export declare const b: number;\n",
            },
            tops: {},
        };
        const sync = await import("../src/background/folderSync");
        await sync.startFromStoredHandle({ fresh: true });
        await sync.flush();

        // Count reads and directory listings inside .tangitweak/types on a clean resume
        const typesDir = ((root.entries.get(".tangitweak") as any).dir.entries.get("types") as any).dir as Dir;
        let typesValuesCalls = 0;
        let aReads = 0;
        const origValues = typesDir.values.bind(typesDir);
        typesDir.values = async function* () {
            typesValuesCalls++;
            yield* origValues();
        };
        const aDir = ((typesDir.entries.get("unpkg.com") as any).dir.entries.get("a@1.0.0") as any).dir as Dir;
        const origAGetFile = aDir.getFileHandle.bind(aDir);
        aDir.getFileHandle = async (n: string, o?: any) => {
            aReads++;
            return origAGetFile(n, o);
        };

        // Unchanged resume: skips reading files and skips pruning walk
        sync.halt();
        await sync.startFromStoredHandle();
        await sync.flush();
        expect(typesValuesCalls).toBe(0);
        expect(aReads).toBe(0);

        // Adding a new file touches only the delta, leaving unchanged files unread and skipping prune
        store[PACKAGE_TYPINGS_KEY] = {
            files: {
                ...store[PACKAGE_TYPINGS_KEY].files,
                "unpkg.com/c@1.0.0/index.d.ts": "export declare const c: number;\n",
            },
            tops: {},
        };
        sync.halt();
        await sync.startFromStoredHandle();
        await sync.flush();
        expect(typesValuesCalls).toBe(0);
        expect(aReads).toBe(0);
        expect(typingsOnDisk()[".tangitweak/types/unpkg.com/c@1.0.0/index.d.ts"]).toBe("export declare const c: number;\n");

        // Deleting .tangitweak/types on disk while stopped forces a full rebuild on resume
        await (root.entries.get(".tangitweak") as any).dir.removeEntry("types", { recursive: true });
        expect(typingsOnDisk()).toEqual({});
        sync.halt();
        await sync.startFromStoredHandle();
        await sync.flush();
        expect(typingsOnDisk()).toEqual(Object.fromEntries(Object.entries(store[PACKAGE_TYPINGS_KEY].files).map(([p, t]) => [`.tangitweak/types/${p}`, t])));
        sync.halt();
    });
});

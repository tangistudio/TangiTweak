import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it, vi } from "vitest";

let local: Map<string, unknown>;

/** a fresh background over the same IndexedDB and chrome.storage.local: the service worker restarted */
const workerRestart = () => {
    vi.resetModules();
    return import("../src/background/engine/scriptStore");
};
const storeDb = () => import("../src/background/engine/storeDb");

beforeEach(() => {
    (globalThis as any).indexedDB = new IDBFactory();
    local = new Map();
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
    it("copies old resStore values over once, keeping them; a key saved here since isn't replaced", async () => {
        local.set("resStore.s1", OLD);
        local.set("resStore.s2", { hits: 1, "$store:cart": { n: 2 } });
        // s2 saved `hits` here already (an earlier copy that stopped part-way, or a save since)
        await (await storeDb()).set("s2", "hits", 7);
        const s = await workerRestart();
        expect(await s.scriptStorageAll("s1")).toEqual(OLD);
        expect(await s.scriptStorageAll("s2")).toEqual({ hits: 7, "$store:cart": { n: 2 } });
        expect(local.get("resStore.s1")).toEqual(OLD);
        expect(local.get("resStoresCopied")).toBe(true);
        // once: a value deleted here doesn't come back on the next start
        await s.scriptStorageDelete("s1", "hits");
        const again = await workerRestart();
        expect(await again.scriptStorageAll("s1")).not.toHaveProperty("hits");
    });

    it("an old value that can't be read: tweak data can't be read either (not empty), until it can", async () => {
        local.set("resStore.s1", OLD);
        const get = (globalThis as any).chrome.storage.local.get;
        let fail = true;
        (globalThis as any).chrome.storage.local.get = (k: any, cb: any) => {
            if (!fail || k !== "resStore.s1") return get(k, cb);
            (globalThis as any).chrome.runtime.lastError = { message: "IO error" };
            try {
                cb(undefined);
            } finally {
                (globalThis as any).chrome.runtime.lastError = undefined;
            }
        };
        (globalThis as any).chrome.storage.local.getKeys = (cb: any) => cb([...local.keys()]);
        const s = await workerRestart();
        await expect(s.scriptStorageAll("s1")).rejects.toThrow(/IO error/);
        await expect(s.scriptStorageSet("s1", "hits", 9)).rejects.toThrow(/IO error/);
        expect(local.has("resStoresCopied")).toBe(false);
        fail = false;
        expect(await s.scriptStorageAll("s1")).toEqual(OLD);
    });

    it("saved data is there after a restart", async () => {
        const s = await workerRestart();
        await s.scriptStorageSet("s1", "$store:prefs", OLD["$store:prefs"]);
        const again = await workerRestart();
        expect(await again.scriptStorageAll("s1")).toEqual({ "$store:prefs": OLD["$store:prefs"] });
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

    it("without IndexedDB, reads and writes fail rather than show or lose data", async () => {
        delete (globalThis as any).indexedDB;
        const s = await workerRestart();
        await expect(s.scriptStorageAll("s1")).rejects.toThrow(/IndexedDB/);
        await expect(s.scriptStorageSet("s1", "a", 1)).rejects.toThrow(/IndexedDB/);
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

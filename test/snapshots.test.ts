import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it, vi } from "vitest";

let session: Map<string, unknown>;

/** a fresh background with the same IndexedDB and chrome.storage.session: the service worker restarted */
const workerRestart = () => {
    vi.resetModules();
    return import("../src/background/engine/snapshots");
};

beforeEach(() => {
    (globalThis as any).indexedDB = new IDBFactory();
    session = new Map();
    (globalThis as any).chrome = {
        storage: {
            session: {
                get: async (k: string) => (session.has(k) ? { [k]: session.get(k) } : {}),
                set: async (o: Record<string, unknown>) => Object.entries(o).forEach(([k, v]) => session.set(k, v)),
            },
        },
    };
});

describe("store snapshots (IndexedDB)", () => {
    it("survive a service-worker restart, with the values from when setMany was called", async () => {
        const before = await workerRestart();
        const data = { count: 1 };
        // first write opens the database; the second reuses it
        const first = before.setMany({ "ttStores.s1.a": { rev: 1, data } });
        data.count = 2;
        await first;
        const second = before.setMany({ "ttStores.s1.b": { rev: 1, data } });
        data.count = 3;
        await second;

        const after = await workerRestart();
        expect(await after.getMany(["ttStores.s1.a", "ttStores.s1.b", "ttStores.s1.c"])).toEqual({
            "ttStores.s1.a": { rev: 1, data: { count: 1 } },
            "ttStores.s1.b": { rev: 1, data: { count: 2 } },
        });
        await after.remove(["ttStores.s1.a"]);
        expect(Object.keys(await after.all())).toEqual(["ttStores.s1.b"]);
    });

    it("are gone after a browser restart or an extension reload (chrome.storage.session was cleared)", async () => {
        const before = await workerRestart();
        await before.setMany({ "ttStores.s1": { v: 2, keys: ["a"] } });

        session.clear();
        const after = await workerRestart();
        expect(await after.get("ttStores.s1")).toBeUndefined();
        expect(await after.all()).toEqual({});
    });
});

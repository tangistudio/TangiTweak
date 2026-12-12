import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { endpointPair } from "../src/shared/wire";
import { ReplicaHub } from "../src/shared/storeReplica";
import { StoreOwner, type StoreOwnerDeps } from "../src/background/engine/storeOwner";
import { withPage } from "../src/shared/currentPage";

let session: Map<string, unknown>;
let snapshots: typeof import("../src/background/engine/snapshots");

const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

beforeEach(async () => {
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
    vi.resetModules();
    snapshots = await import("../src/background/engine/snapshots");
});

afterEach(() => vi.restoreAllMocks());

const deps = (over: Partial<StoreOwnerDeps> = {}): StoreOwnerDeps => ({
    storageAll: async () => ({}),
    storageSet: async () => {},
    sessionGet: snapshots.get,
    sessionGetMany: snapshots.getMany,
    sessionSetMany: snapshots.setMany,
    sessionLogGet: snapshots.getPrefixed,
    sessionRemove: snapshots.remove,
    persistDelayMs: 1,
    sessionDelayMs: 1,
    ...over,
});

/** a TangiRay-like page store: a big list that grows one item at a time */
async function bigPageStore(over: Partial<StoreOwnerDeps> = {}) {
    const owner = new StoreOwner(deps(over));
    const [a, b] = endpointPair();
    owner.attach(a, { all: true });
    const hub = new ReplicaHub({ ctx: "bg" });
    hub.attach(b);
    const ps = hub.pageStore("s1", "net", { items: [] as string[] });
    const add = async (n: number) => {
        for (let i = 0; i < n; i++) withPage("p1", () => ps.items.push("x".repeat(1000)));
        await settle();
        await owner.flush();
    };
    return { owner, add };
}

const KEY = "ttStores.s1.net\u0000p1";
const keys = async () => Object.keys(await snapshots.all()).filter((k) => k.startsWith(KEY));
const batches = async () => (await keys()).filter((k) => k !== KEY);

describe("store snapshots: op batches between full copies", () => {
    it("writes only the new ops after a full copy, and a restart replays them to the same rev", async () => {
        const { owner, add } = await bigPageStore();
        await add(200);
        expect(await batches()).toEqual([]);
        const fullRev = ((await snapshots.get(KEY)) as any).rev;

        await add(2);
        await add(3);
        const saved = await batches();
        expect(saved).toHaveLength(2);
        // the full copy wasn't rewritten
        expect(((await snapshots.get(KEY)) as any).rev).toBe(fullRev);
        expect(JSON.stringify(await snapshots.getPrefixed([KEY + "\u0001"])).length).toBeLessThan(10_000);

        const live = owner.get("s1", "net", "p1")!;
        const after = new StoreOwner(deps());
        const init = await after.init(["s1"], { page: "p1" });
        expect(init.s1["net\u0000p1"]).toEqual({ rev: live.rev, data: live.data });
        expect((live.data as any).items).toHaveLength(205);
    });

    it("writes a full copy a minute after the last one, and removes the batches", async () => {
        const { add } = await bigPageStore();
        await add(200);
        await add(1);
        expect(await batches()).toHaveLength(1);
        const now = Date.now();
        vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
        await add(1);
        expect(await batches()).toEqual([]);
        expect(((await snapshots.get(KEY)) as any).data.items).toHaveLength(202);
    });

    it("writes a full copy once the ops reach half the store", async () => {
        const { add } = await bigPageStore();
        await add(10);
        await add(3);
        expect(await batches()).toHaveLength(1);
        await add(8);
        expect(await batches()).toEqual([]);
        expect(((await snapshots.get(KEY)) as any).data.items).toHaveLength(21);
    });

    it("stops replaying at a missing batch, at that rev", async () => {
        const { owner, add } = await bigPageStore();
        await add(200);
        const fullRev = ((await snapshots.get(KEY)) as any).rev;
        await add(1);
        await add(1);
        await add(1);
        const [, middle] = await batches();
        await snapshots.remove(middle);
        const after = new StoreOwner(deps());
        const init = await after.init(["s1"], { page: "p1" });
        expect(init.s1["net\u0000p1"].rev).toBe(fullRev + 1);
        expect((init.s1["net\u0000p1"].data as any).items).toHaveLength(201);
        expect(owner.get("s1", "net", "p1")!.rev).toBe(fullRev + 3);
    });

    it("removes a page's batches with its copy", async () => {
        const { owner, add } = await bigPageStore();
        await add(200);
        await add(1);
        expect(await keys()).toHaveLength(2);
        owner.dropPage("p1");
        await owner.flush();
        expect(await keys()).toEqual([]);
    });

    it("writes full copies only when the snapshots can't list batches", async () => {
        const { add } = await bigPageStore({ sessionLogGet: undefined });
        await add(200);
        await add(1);
        expect(await keys()).toEqual([KEY]);
        expect(((await snapshots.get(KEY)) as any).data.items).toHaveLength(201);
    });
});

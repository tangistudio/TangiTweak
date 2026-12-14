import { describe, it, expect, vi } from "vitest";
import { subscribe } from "valtio/vanilla";
import { Endpoint, endpointPair } from "../src/shared/wire";
import { ReplicaHub } from "../src/shared/storeReplica";
import { StoreOwner, type StoreOwnerDeps } from "../src/background/engine/storeOwner";
import { applyOps, missingOps, tabScope, tabScopeOfPage } from "../src/shared/storeOps";
import "../src/shared/transpile";
import { compileScript } from "../src/shared/compile";
import { withPage } from "../src/shared/currentPage";

const MB = 1024 * 1024;
const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

function memDeps(over: Partial<StoreOwnerDeps> = {}) {
    const storage = new Map<string, Record<string, any>>();
    const session = new Map<string, any>();
    const deps: StoreOwnerDeps = {
        storageAll: async (s) => structuredClone(storage.get(s) ?? {}),
        storageSet: async (s, k, v) => {
            const o = storage.get(s) ?? {};
            if (v === undefined) delete o[k];
            else o[k] = structuredClone(v);
            storage.set(s, o);
        },
        storageDelete: async (s, k) => {
            const o = storage.get(s);
            if (o) delete o[k];
        },
        sessionGet: async (k) => structuredClone(session.get(k)),
        sessionSet: async (k, v) => void session.set(k, structuredClone(v)),
        sessionRemove: async (k) => {
            for (const x of Array.isArray(k) ? k : [k]) session.delete(x);
        },
        persistDelayMs: 1,
        sessionDelayMs: 1,
        ...over,
    };
    return { deps, storage, session };
}

function setup(over: Partial<StoreOwnerDeps> = {}) {
    const mem = memDeps(over);
    const owner = new StoreOwner(mem.deps);
    const logs: string[] = [];
    const hub = (ctx: string, all = true) => {
        const [a, b] = endpointPair();
        owner.attach(a, { all });
        const h = new ReplicaHub({ ctx, log: (_s, m) => logs.push(m) });
        h.attach(b);
        return { hub: h, ep: b, ownerEp: a };
    };
    return { ...mem, owner, hub, logs };
}

describe("store ops", () => {
    it("drops an op whose parent is gone", () => {
        const d: any = { a: { b: 1 } };
        expect(applyOps(d, [["set", ["x", "y"], 1], ["set", ["a", "c"], 2]])).toHaveLength(1);
        expect(d).toEqual({ a: { b: 1, c: 2 } });
    });
    it("never writes through __proto__", () => {
        const d: any = {};
        applyOps(d, [["set", ["__proto__", "polluted"], 1]]);
        expect(({} as any).polluted).toBeUndefined();
    });
    it("lists initial's missing keys, recursing into objects", () => {
        expect(missingOps({ a: { x: 1 }, b: [1] }, { a: { x: 2, y: 3 }, b: [9, 9], c: true })).toEqual([
            ["set", ["a", "y"], 3],
            ["set", ["c"], true],
        ]);
    });
});

describe("tweak.globalStore replica + owner", () => {
    it("syncs a set, a nested set and a delete to another context", async () => {
        const t = setup();
        const A = t.hub("a");
        const B = t.hub("b");
        const a = A.hub.store("s1", "st", { n: 0, o: { x: 1 } as any, gone: 1 as any });
        const b = B.hub.store("s1", "st", { n: 0, o: { x: 1 } as any, gone: 1 as any });
        await settle();
        a.n = 5;
        a.o.y = { z: [1, 2] };
        delete a.gone;
        await settle();
        expect(b).toEqual({ n: 5, o: { x: 1, y: { z: [1, 2] } } });
        expect(t.owner.get("s1", "st")!.data).toEqual({ n: 5, o: { x: 1, y: { z: [1, 2] } } });
    });

    it("replicates push, shift and splice", async () => {
        const t = setup();
        const A = t.hub("a");
        const B = t.hub("b");
        const a = A.hub.store("s1", "list", { items: [1, 2, 3, 4] });
        const b = B.hub.store("s1", "list", { items: [1, 2, 3, 4] });
        await settle();
        a.items.push(5);
        a.items.shift();
        a.items.splice(1, 2, 9);
        await settle();
        expect(a.items).toEqual([2, 9, 5]);
        expect(b.items).toEqual([2, 9, 5]);
    });

    it("keeps functions and getters local", async () => {
        const t = setup();
        const A = t.hub("a");
        const a = A.hub.store("s1", "c", {
            n: 1,
            inc() {
                this.n++;
            },
            get double() {
                return this.n * 2;
            },
        });
        await settle();
        a.inc();
        await settle();
        expect(a.n).toBe(2);
        expect(a.double).toBe(4);
        expect(t.owner.get("s1", "c")!.data).toEqual({ n: 2 });
    });

    it("refuses a non-JSON value at the write: it throws, and the store is as before", async () => {
        const t = setup();
        const A = t.hub("a");
        const B = t.hub("b");
        const a = A.hub.store("s1", "x", { when: null as any, m: 1, list: [1] as any[] });
        const b = B.hub.store("s1", "x", { when: null as any, m: 1, list: [1] as any[] });
        await settle();
        expect(() => (a.when = new Date())).toThrow(new TypeError(`tweak.globalStore("x"): when: a Date isn't JSON (store date.toISOString() or date.getTime()) — store values must be JSON: plain objects, arrays, strings, finite numbers, booleans and null`));
        expect(a.when).toBe(null);
        expect(() => (a.when = new Map())).toThrow(/when: a Map isn't JSON \(store an object, or \[\.\.\.map\]\)/);
        expect(() => (a.m = NaN)).toThrow(/m: NaN isn't JSON/);
        expect(() => (a.when = { at: { fn() {} } })).toThrow(/when: a function can only be a top-level field/);
        // pushed, then undone: no hole left behind
        expect(() => a.list.push(new Set())).toThrow(/list\.1: a Set isn't JSON/);
        expect(a.list).toEqual([1]);
        expect(a.list.length).toBe(1);
        a.m = 2;
        await settle();
        expect({ a: { ...a }, b: { ...b } }).toEqual({ a: { when: null, m: 2, list: [1] }, b: { when: null, m: 2, list: [1] } });
        expect(t.logs).toEqual([]);
    });

    it("every copy shows what JSON keeps: = undefined deletes, holes and length growth become null", async () => {
        const t = setup();
        const A = t.hub("a");
        const B = t.hub("b");
        const init = () => ({ title: "t" as string | undefined, items: [] as any[], o: {} as any, list: [1, 2, 3] as (number | null)[] });
        const a = A.hub.store("s1", "j", init());
        const b = B.hub.store("s1", "j", init());
        await settle();
        a.title = undefined;
        a.items.length = 3;
        a.o.x = { keep: 1, drop: undefined };
        a.list[5] = 6;
        delete a.list[0];
        a.list.pop();
        // the writer's copy already is what JSON keeps
        expect("title" in a).toBe(false);
        expect(a.items).toEqual([null, null, null]);
        expect(0 in a.items).toBe(true);
        expect(Object.keys(a.o.x)).toEqual(["keep"]);
        expect(a.list).toEqual([null, 2, 3, null, null]);
        await settle();
        const want = { items: [null, null, null], o: { x: { keep: 1 } }, list: [null, 2, 3, null, null] };
        expect(JSON.parse(JSON.stringify(a))).toEqual(want);
        expect({ ...a }).toEqual({ ...b });
        expect("title" in b).toBe(false);
        expect(b.items).toEqual([null, null, null]);
        expect(b.list).toEqual(want.list);
        expect(t.owner.get("s1", "j")!.data).toEqual(want);
    });

    it("throws for a non-JSON initial", () => {
        const t = setup();
        expect(() => t.hub("a").hub.store("s1", "x", { m: new Map() })).toThrow(/initial\.m: a Map isn't JSON/);
    });

    it("reverts a change that makes the store too large", async () => {
        const t = setup();
        const A = t.hub("a");
        const a = A.hub.store("s1", "big", { s: "" });
        await settle();
        a.s = "x".repeat(1024 * 1024 + 1);
        await settle();
        expect(a.s).toBe("");
        expect(t.logs.join()).toMatch(/over 1 MB/);
    });

    it("reports a store over the limit once, naming its biggest keys, until it shrinks", async () => {
        const t = setup();
        const A = t.hub("a");
        const a = A.hub.store("s1", "big", { log: "x".repeat(700 * 1024), entities: "", n: 0 });
        await settle();
        for (let i = 0; i < 3; i++) {
            a.entities = "y".repeat(400 * 1024 + i);
            await settle();
        }
        expect(a.entities).toBe("");
        const over = t.logs.filter((l) => /over 1 MB/.test(l));
        expect(over).toHaveLength(1);
        expect(over[0]).toMatch(/log 700 KB, entities 400 KB/);
        a.log = "";
        await settle();
        a.entities = "y".repeat(1024 * 1024);
        await settle();
        expect(t.logs.filter((l) => /over 1 MB/.test(l))).toHaveLength(2);
    });

    it("follows the configured cap: grows up to it and refuses past it, once", async () => {
        const t = setup();
        t.owner.setMaxBytes(3 * MB);
        const a = t.hub("a").hub.store("s1", "big", { blob: "" });
        await settle();
        a.blob = "x".repeat(2 * MB);
        await settle();
        expect(a.blob.length).toBe(2 * MB);
        for (let i = 0; i < 3; i++) {
            a.blob = "x".repeat(3 * MB + i);
            await settle();
        }
        expect(a.blob.length).toBe(2 * MB);
        expect(t.logs.filter((l) => /over/.test(l))).toEqual([`store "big": over 3 MB (blob 3072 KB). The change was reverted.`]);
    });

    it("a store over a lowered cap keeps its data and can shrink, not grow", async () => {
        const t = setup();
        t.owner.setMaxBytes(3 * MB);
        const a = t.hub("a").hub.store("s1", "big", { blob: "x".repeat(2 * MB), n: 0 });
        await settle();
        t.owner.setMaxBytes(MB);
        a.n = 100;
        await settle();
        expect(a.n).toBe(0);
        expect(t.logs.join()).toMatch(/over 1 MB \(blob 2048 KB\)/);
        a.blob = "x".repeat(1.5 * MB);
        await settle();
        expect(a.blob.length).toBe(1.5 * MB);
    });

    it("small changes to a big store don't copy the whole store, in the writing context or another", async () => {
        const t = setup();
        const A = t.hub("a");
        const B = t.hub("b");
        const a = A.hub.store("s1", "big", { seen: {} as Record<string, any>, keep: () => "local" });
        const b = B.hub.store("s1", "big", { seen: {} as Record<string, any>, keep: () => "local" });
        await settle();
        a.seen = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`id${i}`, { title: `item ${i}` }]));
        await settle();
        const view = vi.spyOn(ReplicaHub.prototype as any, "view");
        for (let i = 0; i < 10; i++) {
            a.seen[`new${i}`] = { title: "new" };
            await settle();
        }
        delete a.seen.id0;
        await settle();
        expect(view).not.toHaveBeenCalled();
        view.mockRestore();
        expect(b.seen.new9).toEqual({ title: "new" });
        expect(b.seen.id0).toBeUndefined();
        expect(Object.keys(b.seen)).toHaveLength(5009);
        expect(b.keep()).toBe("local");
    });

    it("sends one store.set per microtask and doesn't echo patches", async () => {
        const t = setup();
        const A = t.hub("a");
        const sets: any[] = [];
        t.owner.attach(new Endpoint(() => {}), { all: true });
        const orig = A.ep.push.bind(A.ep);
        A.ep.push = ((op: any, a: any, s: any) => {
            if (op === "store.set") sets.push(a);
            return orig(op, a, s);
        }) as any;
        const a = A.hub.store("s1", "n", { a: 0, b: 0 });
        await settle();
        a.a = 1;
        a.b = 2;
        await settle();
        expect(sets).toHaveLength(1);
        expect(sets[0].ops).toEqual([
            ["set", ["a"], 1],
            ["set", ["b"], 2],
        ]);
        expect(a).toEqual({ a: 1, b: 2 });
        // the owner's patch for that change didn't come back as another set
        await settle();
        expect(sets).toHaveLength(1);
    });

    it("merges initial into persisted data and keeps existing values", async () => {
        const t = setup();
        await t.deps.storageSet("s1", "$store:cfg", { theme: "dark" });
        const A = t.hub("a");
        A.hub.prime(await t.owner.init(["s1"]));
        const a = A.hub.store("s1", "cfg", { theme: "light", size: 3 });
        expect(a).toEqual({ theme: "dark", size: 3 });
        await settle();
        expect(t.owner.get("s1", "cfg")!.data).toEqual({ theme: "dark", size: 3 });
    });

    it("returns the same proxy when the script recompiles, with new fields added", async () => {
        const t = setup();
        const A = t.hub("a");
        const a1 = A.hub.store("s1", "x", { n: 1 });
        await settle();
        a1.n = 7;
        await settle();
        const a2 = A.hub.store("s1", "x", { n: 1, added: "yes" });
        expect(a2).toBe(a1);
        expect(a2).toEqual({ n: 7, added: "yes" });
        await settle();
        expect(t.owner.get("s1", "x")!.data).toEqual({ n: 7, added: "yes" });
    });

    it("persists all, some or none of the fields", async () => {
        const t = setup();
        const A = t.hub("a");
        const all = A.hub.store("s1", "all", { a: 1, b: 2 });
        const some = A.hub.store("s1", "some", { a: 1, b: 2 }, ["b"]);
        const none = A.hub.store("s1", "none", { a: 1 }, false);
        await settle();
        all.a = 10;
        some.a = 10;
        some.b = 20;
        none.a = 10;
        await settle();
        await t.owner.flush();
        const saved = await t.deps.storageAll("s1");
        expect(saved["$store:all"]).toEqual({ a: 10, b: 2 });
        expect(saved["$store:some"]).toEqual({ b: 20 });
        expect("$store:none" in saved).toBe(false);
    });

    it("rehydrates from the session copy at the same rev (service-worker restart)", async () => {
        const t = setup();
        const A = t.hub("a");
        const a = A.hub.store("s1", "x", { n: 0 });
        await settle();
        a.n = 3;
        await settle();
        await t.owner.flush();
        const rev = t.owner.get("s1", "x")!.rev;
        // the service worker restarts: a fresh owner over the same storage
        const owner2 = new StoreOwner(t.deps);
        const snap = await owner2.init(["s1"]);
        expect(snap.s1.x).toEqual({ rev, data: { n: 3 } });
        // the sandbox survived: it reconnects and keeps its proxy
        const [o, r] = endpointPair();
        owner2.attach(o, { all: true });
        A.hub.attach(r);
        await settle();
        a.n = 4;
        await settle();
        expect(owner2.get("s1", "x")!.data).toEqual({ n: 4 });
    });

    it("a restart right after a save starts from it, not from an older session copy", async () => {
        // the session copy's own turn doesn't come before the restart
        const t = setup({ sessionDelayMs: 60_000 });
        const a = t.hub("a").hub.store("s1", "x", { n: 0 });
        await settle();
        a.n = 1;
        await settle();
        await t.owner.flush();
        // saved (the Editor's Save on the store file); the worker stops right after
        await t.owner.replace("s1", "x", { n: 2 });
        const owner2 = new StoreOwner(t.deps);
        expect((await owner2.init(["s1"])).s1.x.data).toEqual({ n: 2 });
        // the same goes for a change saved by its own timer
        a.n = 3;
        await settle();
        await new Promise((r) => setTimeout(r, 20));
        const owner3 = new StoreOwner(t.deps);
        expect((await owner3.init(["s1"])).s1.x.data).toEqual({ n: 3 });
        await t.owner.deleteStore("s1", "x");
        const owner4 = new StoreOwner(t.deps);
        expect((await owner4.init(["s1"])).s1.x.data).toEqual({ n: 0 });
    });

    it("a session copy that can't be written is dropped: a restart reads the saved values", async () => {
        const t = setup({ sessionDelayMs: 60_000 });
        const a = t.hub("a").hub.store("s1", "x", { n: 0 });
        await settle();
        a.n = 1;
        await settle();
        await t.owner.flush();
        const sessionSet = t.deps.sessionSet!;
        t.deps.sessionSet = async () => {
            throw new Error("session storage full");
        };
        await t.owner.replace("s1", "x", { n: 2 });
        t.deps.sessionSet = sessionSet;
        expect(t.storage.get("s1")!["$store:x"]).toEqual({ n: 2 });
        const owner2 = new StoreOwner(t.deps);
        expect((await owner2.init(["s1"])).s1.x.data).toEqual({ n: 2 });
    });

    it("after a restart from the session copy, saved values behind it catch up", async () => {
        const t = setup();
        const a = t.hub("a").hub.store("s1", "x", { n: 0, list: [] as number[] });
        await settle();
        a.n = 1;
        a.list.push(1);
        await settle();
        await t.owner.flush();
        // the worker stopped between writing the session copy and the saved values
        t.storage.get("s1")!["$store:x"] = { n: 0, list: [] };
        const owner2 = new StoreOwner(t.deps);
        expect((await owner2.init(["s1"])).s1.x.data).toEqual({ n: 1, list: [1] });
        await new Promise((r) => setTimeout(r, 20));
        expect(t.storage.get("s1")!["$store:x"]).toEqual({ n: 1, list: [1] });
    });

    it("re-sends changes the owner lost when it restarted", async () => {
        const t = setup({ sessionGet: undefined, sessionSet: undefined });
        const A = t.hub("a");
        const a = A.hub.store("s1", "x", { n: 0 });
        await settle();
        // the link drops: the change can't reach the owner
        A.ep.close();
        a.n = 9;
        await settle();
        const owner2 = new StoreOwner(t.deps);
        const [o, r] = endpointPair();
        owner2.attach(o, { all: true });
        A.hub.attach(r);
        await settle();
        expect(owner2.get("s1", "x")!.data).toEqual({ n: 9 });
        expect(a.n).toBe(9);
    });

    it("re-syncs after a missed patch", async () => {
        const t = setup();
        const A = t.hub("a");
        const B = t.hub("b");
        const a = A.hub.store("s1", "x", { n: 0 });
        const b = B.hub.store("s1", "x", { n: 0 });
        await settle();
        // drop B's next incoming patch
        const recv = B.ep.receive.bind(B.ep);
        let dropped = 0;
        B.ep.receive = ((m: any) => {
            if (!dropped && m?.op === "store.patch") return void dropped++;
            recv(m);
        }) as any;
        a.n = 1;
        await settle();
        expect(b.n).toBe(0);
        a.n = 2;
        await settle();
        expect(dropped).toBe(1);
        expect(b.n).toBe(2);
    });

    it("reverts a rejected change and logs it", async () => {
        const t = setup();
        const A = t.hub("a");
        const a = A.hub.store("s1", "x", { n: 0 });
        await settle();
        // the owner refuses everything for this test
        (t.owner as any).set = function (from: Endpoint, s: string, name: string, op: string) {
            from.push("store.reject", { name, op, reason: "quota" }, s);
        };
        a.n = 1;
        expect(a.n).toBe(1);
        await settle();
        expect(a.n).toBe(0);
        expect(t.logs.join()).toMatch(/rejected \(quota\)/);
    });

    it("rejects forbidden paths at the owner", async () => {
        const t = setup();
        const sent: any[] = [];
        const ep = new Endpoint((m) => sent.push(m));
        t.owner.attach(ep, { all: false });
        ep.receive({ v: 1, t: "push", op: "store.set", s: "s1", a: { name: "x", op: "o1", ops: [["set", ["__proto__", "p"], 1]] } });
        await settle();
        expect(sent.find((m) => m.op === "store.reject")?.a.reason).toMatch(/forbidden key/);
    });

    it("patches a subscribed non-broadcast peer only for stores it subscribed to", async () => {
        const t = setup();
        const A = t.hub("a");
        const L2 = t.hub("l2", false);
        const a = A.hub.store("s1", "x", { n: 0 });
        A.hub.store("s1", "y", { n: 0 });
        await settle();
        const got: string[] = [];
        L2.ep.on("store.patch", (p) => got.push(p.name));
        await L2.ep.call("store.sub", { name: "x" }, "s1");
        a.n = 1;
        await settle();
        expect(got).toEqual(["x"]);
    });

    it("tells onChange about owner changes", async () => {
        const t = setup();
        const fn = vi.fn();
        t.owner.onChange(fn);
        const a = t.hub("a").hub.store("s1", "x", { n: 0 });
        await settle();
        a.n = 1;
        await settle();
        expect(fn).toHaveBeenCalledWith("s1", "x", undefined);
    });
});

describe("tweak.globalStore across compiled instances", () => {
    it("two compiles of a script (MV2 strategy tiers) share one store object", async () => {
        const t = setup();
        const A = t.hub("bg");
        const code = `import { tweak } from "tangitweak"; export const s = tweak.globalStore("ui", { hits: 0 }); export const hit = () => s.hits++;`;
        const compile = () => compileScript(code, { store: (name, initial, persist) => A.hub.store("s1", name, initial, persist) });
        const one = compile();
        const two = compile();
        expect(one.error).toBeNull();
        expect(one.exports.s).toBe(two.exports.s);
        one.exports.hit();
        two.exports.hit();
        expect(two.exports.s.hits).toBe(2);
        await settle();
        expect(t.owner.get("s1", "ui")!.data).toEqual({ hits: 2 });
    });
});

describe("a tweak whose saved stores can't be read", () => {
    it("refuses every change until they can, never saves `initial` over them, and its tabs catch up", async () => {
        let broken = true;
        const ownerLogs: string[] = [];
        const t = setup({ log: (_s, msg) => void ownerLogs.push(msg) });
        t.storage.set("s1", { "$store:prefs": { theme: "dark", n: 42 } });
        const storageAll = t.deps.storageAll;
        t.deps.storageAll = async (s) => {
            if (broken) throw new Error("IndexedDB: simulated failure");
            return storageAll(s);
        };
        const A = t.hub("a");
        const prefs = A.hub.store("s1", "prefs", { theme: "light" } as { theme: string; n?: number });
        await expect(t.owner.init(["s1"])).rejects.toMatchObject({ name: "StoreUnavailableError" });
        prefs.theme = "blue";
        await settle();
        // nothing was written over what's stored
        expect(t.storage.get("s1")).toEqual({ "$store:prefs": { theme: "dark", n: 42 } });
        expect(ownerLogs.filter((l) => /couldn't read the saved state/.test(l))).toHaveLength(1);
        for (let i = 0; i < 100 && !t.logs.length; i++) await new Promise((r) => setTimeout(r, 20));
        expect(t.logs.filter((l) => /not synced yet/.test(l))).toHaveLength(1);
        broken = false;
        // the tab's re-sync reads them now: the stored data, with its own change on top
        const seen = await (async () => {
            for (let i = 0; i < 100 && prefs.n !== 42; i++) await new Promise((r) => setTimeout(r, 50));
            return { ...prefs };
        })();
        expect(seen).toEqual({ theme: "blue", n: 42 });
        await new Promise((r) => setTimeout(r, 20));
        expect(t.owner.get("s1", "prefs")!.data).toEqual({ theme: "blue", n: 42 });
    });

    it("a session copy that can't be read falls back to the saved values", async () => {
        const t = setup({ sessionGet: async () => Promise.reject(new Error("snapshots: simulated failure")) });
        t.storage.set("s1", { "$store:prefs": { theme: "dark" } });
        expect((await t.owner.init(["s1"])).s1.prefs).toEqual({ rev: 0, data: { theme: "dark" } });
    });
});

describe("tweak.globalStore { sync: false }: kept per browser profile", () => {
    const scripts = [{ id: "s1", name: "b/index" }];

    async function declared(over: Partial<StoreOwnerDeps> = {}) {
        const t = setup(over);
        const A = t.hub("bg");
        const tabs = A.hub.store("s1", "tabs", { ids: [] as number[] }, true, false);
        const prefs = A.hub.store("s1", "prefs", { theme: "dark" });
        tabs.ids.push(4);
        prefs.theme = "light";
        await settle();
        await t.owner.flush();
        return { t, A };
    }

    it("is saved in this profile but left out of the export (the synced folder)", async () => {
        const { t } = await declared();
        expect(await t.owner.exportPersisted(scripts)).toEqual({ "b/index": { prefs: { theme: "light" } } });
        expect(await t.owner.isLocal("s1", "tabs")).toBe(true);
        expect(await t.owner.isLocal("s1", "prefs")).toBe(false);
        expect(t.storage.get("s1")).toMatchObject({ "$store:tabs": { ids: [4] }, "$store:": ["tabs"] });
    });

    it("declared again without it, syncs again", async () => {
        const { t, A } = await declared();
        A.hub.store("s1", "tabs", { ids: [] as number[] }); // the tweak was edited and recompiled
        await settle();
        await t.owner.flush();
        expect(await t.owner.isLocal("s1", "tabs")).toBe(false);
        expect(await t.owner.exportPersisted(scripts)).toEqual({ "b/index": { prefs: { theme: "light" }, tabs: { ids: [4] } } });
        expect("$store:" in t.storage.get("s1")!).toBe(false);
    });

    it("stays per profile after a browser restart, before the tweak declares it", async () => {
        const { t } = await declared({ sessionGet: undefined, sessionSet: undefined });
        const owner2 = new StoreOwner(t.deps);
        expect(await owner2.isLocal("s1", "tabs")).toBe(true);
        expect(await owner2.exportPersisted(scripts)).toEqual({ "b/index": { prefs: { theme: "light" } } });
    });

    it("stays per profile after a service-worker restart (from the session copy)", async () => {
        const { t } = await declared();
        const owner2 = new StoreOwner({ ...t.deps, storageAll: async () => ({}) }); // proves the session copy is used
        expect(await owner2.isLocal("s1", "tabs")).toBe(true);
        expect(await owner2.exportPersisted(scripts)).toEqual({ "b/index": { prefs: { theme: "light" } } });
    });

    it("takes only true or false", () => {
        expect(String(compileScript(`import { tweak } from "tangitweak"; tweak.globalStore("x", {}, { sync: 1 });`).error)).toMatch(/sync must be true or false/);
        expect(compileScript(`import { tweak } from "tangitweak"; tweak.globalStore("x", {}, { sync: false, persist: ["a"] });`).error).toBeNull();
    });
});

describe("tweak.globalStore convergence", () => {
    it("converges with concurrent nested edits on both sides", async () => {
        const t = setup();
        const A = t.hub("a");
        const B = t.hub("b");
        const init = () => ({ u: { name: "x", tags: [] as string[] }, c: 0 });
        const a = A.hub.store("s1", "x", init());
        const b = B.hub.store("s1", "x", init());
        await settle();
        a.u.name = "from-a";
        b.u.tags.push("from-b");
        a.c++;
        b.c++;
        await settle();
        expect(a).toEqual(b);
        expect(t.owner.get("s1", "x")!.data).toEqual(JSON.parse(JSON.stringify(a)));
        expect(a.u).toEqual({ name: "from-a", tags: ["from-b"] });
    });

    it("converges when one side replaces a parent another side writes into", async () => {
        const t = setup();
        const A = t.hub("a");
        const B = t.hub("b");
        const a = A.hub.store("s1", "x", { o: { k: 1 } as any });
        const b = B.hub.store("s1", "x", { o: { k: 1 } as any });
        await settle();
        a.o = { fresh: true };
        b.o.k = 2;
        await settle();
        expect(a).toEqual(b);
        expect(JSON.parse(JSON.stringify(a))).toEqual(t.owner.get("s1", "x")!.data);
        b.o = null;
        a.o.k = 3;
        await settle();
        expect(a).toEqual(b);
        expect(JSON.parse(JSON.stringify(b))).toEqual(t.owner.get("s1", "x")!.data);
    });

    it("converges under many random interleaved edits", async () => {
        const t = setup();
        const hubs = ["a", "b", "c"].map((c) => t.hub(c).hub.store("s1", "r", { list: [] as number[], m: {} as Record<string, number> }));
        await settle();
        let seed = 7;
        const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
        for (let round = 0; round < 30; round++) {
            for (const s of hubs) {
                const r = rnd();
                if (r < 0.3) s.list.push(Math.floor(rnd() * 100));
                else if (r < 0.45) s.list.shift();
                else if (r < 0.6 && s.list.length) s.list.splice(Math.floor(rnd() * s.list.length), 1);
                else if (r < 0.85) s.m["k" + Math.floor(rnd() * 5)] = round;
                else delete s.m["k" + Math.floor(rnd() * 5)];
            }
            if (round % 3 === 0) await settle();
        }
        await settle();
        const want = t.owner.get("s1", "r")!.data;
        for (const s of hubs) expect(JSON.parse(JSON.stringify(s))).toEqual(want);
    });

    it("converges under random edits of every kind: holes, aliases, replaced parents, length changes", async () => {
        const t = setup();
        const init = () => ({ list: [] as any[], m: {} as Record<string, any>, o: { a: { n: 0 }, b: { n: 0 } } as any });
        const stores = ["a", "b", "c"].map((c) => t.hub(c).hub.store("s1", "fuzz", init()));
        await settle();
        let seed = 11;
        const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
        const pick = <T,>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)];
        const edits: ((s: any) => void)[] = [
            (s) => s.list.push({ n: Math.floor(rnd() * 9) }),
            (s) => (s.list[s.list.length + Math.floor(rnd() * 4)] = Math.floor(rnd() * 9)),
            (s) => s.list.length && (s.list.length = Math.floor(rnd() * s.list.length)),
            (s) => s.list.length && (s.list[Math.floor(rnd() * s.list.length)] = undefined),
            (s) => s.list.splice(0, 1),
            (s) => (s.m["k" + Math.floor(rnd() * 4)] = s.o.a),
            (s) => (s.o.a = s.o.b),
            (s) => s.o.b && typeof s.o.b === "object" && (s.o.b.n = Math.floor(rnd() * 9)),
            (s) => s.o.a && typeof s.o.a === "object" && (s.o.a.n = Math.floor(rnd() * 9)),
            (s) => (s.o = { a: { n: 1 }, b: { n: 2 } }),
            (s) => delete s.m["k" + Math.floor(rnd() * 4)],
            (s) => (s.m.list = [...s.list]),
        ];
        for (let round = 0; round < 60; round++) {
            for (const s of stores) pick(edits)(s);
            if (rnd() < 0.4) await settle();
        }
        await settle();
        const want = t.owner.get("s1", "fuzz")!.data;
        for (const s of stores) expect(JSON.parse(JSON.stringify(s))).toEqual(want);
    });

    it("a write far past an array's end reaches every copy, its holes as null", async () => {
        const t = setup();
        const A = t.hub("a");
        const B = t.hub("b");
        const a = A.hub.store("s1", "x", { list: [] as (number | null)[] });
        const b = B.hub.store("s1", "x", { list: [] as (number | null)[] });
        await settle();
        a.list[1500] = 42;
        await settle();
        const want = [...Array(1500).fill(null), 42];
        expect(a.list).toEqual(want);
        expect(b.list).toEqual(want);
        expect(t.owner.get("s1", "x")!.data).toEqual({ list: want });
        // past 100,000 holes it throws, as length growth does
        expect(() => (a.list[200_000] = 1)).toThrow(/at most 100000 empty items/);
        expect(a.list).toHaveLength(1501);
    });

    it("an object put in two places is two objects, as in every other copy", async () => {
        const t = setup();
        const A = t.hub("a");
        const B = t.hub("b");
        const init = () => ({ left: { n: 0 }, right: { n: 0 }, items: [{ done: false }] as any[], sorted: [] as any[] });
        const a = A.hub.store("s1", "x", init());
        const b = B.hub.store("s1", "x", init());
        await settle();
        a.left = a.right;
        a.sorted = [...a.items];
        await settle();
        a.right.n = 5;
        a.items[0].done = true;
        await settle();
        const want = { left: { n: 0 }, right: { n: 5 }, items: [{ done: true }], sorted: [{ done: false }] };
        expect(JSON.parse(JSON.stringify(a))).toEqual(want);
        expect(JSON.parse(JSON.stringify(b))).toEqual(want);
        expect(t.owner.get("s1", "x")!.data).toEqual(want);
    });

    it("an object changed after it's stored doesn't change the store (only a write through the store does)", async () => {
        const t = setup();
        const A = t.hub("a");
        const B = t.hub("b");
        const a = A.hub.store("s1", "x", { o: null as any, list: [] as any[] });
        const b = B.hub.store("s1", "x", { o: null as any, list: [] as any[] });
        await settle();
        const o = { n: 1, inner: { z: [1] } };
        a.o = o;
        a.list.push(o);
        o.n = 2;
        o.inner.z.push(2);
        await settle();
        const want = { o: { n: 1, inner: { z: [1] } }, list: [{ n: 1, inner: { z: [1] } }] };
        expect(JSON.parse(JSON.stringify(a))).toEqual(want);
        expect(JSON.parse(JSON.stringify(b))).toEqual(want);
        // a value with an `undefined` inside, and objects below it: the copy sent and the one kept are both plain
        a.o = { drop: undefined, deep: { z: [1, 2] } };
        await settle();
        expect(b.o).toEqual({ deep: { z: [1, 2] } });
        expect((t.owner.get("s1", "x")!.data as any).o).toEqual({ deep: { z: [1, 2] } });
    });

    it("a named property on an array throws (JSON has none), the array as before", async () => {
        const t = setup();
        const a = t.hub("a").hub.store("s1", "x", { list: [1] as any });
        await settle();
        expect(() => (a.list.total = 3)).toThrow(/named property/);
        expect("total" in a.list).toBe(false);
        expect(a.list).toEqual([1]);
    });

    it("an array write the owner can't apply as sent isn't kept by the writer", async () => {
        const t = setup();
        const a = t.hub("a").hub.store("s1", "x", { list: [1, 2, 3] });
        await settle();
        // the owner's copy moved on without this context hearing yet (as a patch it hasn't received)
        (t.owner as any).scripts.get("s1").stores.get("x").data.list = [];
        a.list[2] = 9;
        await settle();
        // the owner dropped the write (index 2 is past its list's end): the writer shows what the owner confirmed
        expect(a.list).toEqual([1, 2, 3]);
    });

    it("near the size limit, a write that leaves holes counts them", async () => {
        const t = setup();
        const a = t.hub("a").hub.store("s1", "big", { pad: "", list: [] as number[] });
        await settle();
        // `{"pad":"…","list":[]}`: 100 bytes under 1 MB
        a.pad = "x".repeat(MB - 20 - 100);
        await settle();
        // 75 holes (null, each 5 bytes) and the item: 376 bytes
        a.list[75] = 1;
        await settle();
        expect(a.list).toEqual([]);
        expect((t.owner.get("s1", "big")!.data as any).list).toEqual([]);
        expect(t.logs.some((l) => /1 MB|limit/i.test(l))).toBe(true);
    });

    it("applyOps: an array takes an item up to one past its end, and no deletes", () => {
        const d: any = { list: [1] };
        expect(applyOps(d, [["set", ["list", "3"], 1]])).toHaveLength(0);
        expect(applyOps(d, [["set", ["list", "01"], 1]])).toHaveLength(0);
        expect(applyOps(d, [["del", ["list", "0"]]])).toHaveLength(0);
        expect(applyOps(d, [["set", ["list", "1"], 2], ["set", ["list", "2"], 3]])).toHaveLength(2);
        expect(d.list).toEqual([1, 2, 3]);
    });

    it("notifies valtio subscribers only for changed paths", async () => {
        const t = setup();
        const A = t.hub("a");
        const B = t.hub("b");
        const a = A.hub.store("s1", "x", { left: { n: 0 }, right: { n: 0 } });
        const b = B.hub.store("s1", "x", { left: { n: 0 }, right: { n: 0 } });
        await settle();
        const left = vi.fn();
        const right = vi.fn();
        subscribe(b.left, left);
        subscribe(b.right, right);
        a.left.n = 1;
        await settle();
        expect(left).toHaveBeenCalled();
        expect(right).not.toHaveBeenCalled();
    });
});

describe("tweak.pageStore", () => {
    it("keeps one copy per page and syncs a page's copy to an overlay of that page", async () => {
        const t = setup();
        const A = t.hub("bg");
        const O = t.hub("overlay", false);
        const a = A.hub.pageStore("s1", "ps", { n: 0 });
        withPage("p1", () => (a.n = 1));
        withPage("p2", () => (a.n = 2));
        await settle();
        expect(t.owner.get("s1", "ps", "p1")!.data).toEqual({ n: 1 });
        expect(t.owner.get("s1", "ps", "p2")!.data).toEqual({ n: 2 });
        expect(t.owner.pagesOf("s1")).toEqual(new Set(["p1", "p2"]));
        const o = O.hub.pageStore("s1", "ps", { n: 0 }, "p1");
        await settle();
        expect(o.n).toBe(1);
        o.n = 10;
        await settle();
        expect(withPage("p1", () => a.n)).toBe(10);
        expect(withPage("p2", () => a.n)).toBe(2);
        // page copies are never saved to the script's storage
        await t.owner.flush();
        expect(JSON.stringify([...t.storage.values()])).not.toContain("ps");
    });

    it("throws outside a handler and after its first await; a page-less call gets a throwaway copy", async () => {
        const t = setup();
        const A = t.hub("bg");
        const a = A.hub.pageStore("s1", "ps", { n: 0 });
        expect(() => a.n).toThrow(/no page here/);
        expect((a as any).then).toBeUndefined();
        let after: unknown;
        await withPage("p1", async () => {
            a.n = 1;
            await null;
            try {
                a.n;
            } catch (e) {
                after = e;
            }
        });
        expect(String(after)).toMatch(/until the handler's first await/);
        withPage(null, () => (a.n = 5));
        expect(withPage(null, () => a.n)).toBe(0);
    });

    it("a page ending drops its copies; the next use starts from initial", async () => {
        const alive = new Set(["p1"]);
        const t = setup({ pageAlive: (p) => alive.has(p) });
        const A = t.hub("bg");
        const O = t.hub("overlay", false);
        const a = A.hub.pageStore("s1", "ps", { n: 0 });
        const o = O.hub.pageStore("s1", "ps", { n: 0 }, "p1");
        withPage("p1", () => (a.n = 3));
        await settle();
        expect(o.n).toBe(3);
        alive.delete("p1");
        t.owner.dropPage("p1");
        await settle();
        expect(t.owner.get("s1", "ps", "p1")).toBeUndefined();
        expect(withPage("p1", () => a.n)).toBe(0);
        // a dead page's set is ignored
        withPage("p1", () => (a.n = 4));
        await settle();
        expect(t.owner.get("s1", "ps", "p1")).toBeUndefined();
    });

    it("a global store's ID is used once per tweak; unnamed stores never clash with one", () => {
        const d = compileScript(`import { tweak } from "tangitweak"; tweak.globalStore("x", { n: 1 }); tweak.globalStore("x", { n: 1 });`);
        expect(String(d.error)).toMatch(/a store ID is used once per tweak/);
        expect(compileScript(`import { tweak } from "tangitweak"; tweak.globalStore("x", { n: 1 }); tweak.pageStore({ n: 1 }); tweak.pageStore({ n: 1 });`).error).toBeNull();
    });

    it("inspects, replaces, resets, deletes, and exports persisted globalStore state with live replica sync", async () => {
        const t = setup();
        const A = t.hub("bg");
        const O = t.hub("overlay", false);
        const g = A.hub.store("s1", "prefs", { theme: "dark", count: 1, transient: "skip" }, ["theme", "count"]);
        const ps = O.hub.pageStore("s1", "tabState", { open: false }, "p1");
        g.count = 7;
        ps.open = true;
        await settle();

        const inspected = await t.owner.inspect(["s1"]);
        expect(inspected.s1).toEqual([
            { name: "prefs", scope: "global", rev: expect.any(Number), persist: ["theme", "count"], data: { theme: "dark", count: 7, transient: "skip" }, hasTemplate: true },
            { name: "tabState", scope: "page", page: "p1", rev: expect.any(Number), persist: undefined, data: { open: true }, hasTemplate: true },
        ]);

        // Export includes only persisted fields of globalStore (not transient or pageStore)
        const exported = await t.owner.exportPersisted([{ id: "s1", name: "bonsai/index.tsx" }]);
        expect(exported).toEqual({
            "bonsai/index.tsx": {
                prefs: { theme: "dark", count: 7 },
            },
        });

        // Replacing from UI broadcasts live to replica `g` and persists
        await t.owner.replace("s1", "prefs", { theme: "light", count: 42 });
        await settle();
        expect(g.theme).toBe("light");
        expect(g.count).toBe(42);
        expect((g as any).transient).toBeUndefined();
        expect(t.storage.get("s1")?.["$store:prefs"]).toEqual({ theme: "light", count: 42 });

        // Resetting restores declared initial defaults live
        await t.owner.reset("s1", "prefs");
        await settle();
        expect(g).toEqual({ theme: "dark", count: 1, transient: "skip" });

        // Deleting clears persisted storage and resets live replica to initial
        g.count = 99;
        await settle();
        await new Promise((r) => setTimeout(r, 10));
        expect(t.storage.get("s1")?.["$store:prefs"]).toEqual({ theme: "dark", count: 99 });
        await t.owner.deleteStore("s1", "prefs");
        await settle();
        expect(t.storage.get("s1")?.["$store:prefs"]).toBeUndefined();
        expect(g.count).toBe(1);
    });
});

describe("tweak.tabStore", () => {
    it("survives page reloads in the same tab, isolates tabs, primes overlays after reload, and drops on tab close", async () => {
        const alivePages = new Set(["42.1.a", "42.2.b", "99.1.a"]);
        const aliveTabs = new Set(["tab:42", "tab:99"]);
        const t = setup({ pageAlive: (k) => alivePages.has(k) || aliveTabs.has(k) });
        const bg = t.hub("bg");
        const ovl1 = t.hub("ovl1", false);
        const ts = bg.hub.tabStore("s1", "env", { staging: false });
        const ps = bg.hub.pageStore("s1", "doc", { hits: 0 });

        // Overlay on Tab 42 document 1 turns staging on
        const o1 = ovl1.hub.tabStore("s1", "env", { staging: false }, tabScopeOfPage("42.1.a"));
        withPage("42.1.a", () => (ps.hits = 3));
        await settle();
        o1.staging = true;
        await settle();

        expect(withPage("42.1.a", () => ts.staging)).toBe(true);
        expect(withPage("99.1.a", () => ts.staging)).toBe(false);
        expect(await t.owner.tabsOf(["s1"])).toEqual([42]);

        // Tab 42 refreshes → "42.1.a" ends, "42.2.b" starts: pageStore resets, tabStore stays!
        alivePages.delete("42.1.a");
        t.owner.dropPage("42.1.a");
        await settle();
        expect(withPage("42.2.b", () => ps.hits)).toBe(0);
        expect(withPage("42.2.b", () => ts.staging)).toBe(true);
        // Even a navigation request with page = null but tab = tab:42 sees it
        expect(withPage(null, () => ts.staging, tabScope(42))).toBe(true);

        // Reloaded overlay on "42.2.b" gets primed with tab:42 state immediately
        const ovl2 = t.hub("ovl2", false);
        ovl2.hub.prime(await t.owner.init(["s1"], { page: "42.2.b" }));
        const o2 = ovl2.hub.tabStore("s1", "env", { staging: false }, tabScopeOfPage("42.2.b"));
        expect(o2.staging).toBe(true);

        // Closing Tab 42 drops tab:42
        alivePages.delete("42.2.b");
        aliveTabs.delete("tab:42");
        t.owner.dropPage("42.2.b");
        t.owner.dropPage("tab:42");
        await settle();
        expect(await t.owner.tabsOf(["s1"])).toEqual([]);
        expect(withPage("42.3.c", () => ts.staging)).toBe(false);
    });

    it("throws at top level (Scenario 2); each unnamed store is its own", () => {
        const topErr = compileScript(`import { tweak } from "tangitweak"; const tab = tweak.tabStore({ staging: false }); if (tab.staging) { tweak.onRequest({ url: "*://a/*", strategy: "rules" }, () => ({ block: true })); }`);
        expect(String(topErr.error)).toMatch(/tweak\.tabStore\(\): no tab here/);
        expect(compileScript(`import { tweak } from "tangitweak"; tweak.tabStore({ a: 1 }); tweak.pageStore({ a: 1 });`).error).toBeNull();
    });
});

describe("per-store session snapshots & fast-path size guard", () => {
    it("writes only dirty per-store session keys, removes dropped keys, and hydrates both v2 and legacy v1 snapshots", async () => {
        const session = new Map<string, any>();
        const writes: Record<string, any>[] = [];
        const removes: string[][] = [];
        const alive = new Set(["1.1.a", "2.1.b"]);
        const mkDeps = (): StoreOwnerDeps => ({
            storageAll: async () => ({}),
            storageSet: async () => {},
            storageDelete: async () => {},
            sessionGet: async (k) => structuredClone(session.get(k)),
            sessionSet: async (k, v) => void session.set(k, structuredClone(v)),
            sessionGetMany: async (keys) => {
                const out: Record<string, any> = {};
                for (const k of keys) if (session.has(k)) out[k] = structuredClone(session.get(k));
                return out;
            },
            sessionSetMany: async (items) => {
                writes.push(structuredClone(items));
                for (const [k, v] of Object.entries(items)) session.set(k, structuredClone(v));
            },
            sessionRemove: async (keys) => {
                removes.push([...keys]);
                for (const k of keys) session.delete(k);
            },
            pageAlive: (k) => alive.has(k),
            persistDelayMs: 1,
            sessionDelayMs: 1,
        });

        const owner1 = new StoreOwner(mkDeps());
        const [a1, b1] = endpointPair();
        owner1.attach(a1, { all: true });
        const h1 = new ReplicaHub({ ctx: "bg" });
        h1.attach(b1);
        const ps = h1.pageStore("s1", "net", { count: 0 });
        withPage("1.1.a", () => (ps.count = 1));
        withPage("2.1.b", () => (ps.count = 10));
        await settle();
        await new Promise((r) => setTimeout(r, 10));

        const k1 = "net\x001.1.a";
        const k2 = "net\x002.1.b";

        // Initial flush writes manifest + both per-store keys
        expect(session.get("ttStores.s1")).toEqual({ v: 2, keys: expect.arrayContaining([k1, k2]) });
        expect(session.get(`ttStores.s1.${k1}`)?.data).toEqual({ count: 1 });
        expect(session.get(`ttStores.s1.${k2}`)?.data).toEqual({ count: 10 });

        // Mutating only 1.1.a writes ONLY ttStores.s1.<k1> (not k2, not the manifest)
        writes.length = 0;
        withPage("1.1.a", () => (ps.count = 2));
        await settle();
        await new Promise((r) => setTimeout(r, 10));
        expect(writes).toHaveLength(1);
        expect(Object.keys(writes[0])).toEqual([`ttStores.s1.${k1}`]);

        // Dropping page 2.1.b removes its session key and updates the manifest
        alive.delete("2.1.b");
        owner1.dropPage("2.1.b");
        await settle();
        await new Promise((r) => setTimeout(r, 10));
        expect(removes.flat()).toContain(`ttStores.s1.${k2}`);
        expect(session.has(`ttStores.s1.${k2}`)).toBe(false);

        // Fresh StoreOwner after worker restart rehydrates v2 state
        const owner2 = new StoreOwner(mkDeps());
        const init2 = await owner2.init(["s1"], { page: "1.1.a" });
        expect(init2.s1[k1]?.data).toEqual({ count: 2 });

        // Legacy v1 single-blob snapshot still hydrates cleanly
        session.clear();
        session.set("ttStores.legacy", { [k1]: { rev: 5, data: { count: 77 } } });
        const owner3 = new StoreOwner(mkDeps());
        const init3 = await owner3.init(["legacy"], { page: "1.1.a" });
        expect(init3.legacy[k1]?.data).toEqual({ count: 77 });
    });

    it("warns once while session snapshots fail, and reports the stores each save wrote", async () => {
        let fail = true;
        const warned: string[] = [];
        const wrote: string[][] = [];
        const t = setup({
            sessionSet: async () => {
                if (fail) throw new Error("Session storage quota bytes exceeded");
            },
            log: (_s, msg, level) => void (level === "warn" && warned.push(msg)),
            onSessionWrite: (_s, w) => void wrote.push(w.stores),
        });
        const s = t.hub("bg").hub.store("s1", "state", { n: 0 });
        for (let i = 1; i <= 3; i++) {
            s.n = i;
            await settle();
            await new Promise((r) => setTimeout(r, 5));
        }
        expect(warned).toEqual(["couldn't save store state for a background restart: Session storage quota bytes exceeded"]);
        expect(wrote).toEqual([]);

        fail = false;
        s.n = 4;
        await settle();
        await new Promise((r) => setTimeout(r, 5));
        expect(wrote).toEqual([["state"]]);
    });

    it("enforces STORE_MAX_BYTES and rolls back on overflow while using the fast path under cap", async () => {
        const t = setup();
        const bg = t.hub("bg");
        const s = bg.hub.store("s1", "big", { items: [] as string[] });
        // Several small mutations under cap succeed
        for (let i = 0; i < 5; i++) s.items.push(`row-${i}`);
        await settle();
        expect(s.items).toHaveLength(5);

        // Pushing a >1 MiB payload is rejected and leaves existing data intact
        s.items.push("x".repeat(1024 * 1024 + 128));
        await settle();
        expect(s.items).toHaveLength(5);
        expect(t.logs.some((l) => /1 MB|limit/i.test(l))).toBe(true);
    });
});

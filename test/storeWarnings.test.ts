/** Store size warnings: a tweak's store past 256 KB becomes a Problems warning and one Log line per level. */
import { describe, it, expect } from "vitest";
import { endpointPair } from "../src/shared/wire";
import { ReplicaHub } from "../src/shared/storeReplica";
import { StoreOwner } from "../src/background/engine/storeOwner";
import { watchStoreSizes } from "../src/background/engine/storeWarnings";

const settle = async (n = 20) => {
    for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

function setup(current: string[] = [], cap?: number) {
    const owner = new StoreOwner({ storageAll: async () => ({}), storageSet: async () => {}, persistDelayMs: 1 });
    if (cap) owner.setMaxBytes(cap);
    const [a, b] = endpointPair();
    owner.attach(a, { all: true });
    const hub = new ReplicaHub({ ctx: "t", log: () => {} });
    hub.attach(b);
    const sets: [string, string[]][] = [];
    const logs: string[] = [];
    let measured = 0;
    const stop = watchStoreSizes({
        largeStores: (s, min) => (measured++, owner.largeStores(s, min)),
        onChange: (fn) => owner.onChange(fn),
        current: async () => current,
        set: (s, w) => sets.push([s, w]),
        log: (_s, m) => logs.push(m),
        ...(cap ? { cap: () => owner.maxBytes } : {}),
        delayMs: 1,
    });
    return { hub, sets, logs, stop, measured: () => measured };
}

const KB = 1024;
const last = <T>(a: T[]) => a[a.length - 1];

describe("store size warnings", () => {
    it("warns past 256 KB, alerts past 768 KB, logs each level once, and clears when the store shrinks", async () => {
        const t = setup();
        const st = t.hub.store("s1", "seen", { blob: "", small: 0 });
        await settle();
        st.small = 1;
        await settle();
        expect(t.sets).toEqual([]);

        st.blob = "x".repeat(300 * KB);
        await settle();
        expect(last(t.sets)![0]).toBe("s1");
        expect(last(t.sets)![1]).toHaveLength(1);
        expect(last(t.sets)![1][0]).toMatch(/^tweak\.globalStore "seen" is 300 KB\. Every change saves and syncs the whole store/);
        expect(t.logs).toHaveLength(1);

        st.small = 2;
        await settle();
        expect(t.logs).toHaveLength(1);

        st.blob = "x".repeat(800 * KB);
        await settle();
        expect(last(t.sets)![1][0]).toMatch(/^tweak\.globalStore "seen" is 800 KB, close to its 1 MB limit/);
        expect(t.logs).toHaveLength(2);

        st.blob = "";
        await settle();
        expect(last(t.sets)).toEqual(["s1", []]);
        t.stop();
    });

    it("moves the warnings to a quarter and three quarters of a configured cap", async () => {
        const t = setup([], 4 * 1024 * KB);
        const st = t.hub.store("s1", "seen", { blob: "" });
        await settle();
        st.blob = "x".repeat(800 * KB);
        await settle();
        expect(t.sets).toEqual([]);
        st.blob = "x".repeat(1100 * KB);
        await settle();
        expect(last(t.sets)![1][0]).toMatch(/is 1100 KB\. .*\(limit 4 MB\)/);
        st.blob = "x".repeat(3100 * KB);
        await settle();
        expect(last(t.sets)![1][0]).toMatch(/is 3100 KB, close to its 4 MB limit/);
        expect(t.logs).toHaveLength(2);
        t.stop();
    });

    it("doesn't measure after small writes, but clears a warning kept from before a worker restart", async () => {
        const t = setup(["s1"]);
        const st = t.hub.store("s1", "seen", { n: 0 });
        await settle();
        st.n = 1;
        await settle();
        expect(t.sets).toEqual([["s1", []]]);

        const quiet = setup();
        const q = quiet.hub.store("s2", "seen", { n: 0 });
        await settle();
        const before = quiet.measured();
        for (let i = 1; i < 5; i++) q.n = i;
        await settle();
        expect(quiet.measured()).toBe(before);
        expect(quiet.sets).toEqual([]);
        t.stop();
        quiet.stop();
    });
});

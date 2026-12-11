import { describe, it, expect } from "vitest";

const store: Record<string, any> = {};
let reads = 0;
let hold: (() => void)[] | null = null;
(globalThis as any).chrome = {
    storage: {
        local: {
            onChanged: { addListener: () => {} },
            get: (k: any, cb: any) => {
                reads++;
                const keys = Array.isArray(k) ? k : [k];
                const out = Object.fromEntries(keys.filter((x: string) => x in store).map((x: string) => [x, structuredClone(store[x])]));
                if (hold) hold.push(() => cb(out));
                else cb(out);
            },
            set: (o: any, cb?: any) => (Object.assign(store, structuredClone(o)), cb?.()),
        },
    },
    runtime: { lastError: undefined, sendMessage: () => {} },
};

await import("../src/shared/transpile");
const ss = await import("../src/background/engine/scriptStore");

describe("listScripts cache", () => {
    it("shares one storage read, and a save is visible right away", async () => {
        await ss.saveScript({ id: "a", code: "// a", name: "a" });
        reads = 0;
        await Promise.all([ss.listScripts(), ss.listScripts()]);
        await ss.listScripts();
        expect(reads).toBe(1);

        await ss.saveScript({ id: "b", code: "// b", name: "b" });
        expect((await ss.listScripts()).map((s) => s.meta.name).sort()).toEqual(["a", "b"]);
    });

    it("doesn't serve a read that overlapped a write", async () => {
        await ss.setEnabled("a", true);
        hold = [];
        const stale = ss.listScripts(); // read is in flight
        const held = hold;
        hold = null;
        await ss.setEnabled("a", false);
        held.forEach((f) => f());
        expect((await stale).find((s) => s.id === "a")!.enabled).toBe(true);
        expect((await ss.getScript("a"))!.enabled).toBe(false);
    });
});

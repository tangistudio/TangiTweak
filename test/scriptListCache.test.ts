import { describe, it, expect, vi } from "vitest";
import { SCRIPT_ENABLED_KEY } from "../src/shared/tweakData";

const store: Record<string, any> = {};
let reads = 0;
let hold: (() => void)[] | null = null;
const listeners: ((changes: Record<string, chrome.storage.StorageChange>) => void)[] = [];
(globalThis as any).chrome = {
    storage: {
        local: {
            onChanged: { addListener: (fn: typeof listeners[number]) => listeners.push(fn) },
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

    it("applies a switch notification even while a cold list read is in flight", async () => {
        await ss.saveScript({ id: "cold", code: "// cold", enabled: true });
        hold = [];
        const stale = ss.listScripts(); // read is in flight
        const held = hold;
        hold = null;
        store[SCRIPT_ENABLED_KEY] = { cold: false };
        for (const fn of listeners) fn({ [SCRIPT_ENABLED_KEY]: { newValue: store[SCRIPT_ENABLED_KEY] } });
        held.forEach((f) => f());
        expect((await stale).find((s) => s.id === "cold")!.enabled).toBe(true);
        expect((await ss.getScript("cold"))!.enabled).toBe(false);
    });

    it("persists only switches, keeps concurrent switches, and folds them into the next source edit", async () => {
        const scripts = await ss.saveScriptsBatch([
            { id: "old", name: "kit/index", code: "// previously disabled", enabled: false },
            { id: "other", name: "other/index", code: "// other" },
        ]);
        delete store[SCRIPT_ENABLED_KEY]; // existing profile: only the bits in resScripts
        await ss.listScripts();
        const write = vi.spyOn(chrome.storage.local, "set");
        const notify = vi.fn();
        const off = ss.onScriptsChanged(notify);
        try {
            reads = 0;
            await ss.holdingChanges(() => Promise.all([ss.setEnabled("old", true), ss.setEnabled("other", false), ss.setEnabled("other", false)]));
            expect(reads).toBe(0);
            expect(write.mock.calls.map(([items]) => items)).toEqual([
                { [SCRIPT_ENABLED_KEY]: { old: true } },
                { [SCRIPT_ENABLED_KEY]: { old: true, other: false } },
            ]);
            expect(notify.mock.calls).toEqual([[{ old: true, other: false }]]);
            expect(store.resScripts.old.enabled).toBe(false);
            // A fresh cache reads both the legacy source record and the switch map.
            for (const fn of listeners) fn({ resScripts: { newValue: store.resScripts } });
            expect(await ss.getScript("old")).toEqual({ ...scripts[0], enabled: true });
            const [other] = await ss.saveScriptsBatch([{ id: "other", code: "// edited" }]);
            expect(other.enabled).toBe(false);
            expect(store.resScripts.old.enabled).toBe(true);
            expect(store[SCRIPT_ENABLED_KEY]).toEqual({});

            await ss.setEnabled("old", false);
            expect((await ss.saveScript({ id: "old", code: "// import", enabled: true })).enabled).toBe(true);
            await ss.setEnabled("old", false);
            await ss.deleteFolder("kit");
            expect(await ss.getScript("old")).toBeUndefined();
            expect((await ss.saveScript({ id: "old", code: "// new" })).enabled).toBe(true);
        } finally {
            write.mockRestore();
            off();
        }
    });

    it("doesn't publish a failed switch and can retry it", async () => {
        await ss.saveScript({ id: "retry", code: "// ok", enabled: true });
        const notify = vi.fn();
        const off = ss.onScriptsChanged(notify);
        const write = vi.spyOn(chrome.storage.local, "set").mockImplementationOnce((_items, cb?: () => void) => {
            Object.assign(chrome.runtime, { lastError: { message: "write failed" } });
            try { cb?.(); } finally { Object.assign(chrome.runtime, { lastError: undefined }); }
        });
        try {
            await expect(ss.setEnabled("retry", false)).rejects.toThrow("write failed");
            expect(notify).not.toHaveBeenCalled();
            expect((await ss.getScript("retry"))!.enabled).toBe(true);
            await ss.setEnabled("retry", false);
            expect(notify.mock.calls).toEqual([[{ retry: false }]]);
        } finally {
            write.mockRestore();
            off();
        }
    });
});

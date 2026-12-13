import { describe, it, expect, vi, afterEach } from "vitest";
import { createBusyIndicator } from "../src/background/busyIcon";
import { beginBusy, onBusyChange, whenIdle, whileBusy } from "../src/background/engine/busy";
import { clearDebugBuffer, getDebugBuffer } from "../src/shared/debugLog";

afterEach(() => vi.useRealTimers());

describe("busy state", () => {
    it("whenIdle settles once nothing has been in flight for the quiet time; work starting meanwhile restarts it", async () => {
        vi.useFakeTimers();
        let settled = false;
        const end = beginBusy("save");
        void whenIdle(100).then(() => (settled = true));
        await vi.advanceTimersByTimeAsync(500);
        expect(settled).toBe(false); // still busy
        end();
        await vi.advanceTimersByTimeAsync(60);
        const reload = beginBusy("reload"); // the save's reload starts right after it
        await vi.advanceTimersByTimeAsync(200);
        expect(settled).toBe(false);
        reload();
        await vi.advanceTimersByTimeAsync(99);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toBe(true);
        // idle already: just the quiet time
        let again = false;
        void whenIdle(50).then(() => (again = true));
        await vi.advanceTimersByTimeAsync(50);
        expect(again).toBe(true);
    });

    it("reports busy while any work is in flight, once per change", async () => {
        const seen: boolean[] = [];
        const off = onBusyChange((b) => seen.push(b));
        const a = beginBusy();
        const b = beginBusy();
        a();
        a(); // ending twice doesn't count twice
        expect(seen).toEqual([true]);
        b();
        expect(seen).toEqual([true, false]);
        await whileBusy(async () => expect(seen).toEqual([true, false, true]));
        expect(seen).toEqual([true, false, true, false]);
        await expect(whileBusy(async () => Promise.reject(new Error("x")))).rejects.toThrow("x");
        expect(seen[seen.length - 1]).toBe(false);
        off();
    });

    it("notifies a late subscriber immediately when work is already in flight", () => {
        const end = beginBusy();
        const seen: boolean[] = [];
        const off = onBusyChange((b) => seen.push(b));
        expect(seen).toEqual([true]);
        end();
        expect(seen).toEqual([true, false]);
        off();
    });

    it("logs labeled work only when it stays busy for at least 300 ms", () => {
        vi.useFakeTimers();
        clearDebugBuffer();
        const fast = beginBusy("op:fast");
        vi.advanceTimersByTime(100);
        fast();
        expect(getDebugBuffer().filter((e) => e.src === "busy")).toEqual([]);

        const slow = beginBusy("op:slow");
        vi.advanceTimersByTime(450);
        slow();
        const entries = getDebugBuffer().filter((e) => e.src === "busy");
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({ level: "debug", msg: "op:slow — 450 ms" });
    });
});

describe("busy icon", () => {
    const setup = () => {
        vi.useFakeTimers();
        const log: string[] = [];
        const set = createBusyIndicator({ show: (f) => log.push(`show${f}`), hide: () => log.push("hide") }, { showAfter: 150, minShown: 600, frameMs: 100 });
        return { log, set };
    };

    it("shows nothing for quick work", () => {
        const { log, set } = setup();
        set(true);
        vi.advanceTimersByTime(100);
        set(false);
        vi.advanceTimersByTime(2000);
        expect(log).toEqual([]);
    });

    it("animates while busy and stays up a minimum time", () => {
        const { log, set } = setup();
        set(true);
        vi.advanceTimersByTime(150);
        expect(log).toEqual(["show0"]);
        vi.advanceTimersByTime(200);
        expect(log).toEqual(["show0", "show1", "show2"]);
        set(false);
        vi.advanceTimersByTime(200);
        expect(log).not.toContain("hide");
        vi.advanceTimersByTime(300);
        expect(log[log.length - 1]).toBe("hide");
        const n = log.length;
        vi.advanceTimersByTime(1000);
        expect(log.length).toBe(n); // stopped animating
    });

    it("doesn't flicker when work resumes right after it ended (save → reload)", () => {
        const { log, set } = setup();
        set(true);
        vi.advanceTimersByTime(800);
        set(false);
        vi.advanceTimersByTime(50);
        set(true);
        vi.advanceTimersByTime(500);
        expect(log).not.toContain("hide");
        set(false);
        vi.advanceTimersByTime(100);
        expect(log[log.length - 1]).toBe("hide");
        expect(log.filter((l) => l === "show0")).toHaveLength(1);
    });
});

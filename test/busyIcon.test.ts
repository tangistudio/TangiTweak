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

describe("toolbar icon view", () => {
    /** a fake action that records what each icon (global or per tab) shows: "default", "warn", "busy", "busy+warn" */
    async function setup(session: number[] = []) {
        const icons = new Map<string, string>();
        const drawn: string[] = [];
        class Ctx {
            ops: string[] = [];
            globalAlpha = 1;
            drawImage() {}
            beginPath() {}
            arc() {
                this.ops.push("busy");
            }
            moveTo() {
                this.ops.push("warn");
            }
            lineTo() {}
            closePath() {}
            fill() {}
            stroke() {}
            fillRect() {}
            getImageData() {
                return { look: [...new Set(this.ops)].sort().join("+") };
            }
        }
        vi.stubGlobal("OffscreenCanvas", class { getContext = () => new Ctx(); });
        vi.stubGlobal("createImageBitmap", async () => ({}));
        vi.stubGlobal("fetch", async () => ({ blob: async () => new Blob() }));
        const stored: Record<string, unknown> = { ttIconTabs: session };
        vi.stubGlobal("chrome", {
            runtime: { getManifest: () => ({ action: { default_icon: { 16: "i16.png" } } }), getURL: (p: string) => p, lastError: undefined },
            storage: { session: { get: (_k: string, cb: (r: object) => void) => cb(stored), set: (o: object) => Object.assign(stored, o) } },
            action: {
                setTitle() {},
                setIcon(d: { tabId?: number; path?: unknown; imageData?: Record<number, { look: string }> }) {
                    const look = d.path ? "default" : d.imageData![16].look;
                    icons.set(d.tabId === undefined ? "global" : `tab${d.tabId}`, look);
                    drawn.push(`${d.tabId ?? "global"}:${look}`);
                },
            },
        });
        const { actionIconView } = await import("../src/background/busyIcon");
        const flush = () => new Promise((r) => setTimeout(r, 0));
        return { view: actionIconView(), icons, drawn, stored, flush };
    }
    afterEach(() => vi.unstubAllGlobals());

    it("draws the triangle globally for global notices and on a tab for its own; a tab keeps following the spinner", async () => {
        const { view, icons, drawn, stored, flush } = await setup();
        expect(view.canDraw).toBe(true);
        // a tab without a notice of its own keeps the global icon (no icon of its own)
        view.setWarn(7, false);
        expect(drawn).toEqual([]);
        view.setWarn(undefined, true);
        await flush();
        expect(icons.get("global")).toBe("warn");
        view.setWarn(5, true);
        await flush();
        expect(icons.get("tab5")).toBe("warn");
        expect(stored.ttIconTabs).toEqual([5]);
        // busy: the spinner on both, the triangles stay
        view.show(0);
        await flush();
        expect([icons.get("global"), icons.get("tab5")]).toEqual(["busy+warn", "busy+warn"]);
        view.hide();
        view.setWarn(undefined, false);
        view.setWarn(5, false);
        await flush();
        expect([icons.get("global"), icons.get("tab5")]).toEqual(["default", "default"]);
        // the tab's icon still follows the spinner
        view.show(1);
        await flush();
        expect(icons.get("tab5")).toBe("busy");
        view.hide();
        view.forget(5);
        expect(stored.ttIconTabs).toEqual([]);
    });

    it("after a service-worker restart, clears a tab's triangle the browser kept", async () => {
        const { view, icons, flush } = await setup([9]);
        view.setWarn(9, false);
        await flush();
        expect(icons.get("tab9")).toBe("default");
    });
});

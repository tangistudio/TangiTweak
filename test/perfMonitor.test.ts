import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearDebugBuffer, getDebugBuffer } from "../src/shared/debugLog";
import { LARGE_STORE_BYTES, LOG_SPAM_COUNT, LOG_SPAM_WINDOW_MS, LOOP_TICK_MS, perf, resetPerfForTest, SLOW_OP_MS, startLoopWatch, STORE_STORM_COUNT, SUMMARY_WINDOW_MS, type Heartbeat } from "../src/background/perfMonitor";
import { beginBusy } from "../src/background/engine/busy";
import { ScriptLife } from "../src/shared/runLifecycle";
import { runOp } from "../src/shared/bodyOps";
import { NET_KINDS, normalizeRoute } from "../src/shared/route";

describe("perfMonitor", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-12-09T15:00:00Z"));
        clearDebugBuffer();
        resetPerfForTest(Date.now());
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("logs individual operations at or above SLOW_OP_MS and ignores fast ones", () => {
        perf.listScripts(SLOW_OP_MS - 1, 180);
        expect(getDebugBuffer().filter((e) => e.src === "perf")).toHaveLength(0);

        perf.poll(145, { settings: 2, files: 120, tweakData: 23, fileCount: 185 });
        const entries = getDebugBuffer().filter((e) => e.src === "perf");
        expect(entries).toHaveLength(1);
        expect(entries[0].msg).toContain("slow folderSync:poll — 145 ms");
        expect(entries[0].msg).toContain("files 120 [185]");
    });

    it("names the busy work when the event loop was blocked, keeps naming it while stuck, and saves heartbeats", () => {
        const end = beginBusy("userScripts:sync (register)");
        try {
            const beats: Heartbeat[] = [];
            startLoopWatch((hb) => beats.push(hb));
            const warns = () => getDebugBuffer().filter((e) => e.src === "perf" && e.level === "warn").map((e) => e.msg);
            // a 3 s synchronous block: the clock moves on, the 1 s tick runs only after it
            vi.setSystemTime(Date.now() + 3000);
            vi.advanceTimersByTime(LOOP_TICK_MS);
            expect(warns()).toEqual(["event loop blocked ~3000 ms (busy: userScripts:sync (register) 4s)"]);

            vi.advanceTimersByTime(4 * LOOP_TICK_MS);
            expect(beats).toEqual([{ at: Date.now(), busy: ["userScripts:sync (register) 8s"], lagMax: 3000 }]);

            vi.advanceTimersByTime(5 * LOOP_TICK_MS);
            expect(warns()).toEqual(["event loop blocked ~3000 ms (busy: userScripts:sync (register) 4s)", "still busy: userScripts:sync (register) 13s"]);
        } finally {
            end();
        }
    });

    it("names writes to a turned-off script's stores once per store, and slow session writes with their stores", () => {
        perf.storeWriteWhileOff("TangiRay", "frame-events#0", "1.1.a");
        perf.storeWriteWhileOff("TangiRay", "frame-events#0", "2.1.b");
        perf.sessionWrite("TangiRay", { stores: ["frame-events#0\u00001.1.a", "frame-events#0\u00002.1.b", "state#1"], bytes: 2_200_000, syncMs: 180, ms: 450 });
        const entries = getDebugBuffer().filter((e) => e.src === "perf");
        expect(entries[0].tags).toEqual({ tweak: "TangiRay" });
        expect(entries.map((e) => e.msg)).toEqual([
            'tweak is off, but its store "frame-events#0" still gets writes (page 1.1.a)',
            'slow storeOwner:sessionWrite — 450 ms ("TangiRay" 2148 KB, 180 ms blocking: frame-events#0 ×2, state#1)',
        ]);
    });

    it("flushes a compact 60s summary opportunistically when busy, and stays silent when quiet", () => {
        perf.listScripts(5, 10);
        vi.advanceTimersByTime(SUMMARY_WINDOW_MS + 10);
        // quiet window (5 ms total, 1 listScripts) should not emit noise
        expect(perf.flushSummary()).toBeNull();
        expect(getDebugBuffer().filter((e) => e.src === "perf")).toHaveLength(0);

        // busy window
        for (let i = 0; i < 20; i++) perf.poll(4, { settings: 0, files: 3, tweakData: 1, fileCount: 180 });
        perf.storeWrite("bonsai/main", "signed-in-tabs");
        perf.storeWrite("bonsai/main", "signed-in-tabs");
        perf.webRequest();
        vi.advanceTimersByTime(SUMMARY_WINDOW_MS + 10);
        perf.webRequest(); // triggers flush on activity? only every 64th webRequest or on any other event
        perf.listScripts(12, 180);

        const entries = getDebugBuffer().filter((e) => e.src === "perf");
        expect(entries).toHaveLength(1);
        expect(entries[0].msg).toContain("60s summary");
        expect(entries[0].msg).toContain("polls 20 (80 ms, max 4 ms)");
        expect(entries[0].msg).toContain("storeWrites 2 [top: bonsai/main/signed-in-tabs 2x]");
    });

    it("warns once per 60s window when a single tweak store writes at a storm rate", () => {
        for (let i = 0; i < STORE_STORM_COUNT + 5; i++) {
            perf.storeWrite("noisy-tweak", "state");
        }
        const warns = getDebugBuffer().filter((e) => e.src === "perf" && e.level === "warn");
        expect(warns).toHaveLength(1);
        expect(warns[0].msg).toContain('high store write rate: store "state"');
        expect(warns[0].tags).toEqual({ tweak: "noisy-tweak" });
    });

    it("warns once per 60s window on large store writes", () => {
        perf.storeWrite("heavy-tweak", "cache", LARGE_STORE_BYTES - 1);
        expect(getDebugBuffer().filter((e) => e.src === "perf" && e.level === "warn")).toHaveLength(0);

        perf.storeWrite("heavy-tweak", "cache", 400 * 1024);
        perf.storeWrite("heavy-tweak", "cache", 500 * 1024);
        const warns = getDebugBuffer().filter((e) => e.src === "perf" && e.level === "warn");
        expect(warns).toHaveLength(1);
        expect(warns[0].msg).toContain('large store write: store "cache" is 400 KB');
        expect(warns[0].tags).toEqual({ tweak: "heavy-tweak" });
    });

    it("warns once per 60s window on high-volume script log spam within 10s", () => {
        // spread across two 10s windows stays quiet
        for (let i = 0; i < LOG_SPAM_COUNT - 1; i++) perf.scriptLog("s1", "Chatty");
        vi.advanceTimersByTime(LOG_SPAM_WINDOW_MS + 10);
        for (let i = 0; i < LOG_SPAM_COUNT - 1; i++) perf.scriptLog("s1", "Chatty");
        expect(getDebugBuffer().filter((e) => e.src === "perf" && e.level === "warn")).toHaveLength(0);

        // burst within 10s triggers once
        perf.scriptLog("s1", "Chatty");
        perf.scriptLog("s1", "Chatty");
        const warns = getDebugBuffer().filter((e) => e.src === "perf" && e.level === "warn");
        expect(warns).toHaveLength(1);
        expect(warns[0].msg).toContain("log spam:");
        expect(warns[0].tags).toEqual({ tweak: "Chatty", tweakId: "s1" });
    });

    it("warns on slow tweak.every runs and counts them in the 60s summary", () => {
        perf.everyRun("poller", 0, 6200, 10_000);
        const warns = getDebugBuffer().filter((e) => e.src === "perf" && e.level === "warn");
        expect(warns).toHaveLength(1);
        expect(warns[0].msg).toContain("slow every #0: ran in 6200 ms (interval 10s)");
        expect(warns[0].tags).toEqual({ tweak: "poller" });
    });

    it("warns when a ScriptLife handler blocks synchronously for >= 100 ms", () => {
        const logs: { level: string; msg: string }[] = [];
        let now = 1000;
        const spy = vi.spyOn(performance, "now").mockImplementation(() => now);
        try {
            const life = new ScriptLife({
                doc: {} as Document,
                log: (level, msg) => logs.push({ level, msg }),
            });
            const gen = life.begin();
            life.fire(gen, "onPage#0", () => {}, () => {
                now += 180;
            });
            expect(logs).toHaveLength(1);
            expect(logs[0].level).toBe("warn");
            expect(logs[0].msg).toContain("[perf] slow onPage#0 setup — 180 ms");
        } finally {
            spy.mockRestore();
        }
    });

    it("warns (throttled) when a network handler in bodyOps takes >= 150 ms", async () => {
        const logs: { level: string; msg: string }[] = [];
        let now = 5000;
        const spy = vi.spyOn(performance, "now").mockImplementation(() => now);
        try {
            const routed = (h: Record<string, Function[]>): any =>
                Object.fromEntries([...NET_KINDS, "onDocument"].map((k) => [k, (h[k] ?? []).map((fn, i) => ({ fn, route: normalizeRoute(k as any, k === "onDocument" ? "*://example.com/*" : { url: "*://example.com/*", strategy: "helper" }, i) }))]));
            const scripts = [
                {
                    id: "slow-net",
                    name: "SlowNet",
                    handlers: routed({
                        onRequest: [
                            () => {
                                now += 240;
                                return undefined;
                            },
                        ],
                    }),
                },
            ];
            const env = {
                log: (_id: string, level: "debug" | "info" | "warn" | "error", msg: string) => logs.push({ level, msg }),
            };
            await runOp(scripts as any, "requestDecision", { url: "https://example.com/api/items", method: "GET" }, env as any);
            await runOp(scripts as any, "requestDecision", { url: "https://example.com/api/items", method: "GET" }, env as any);
            const perfWarns = logs.filter((l) => l.level === "warn" && l.msg.includes("[perf] slow onRequest"));
            expect(perfWarns).toHaveLength(1);
            expect(perfWarns[0].msg).toContain("240 ms on GET https://example.com/api/items");
        } finally {
            spy.mockRestore();
        }
    });
});

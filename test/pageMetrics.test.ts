// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
    PageMetricsTracker,
    activeHandleCount,
    instrumentIsolatedWorld,
    sanitizeSample,
} from "../src/shared/pageMetrics";
import { ScriptLife } from "../src/shared/runLifecycle";
import { aggregatePageMetrics, collectPageMetrics } from "../src/background/pageMetricsCollector";

const links = vi.hoisted(() => [] as any[]);
vi.mock("../src/background/engine/bridgePorts", () => ({ bridgeLinks: () => links }));
vi.mock("../src/background/engine/scriptStore", () => ({ listScripts: async () => [] }));
vi.mock("../src/background/engine/dataFiles", () => ({ ensureDataFiles: async () => [] }));

describe("PageMetricsTracker", () => {
    it("tracks rolling 60s window, peak single call and nested spans without double-counting", () => {
        let now = 1_000;
        const t = new PageMetricsTracker(() => now);

        // Outer setup span runs 12 ms total, with an inner 4 ms dom span
        t.measure("setup", () => {
            now += 3;
            t.measure("dom", () => {
                now += 4;
            });
            now += 5;
        });

        let snap = t.snapshot();
        expect(snap.totalMs).toBe(12);
        expect(snap.totalCalls).toBe(1);
        expect(snap.recentMs).toBe(12);
        expect(snap.peakMs).toBe(12);
        expect(snap.byKind.setup).toBe(12);
        expect(snap.byKind.dom).toBe(4);

        // Another call 30 s later (inside the 60s window)
        now += 30_000;
        t.measure("timer", () => {
            now += 25;
        });
        snap = t.snapshot();
        expect(snap.totalMs).toBe(37);
        expect(snap.recentMs).toBe(37);
        expect(snap.peakMs).toBe(25);

        // Advance past the first bucket's 60s lifetime (> 60s after 1_000, < 60s after 31_012)
        now = 65_000;
        snap = t.snapshot();
        expect(snap.totalMs).toBe(37);
        expect(snap.recentMs).toBe(25);
        expect(snap.recentCalls).toBe(1);
    });

    it("subtracts excluded time via excludedMs when computing exclusive wrapper durations", () => {
        let now = 100;
        const t = new PageMetricsTracker(() => now);
        const outer = t.enter();
        const t0 = t.now();
        const ex0 = t.excludedMs;
        now += 3; // wrapper work before orig()
        const dt0 = t.now();
        now += 40; // slow page original function
        t.excludedMs += t.now() - dt0;
        now += 2; // wrapper work after orig()
        t.leave("patch", Math.max(0, t.now() - t0 - (t.excludedMs - ex0)), outer);

        const snap = t.snapshot();
        expect(snap.totalMs).toBe(5);
        expect(snap.peakMs).toBe(5);
        expect(snap.byKind.patch).toBe(5);
    });
});

describe("instrumentIsolatedWorld", () => {
    it("tracks active timers, intervals, rAFs and MutationObservers and cleans up", () => {
        let now = 1_000;
        const metrics = new PageMetricsTracker(() => now);
        let nextId = 1;
        const timeouts = new Map<number, () => void>();
        const intervals = new Map<number, () => void>();
        const rafs = new Map<number, (ts: number) => void>();

        class FakeMO {
            cb: MutationCallback;
            connected = false;
            constructor(cb: MutationCallback) {
                this.cb = cb;
            }
            observe() {
                this.connected = true;
            }
            disconnect() {
                this.connected = false;
            }
            takeRecords() {
                return [];
            }
            trigger() {
                this.cb([], this as any);
            }
        }

        const host: any = {
            setTimeout: (fn: () => void) => {
                const id = nextId++;
                timeouts.set(id, fn);
                return id;
            },
            clearTimeout: (id: number) => {
                timeouts.delete(id);
            },
            setInterval: (fn: () => void) => {
                const id = nextId++;
                intervals.set(id, fn);
                return id;
            },
            clearInterval: (id: number) => {
                intervals.delete(id);
            },
            requestAnimationFrame: (fn: (ts: number) => void) => {
                const id = nextId++;
                rafs.set(id, fn);
                return id;
            },
            cancelAnimationFrame: (id: number) => {
                rafs.delete(id);
            },
            MutationObserver: FakeMO,
        };

        instrumentIsolatedWorld(metrics, host);

        const t1 = host.setTimeout(() => {
            now += 6;
        }, 10);
        const i1 = host.setInterval(() => {
            now += 4;
        }, 50);
        const r1 = host.requestAnimationFrame(() => {
            now += 3;
        });
        const mo = new host.MutationObserver(() => {
            now += 7;
        });
        mo.observe({}, { childList: true });
        mo.observe({}, { attributes: true }); // double-observe should not double-count

        expect(metrics.timeouts).toBe(1);
        expect(metrics.intervals).toBe(1);
        expect(metrics.rafs).toBe(1);
        expect(metrics.observers).toBe(1);

        // Fire timeout, rAF and observer
        timeouts.get(t1)!();
        rafs.get(r1)!(16);
        mo.trigger();
        expect(metrics.timeouts).toBe(0);
        expect(metrics.rafs).toBe(0);
        expect(metrics.observers).toBe(1);

        // Clear interval and disconnect observer
        host.clearInterval(i1);
        mo.disconnect();
        mo.disconnect(); // idempotent
        expect(metrics.intervals).toBe(0);
        expect(metrics.observers).toBe(0);

        const snap = metrics.snapshot();
        expect(snap.byKind.timer).toBe(9);
        expect(snap.byKind.observer).toBe(7);
        expect(snap.totalMs).toBe(16);
    });
});

describe("ScriptLife metrics", () => {
    beforeEach(() => {
        document.head.innerHTML = "";
        document.body.innerHTML = `<div id="host"></div>`;
    });

    it("counts mounts, DOM nodes, styles, watchers and excludes original page call in ctx.patch", () => {
        let now = 500;
        const metrics = new PageMetricsTracker(() => now);
        const react = {
            createRoot(el: Element) {
                return {
                    render: () => {
                        el.innerHTML = "<span><b>hi</b></span>";
                    },
                    unmount: () => {
                        el.innerHTML = "";
                    },
                };
            },
            createElement: (type: unknown, props: unknown) => ({ type, props }),
        };
        const life = new ScriptLife({ doc: document, metrics, react: () => react });

        const target = {
            work(x: number) {
                now += 30;
                return x * 2;
            },
        };

        const gen = life.begin();
        life.fire(
            gen,
            "onSite:0",
            (e) => {
                throw e;
            },
            (ctx) => {
                ctx.style(".box { color: red; }");
                ctx.mount!("#host", () => "badge");
                ctx.patch(target, "work", (orig) => (x: number) => {
                    now += 2;
                    const res = orig(x);
                    now += 3;
                    return res + 1;
                });
            }
        );
        life.commit(gen);

        expect(target.work(4)).toBe(9);

        const snap = life.metricsSnapshot();
        expect(snap.mounts).toBe(1);
        expect(snap.domNodes).toBe(3); // container + span + b
        expect(snap.styles).toBe(1);
        expect(snap.styleBytes).toBeGreaterThan(0);
        expect(snap.watchers).toBe(1);
        expect(snap.patches).toBe(1);
        expect(snap.byKind.patch).toBe(5); // excludes the 30ms inside target.work
        expect(snap.peakMs).toBeGreaterThanOrEqual(5);

        life.stop();
        const after = life.metricsSnapshot();
        expect(after.mounts).toBe(0);
        expect(after.styles).toBe(0);
        expect(after.patches).toBe(0);
    });
});

describe("aggregatePageMetrics", () => {
    it("merges multi-frame samples per tweak bundle, ignores unknown scriptIds and sanitizes inputs", () => {
        const scripts: any[] = [
            { id: "e1", enabled: true, meta: { name: "alpha/index" } },
            { id: "m1", enabled: true, meta: { name: "alpha/helper" } },
            { id: "e2", enabled: true, meta: { name: "beta/index" } },
        ];
        const dataFiles = [
            { path: "alpha/package.json", text: JSON.stringify({ name: "Alpha", dependencies: { tangitweak: "*" } }) },
            { path: "beta/package.json", text: JSON.stringify({ name: "Beta", dependencies: { tangitweak: "*" } }) },
        ];
        const sample = (scriptId: string, world: "isolated" | "main", recentMs: number, domNodes: number) =>
            sanitizeSample({
                scriptId,
                world,
                totalMs: recentMs * 2,
                totalCalls: 4,
                recentMs,
                recentCalls: 2,
                peakMs: recentMs,
                byKind: { setup: 1, dom: 1, patch: 0, timer: recentMs - 2, observer: 0 },
                callsByKind: { setup: 1, dom: 1, patch: 0, timer: 2, observer: 0 },
                mounts: domNodes > 0 ? 1 : 0,
                domNodes,
                styles: 1,
                styleBytes: 50,
                watchers: 1,
                patches: 0,
                timeouts: 0,
                intervals: 1,
                rafs: 0,
                observers: 1,
            })!;

        const report = aggregatePageMetrics(
            [
                { tabId: 10, frameId: 0, entries: [sample("e1", "isolated", 20, 10), sample("m1", "main", 15, 5), sample("unknown", "main", 999, 999)] },
                { tabId: 20, frameId: 0, entries: [sample("e2", "isolated", 80, 0)] },
            ],
            scripts,
            new Map([
                [10, { id: 10, title: "Docs", url: "https://docs.example.com" }],
                [20, { id: 20, title: "App", url: "https://app.example.com" }],
            ]),
            dataFiles,
            123456
        );

        expect(report.tabCount).toBe(2);
        expect(report.frameCount).toBe(2);
        expect(report.tweaks.map((t) => t.id)).toEqual(["e2", "e1"]); // sorted by recentMs desc
        expect(report.tweaks[1].name).toBe("Alpha");
        expect(report.tweaks[1].recentMs).toBe(35);
        expect(report.tweaks[1].domNodes).toBe(15);
        expect(report.tweaks[1].worlds).toEqual(["isolated", "main"]);
        expect(activeHandleCount(report.tweaks[1])).toBe(6);
    });
});

describe("collectPageMetrics", () => {
    it("skips a frame that timed out on the next polls instead of waiting on it again", async () => {
        vi.useFakeTimers();
        const calls = { frozen: 0, live: 0 };
        links.push(
            { tabId: 1, frameId: 0, ep: { call: () => (calls.frozen++, new Promise(() => {})) } },
            { tabId: 1, frameId: 1, ep: { call: async () => (calls.live++, { entries: [] }) } }
        );
        (globalThis as any).chrome = { tabs: { query: (_: any, cb: any) => cb([]) } };
        const first = collectPageMetrics();
        await vi.advanceTimersByTimeAsync(400);
        expect((await first).frameCount).toBe(2);
        await collectPageMetrics();
        expect(calls).toEqual({ frozen: 1, live: 2 });
        await vi.advanceTimersByTimeAsync(15_000);
        const later = collectPageMetrics();
        await vi.advanceTimersByTimeAsync(400);
        await later;
        expect(calls.frozen).toBe(2);
        vi.useRealTimers();
        links.length = 0;
    });
});

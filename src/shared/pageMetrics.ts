/**
 * Lightweight per-tweak page overhead telemetry:
 * - Main-thread CPU time (lifetime + rolling 60s window + peak single call)
 *   broken down across handler setup, DOM syncs, ctx.patch wrappers, timers and observers.
 * - Live DOM / CSS / handle footprint (mounted roots, DOM nodes, injected CSS bytes,
 *   active timers, intervals, rAFs, MutationObservers and patches).
 *
 * Collected locally with cheap performance.now() arithmetic and pulled on demand only
 * when the Popup or Settings -> Storage & memory asks for it (zero background polling).
 */

/** Work category attributed to a tweak on the page's main thread. */
export type MetricCategory = "setup" | "dom" | "patch" | "timer" | "observer";

/** Point-in-time CPU and DOM/handle footprint snapshot for one script instance. */
export interface PageMetricsSnapshot {
    /** Total measured main-thread time since the script started in this frame (ms). */
    totalMs: number;
    /** Total measured invocations since start. */
    totalCalls: number;
    /** Measured main-thread time in the last 60 seconds (ms). */
    recentMs: number;
    /** Measured invocations in the last 60 seconds. */
    recentCalls: number;
    /** Longest single measured callback/handler execution (ms). */
    peakMs: number;
    /** Breakdown of lifetime ms by category. */
    byKind: Record<MetricCategory, number>;
    /** Breakdown of lifetime call counts by category. */
    callsByKind: Record<MetricCategory, number>;
    /** Active ctx.mount slots. */
    mounts: number;
    /** Live DOM elements inside ctx.mount containers. */
    domNodes: number;
    /** Active ctx.style sheet count (unique sheets). */
    styles: number;
    /** Total UTF-8 bytes of active ctx.style CSS. */
    styleBytes: number;
    /** Active ctx.elements + ctx.mount selector watchers. */
    watchers: number;
    /** Active ctx.patch links. */
    patches: number;
    /** Active setTimeout handles (isolated world). */
    timeouts: number;
    /** Active setInterval handles (isolated world). */
    intervals: number;
    /** Active requestAnimationFrame handles (isolated world). */
    rafs: number;
    /** Active MutationObserver instances (isolated world). */
    observers: number;
}

/** Metrics sample sent from a single frame runtime for one script id. */
export interface PageMetricsSample extends PageMetricsSnapshot {
    /** Stored script identifier. */
    scriptId: string;
    /** Execution world that reported this sample. */
    world: "isolated" | "main";
}

/** Per-tab summary for one tweak inside an aggregated report. */
export interface TabPageMetrics {
    /** Browser tab id. */
    tabId: number;
    /** Tab title or URL fallback. */
    title: string;
    /** Tab URL. */
    url: string;
    /** Main-thread CPU time in the last 60 seconds on this tab (ms). */
    recentMs: number;
    /** Lifetime main-thread CPU time on this tab (ms). */
    totalMs: number;
    /** Longest single call on this tab (ms). */
    peakMs: number;
    /** Live DOM elements mounted by this tweak on this tab. */
    domNodes: number;
    /** Active timers, observers, watchers and patches on this tab. */
    activeHandles: number;
}

/** Aggregated page activity for one TangiTweak bundle across open tabs. */
export interface TweakPageMetrics extends PageMetricsSnapshot {
    /** Entry script id of the tweak bundle. */
    id: string;
    /** Display name of the tweak bundle. */
    name: string;
    /** Whether the tweak is currently enabled. */
    enabled: boolean;
    /** Distinct open tabs where this tweak reported page metrics. */
    tabCount: number;
    /** Distinct frames (main + iframes) where this tweak reported page metrics. */
    frameCount: number;
    /** Which worlds reported ("isolated", "main", or both). */
    worlds: ("isolated" | "main")[];
    /** Total live handles (timeouts + intervals + rafs + observers + watchers + patches). */
    activeHandles: number;
    /** Per-tab breakdown (sorted by recentMs desc). */
    tabs: TabPageMetrics[];
}

/** Complete on-demand page activity report returned by the background collector. */
export interface PageMetricsReport {
    /** Epoch ms timestamp when the report was collected. */
    collectedAt: number;
    /** Number of connected tabs polled. */
    tabCount: number;
    /** Number of connected frames polled. */
    frameCount: number;
    /** Per-tweak metrics sorted by recent CPU descending. */
    tweaks: TweakPageMetrics[];
}

const BUCKET_MS = 5_000;
const BUCKET_COUNT = 12; // 12 * 5s = 60s rolling window
const WINDOW_MS = BUCKET_MS * BUCKET_COUNT;

const perfNow = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

interface Bucket {
    slot: number;
    ms: number;
    calls: number;
}

/** Live DOM, CSS and hook counts owned by a ScriptLife instance. */
export interface LiveFootprint {
    /** Active ctx.mount slots. */
    mounts: number;
    /** Live DOM elements inside ctx.mount containers. */
    domNodes: number;
    /** Active ctx.style sheet count. */
    styles: number;
    /** Total UTF-8 bytes of active ctx.style CSS. */
    styleBytes: number;
    /** Active ctx.elements + ctx.mount selector watchers. */
    watchers: number;
    /** Active ctx.patch links. */
    patches: number;
}

/** Tracks per-script main-thread CPU timing and live handle counts. */
export class PageMetricsTracker {
    private totalMs = 0;
    private totalCalls = 0;
    private peakMs = 0;
    private readonly byKind: Record<MetricCategory, number> = { setup: 0, dom: 0, patch: 0, timer: 0, observer: 0 };
    private readonly callsByKind: Record<MetricCategory, number> = { setup: 0, dom: 0, patch: 0, timer: 0, observer: 0 };
    private readonly buckets: Bucket[] = Array.from({ length: BUCKET_COUNT }, () => ({ slot: -1, ms: 0, calls: 0 }));

    /** Re-entrancy depth so nested callbacks (e.g. observer -> ScriptLife sync) aren't double-counted in totals. */
    private depth = 0;
    /** Cumulative time spent inside downstream `orig()` calls of ctx.patch, subtracted from wrapper duration. */
    excludedMs = 0;
    private readonly wallNow: () => number;
    private readonly monoNow: () => number;

    /** Currently scheduled setTimeout handles. */
    timeouts = 0;
    /** Currently active setInterval handles. */
    intervals = 0;
    /** Currently queued requestAnimationFrame handles. */
    rafs = 0;
    /** Currently observing MutationObserver instances. */
    observers = 0;

    /** Create a tracker, optionally overriding the clock function for tests. */
    constructor(clock?: () => number) {
        this.wallNow = clock ?? (() => Date.now());
        this.monoNow = clock ?? perfNow;
    }

    /** Current monotonic timestamp in milliseconds. */
    now(): number {
        return this.monoNow();
    }

    /** Enter a timed span; returns true if this is the outermost span. */
    enter(): boolean {
        const outer = this.depth === 0;
        this.depth++;
        return outer;
    }

    /** Leave a timed span and record its duration under `kind`. */
    leave(kind: MetricCategory, ms: number, outer: boolean): void {
        if (this.depth > 0) this.depth--;
        const clean = Number.isFinite(ms) && ms > 0 ? ms : 0;
        this.byKind[kind] += clean;
        this.callsByKind[kind]++;
        if (clean > this.peakMs) this.peakMs = clean;
        if (!outer) return;
        this.totalMs += clean;
        this.totalCalls++;
        const now = this.wallNow();
        const slot = Math.floor(now / BUCKET_MS);
        const b = this.buckets[slot % BUCKET_COUNT];
        if (b.slot !== slot) {
            b.slot = slot;
            b.ms = clean;
            b.calls = 1;
        } else {
            b.ms += clean;
            b.calls++;
        }
    }

    /** Record an already-timed top-level or nested span. */
    record(kind: MetricCategory, ms: number): void {
        const outer = this.enter();
        this.leave(kind, ms, outer);
    }

    /** Run `fn` and record its synchronous execution time under `kind`. */
    measure<T>(kind: MetricCategory, fn: () => T): T {
        const outer = this.enter();
        const t0 = this.monoNow();
        try {
            return fn();
        } finally {
            this.leave(kind, this.monoNow() - t0, outer);
        }
    }

    /** Build a point-in-time snapshot combining CPU buckets with live footprint counts. */
    snapshot(live: LiveFootprint = { mounts: 0, domNodes: 0, styles: 0, styleBytes: 0, watchers: 0, patches: 0 }): PageMetricsSnapshot {
        const cutoff = Math.floor((this.wallNow() - WINDOW_MS) / BUCKET_MS);
        let recentMs = 0;
        let recentCalls = 0;
        for (const b of this.buckets) {
            if (b.slot > cutoff) {
                recentMs += b.ms;
                recentCalls += b.calls;
            }
        }
        return {
            totalMs: round1(this.totalMs),
            totalCalls: this.totalCalls,
            recentMs: round1(recentMs),
            recentCalls,
            peakMs: round1(this.peakMs),
            byKind: {
                setup: round1(this.byKind.setup),
                dom: round1(this.byKind.dom),
                patch: round1(this.byKind.patch),
                timer: round1(this.byKind.timer),
                observer: round1(this.byKind.observer),
            },
            callsByKind: { ...this.callsByKind },
            mounts: live.mounts,
            domNodes: live.domNodes,
            styles: live.styles,
            styleBytes: live.styleBytes,
            watchers: live.watchers,
            patches: live.patches,
            timeouts: this.timeouts,
            intervals: this.intervals,
            rafs: this.rafs,
            observers: this.observers,
        };
    }
}

/** Original uninstrumented timeout functions for internal runtime timers. */
export interface RawTimers {
    /** Native setTimeout bound to the world global. */
    setTimeout: typeof setTimeout;
    /** Native clearTimeout bound to the world global. */
    clearTimeout: typeof clearTimeout;
}

/**
 * Instrument timer and MutationObserver APIs on an isolated USER_SCRIPT world's globalThis.
 * Safe ONLY in a dedicated per-script isolated world (never call in MAIN world!).
 * Returns the original uninstrumented setTimeout/clearTimeout for internal runtime use.
 */
export function instrumentIsolatedWorld(tracker: PageMetricsTracker, g: any = globalThis): RawTimers {
    const rawSetTimeout: typeof setTimeout = g.setTimeout.bind(g);
    const rawClearTimeout: typeof clearTimeout = g.clearTimeout.bind(g);
    const rawSetInterval: typeof setInterval | undefined = typeof g.setInterval === "function" ? g.setInterval.bind(g) : undefined;
    const rawClearInterval: typeof clearInterval | undefined = typeof g.clearInterval === "function" ? g.clearInterval.bind(g) : undefined;
    const rawRaf: typeof requestAnimationFrame | undefined = typeof g.requestAnimationFrame === "function" ? g.requestAnimationFrame.bind(g) : undefined;
    const rawCancelRaf: typeof cancelAnimationFrame | undefined = typeof g.cancelAnimationFrame === "function" ? g.cancelAnimationFrame.bind(g) : undefined;

    const activeTimeouts = new Set<any>();
    const activeIntervals = new Set<any>();
    const activeRafs = new Set<number>();

    try {
        g.setTimeout = function (handler: any, timeout?: number, ...args: any[]) {
            if (typeof handler !== "function") return rawSetTimeout(handler, timeout, ...args);
            let id: any;
            const wrapped = (...cbArgs: any[]) => {
                if (activeTimeouts.delete(id)) tracker.timeouts = activeTimeouts.size;
                return tracker.measure("timer", () => handler(...cbArgs));
            };
            id = rawSetTimeout(wrapped, timeout, ...args);
            activeTimeouts.add(id);
            tracker.timeouts = activeTimeouts.size;
            return id;
        };
        g.clearTimeout = function (id?: any) {
            if (activeTimeouts.delete(id)) tracker.timeouts = activeTimeouts.size;
            return rawClearTimeout(id);
        };
    } catch {}

    if (rawSetInterval && rawClearInterval) {
        try {
            g.setInterval = function (handler: any, timeout?: number, ...args: any[]) {
                if (typeof handler !== "function") return rawSetInterval(handler, timeout, ...args);
                const wrapped = (...cbArgs: any[]) => tracker.measure("timer", () => handler(...cbArgs));
                const id = rawSetInterval(wrapped, timeout, ...args);
                activeIntervals.add(id);
                tracker.intervals = activeIntervals.size;
                return id;
            };
            g.clearInterval = function (id?: any) {
                if (activeIntervals.delete(id)) tracker.intervals = activeIntervals.size;
                return rawClearInterval(id);
            };
        } catch {}
    }

    if (rawRaf && rawCancelRaf) {
        try {
            g.requestAnimationFrame = function (cb: FrameRequestCallback) {
                if (typeof cb !== "function") return rawRaf(cb);
                let id = 0;
                id = rawRaf((ts) => {
                    if (activeRafs.delete(id)) tracker.rafs = activeRafs.size;
                    tracker.measure("timer", () => cb(ts));
                });
                activeRafs.add(id);
                tracker.rafs = activeRafs.size;
                return id;
            };
            g.cancelAnimationFrame = function (id: number) {
                if (activeRafs.delete(id)) tracker.rafs = activeRafs.size;
                return rawCancelRaf(id);
            };
        } catch {}
    }

    const RawMO = g.MutationObserver;
    if (typeof RawMO === "function") {
        try {
            // WeakSet avoids retaining un-disconnected observers past GC
            const observing = new WeakSet<object>();
            class TrackedMutationObserver extends RawMO {
                constructor(cb: MutationCallback) {
                    super(
                        typeof cb === "function"
                            ? (records: MutationRecord[], observer: MutationObserver) => tracker.measure("observer", () => cb(records, observer))
                            : cb
                    );
                }
                observe(target: Node, options?: MutationObserverInit): void {
                    super.observe(target, options);
                    if (!observing.has(this)) {
                        observing.add(this);
                        tracker.observers++;
                    }
                }
                disconnect(): void {
                    if (observing.delete(this)) tracker.observers = Math.max(0, tracker.observers - 1);
                    super.disconnect();
                }
            }
            g.MutationObserver = TrackedMutationObserver;
        } catch {}
    }

    return { setTimeout: rawSetTimeout, clearTimeout: rawClearTimeout };
}

/** Clamp an untrusted number to `[0, max]`, returning 0 for invalid values. */
export function num(v: unknown, max = 1e9): number {
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(v, max) : 0;
}

/** Validate and normalize a raw metrics sample received over postMessage or a port. */
export function sanitizeSample(raw: any): PageMetricsSample | null {
    if (!raw || typeof raw !== "object" || typeof raw.scriptId !== "string" || !raw.scriptId) return null;
    const world = raw.world === "main" ? "main" : "isolated";
    const bk = raw.byKind && typeof raw.byKind === "object" ? raw.byKind : {};
    const cbk = raw.callsByKind && typeof raw.callsByKind === "object" ? raw.callsByKind : {};
    return {
        scriptId: raw.scriptId,
        world,
        totalMs: round1(num(raw.totalMs)),
        totalCalls: Math.round(num(raw.totalCalls)),
        recentMs: round1(num(raw.recentMs)),
        recentCalls: Math.round(num(raw.recentCalls)),
        peakMs: round1(num(raw.peakMs)),
        byKind: {
            setup: round1(num(bk.setup)),
            dom: round1(num(bk.dom)),
            patch: round1(num(bk.patch)),
            timer: round1(num(bk.timer)),
            observer: round1(num(bk.observer)),
        },
        callsByKind: {
            setup: Math.round(num(cbk.setup)),
            dom: Math.round(num(cbk.dom)),
            patch: Math.round(num(cbk.patch)),
            timer: Math.round(num(cbk.timer)),
            observer: Math.round(num(cbk.observer)),
        },
        mounts: Math.round(num(raw.mounts, 100_000)),
        domNodes: Math.round(num(raw.domNodes, 1_000_000)),
        styles: Math.round(num(raw.styles, 100_000)),
        styleBytes: Math.round(num(raw.styleBytes, 100_000_000)),
        watchers: Math.round(num(raw.watchers, 100_000)),
        patches: Math.round(num(raw.patches, 100_000)),
        timeouts: Math.round(num(raw.timeouts, 100_000)),
        intervals: Math.round(num(raw.intervals, 100_000)),
        rafs: Math.round(num(raw.rafs, 100_000)),
        observers: Math.round(num(raw.observers, 100_000)),
    };
}

/** Round a millisecond measurement to one decimal place. */
export function round1(n: number): number {
    return Math.round(n * 10) / 10;
}

/** Format a millisecond duration compactly for UI display. */
export function formatMs(ms: number): string {
    if (ms < 0.05) return "0 ms";
    if (ms < 10) return `${ms.toFixed(1)} ms`;
    if (ms < 1000) return `${Math.round(ms)} ms`;
    return `${(ms / 1000).toFixed(2)} s`;
}

/** Sum all live page handles (timers, observers, watchers and patches). */
export function activeHandleCount(m: Pick<PageMetricsSnapshot, "timeouts" | "intervals" | "rafs" | "observers" | "watchers" | "patches">): number {
    return m.timeouts + m.intervals + m.rafs + m.observers + m.watchers + m.patches;
}

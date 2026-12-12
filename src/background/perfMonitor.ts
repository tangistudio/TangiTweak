/**
 * Lightweight background performance monitor.
 *
 * - Logs individual slow operations immediately (`>= SLOW_OP_MS`).
 * - Tracks steady-state activity in a 60-second rolling window and emits one
 *   compact `DEBUG [perf]` summary when meaningful work occurred (flushed on
 *   activity and by the loop watch's tick).
 * - Flags noisy tweaks writing to a store at high frequency (`>= STORE_STORM_COUNT`
 *   in 60s) so poorly written scripts stand out in diagnostics.
 * - `startLoopWatch`: a 1 s tick that measures how long the event loop was
 *   blocked and names long-running busy work (busy.ts).
 */
import { dlogLevel, logger } from "../shared/debugLog";
import { busyNow } from "./engine/busy";

export const SLOW_OP_MS = 100;
export const SUMMARY_WINDOW_MS = 60_000;
export const STORE_STORM_COUNT = 30;
export const LARGE_STORE_BYTES = 256 * 1024;
export const LOG_SPAM_WINDOW_MS = 10_000;
export const LOG_SPAM_COUNT = 150;
export const LOOP_TICK_MS = 1000;
/** a tick this late: the event loop was blocked (warned) */
export const LOOP_BLOCKED_MS = 1000;
/** busy work running this long is named every 10 ticks */
export const STUCK_BUSY_MS = 10_000;
/** a later tick: the computer slept, not the loop */
const LOOP_SLEPT_MS = 60_000;
/** lag below this is timer jitter */
const LOOP_JITTER_MS = 50;

interface PollBreakdown {
    settings: number;
    files: number;
    tweakData: number;
    fileCount: number;
}

interface WindowStats {
    startedAt: number;
    polls: number;
    pollMs: number;
    pollMaxMs: number;
    exports: number;
    exportMs: number;
    listScripts: number;
    listScriptsMs: number;
    hookBundles: number;
    hookBundleMs: number;
    webRequests: number;
    storeWrites: number;
    storeCounts: Map<string, number>;
    stormWarned: Set<string>;
    largeStoreWarned: Set<string>;
    logBurst: Map<string, { start: number; count: number }>;
    logSpamWarned: Set<string>;
    everySlow: number;
    lagMax: number;
    lagTotal: number;
    sessionWrites: number;
    sessionBytes: number;
    sessionMs: number;
    offWriteWarned: Set<string>;
}

function emptyWindow(now: number): WindowStats {
    return {
        startedAt: now,
        polls: 0,
        pollMs: 0,
        pollMaxMs: 0,
        exports: 0,
        exportMs: 0,
        listScripts: 0,
        listScriptsMs: 0,
        hookBundles: 0,
        hookBundleMs: 0,
        webRequests: 0,
        storeWrites: 0,
        storeCounts: new Map(),
        stormWarned: new Set(),
        largeStoreWarned: new Set(),
        logBurst: new Map(),
        logSpamWarned: new Set(),
        everySlow: 0,
        lagMax: 0,
        lagTotal: 0,
        sessionWrites: 0,
        sessionBytes: 0,
        sessionMs: 0,
        offWriteWarned: new Set(),
    };
}

let win: WindowStats = emptyWindow(Date.now());

function topEntry(counts: Map<string, number>): [string, number] | null {
    let best: [string, number] | null = null;
    for (const [k, v] of counts) {
        if (!best || v > best[1]) best = [k, v];
    }
    return best;
}

function maybeFlush(now = Date.now(), force = false): string | null {
    const elapsed = now - win.startedAt;
    if (!force && elapsed < SUMMARY_WINDOW_MS) return null;
    const totalMs = win.pollMs + win.exportMs + win.listScriptsMs + win.hookBundleMs;
    const busy =
        totalMs >= 50 ||
        win.polls >= 20 ||
        win.listScripts >= 10 ||
        win.storeWrites >= 20 ||
        win.webRequests >= 200 ||
        win.lagTotal >= 1000 ||
        win.sessionMs >= 200;
    let line: string | null = null;
    if (busy) {
        const parts: string[] = [];
        if (win.polls) parts.push(`polls ${win.polls} (${Math.round(win.pollMs)} ms, max ${Math.round(win.pollMaxMs)} ms)`);
        if (win.exports) parts.push(`tweakDataExport ${win.exports} (${Math.round(win.exportMs)} ms)`);
        if (win.listScripts) parts.push(`listScripts ${win.listScripts} (${Math.round(win.listScriptsMs)} ms)`);
        if (win.hookBundles) parts.push(`hookBundle ${win.hookBundles} (${Math.round(win.hookBundleMs)} ms)`);
        if (win.storeWrites) {
            const top = topEntry(win.storeCounts);
            parts.push(`storeWrites ${win.storeWrites}${top ? ` [top: ${top[0]} ${top[1]}x]` : ""}`);
        }
        if (win.sessionWrites) parts.push(`sessionWrites ${win.sessionWrites} (${kb(win.sessionBytes)} KB, ${Math.round(win.sessionMs)} ms)`);
        if (win.everySlow) parts.push(`slowEvery ${win.everySlow}`);
        if (win.webRequests) parts.push(`webReq ${win.webRequests}`);
        if (win.lagTotal) parts.push(`loopLag max ${Math.round(win.lagMax)} ms (total ${Math.round(win.lagTotal)} ms)`);
        line = `60s summary (${Math.round(elapsed / 1000)}s): ${parts.join(", ")}`;
        dlogLevel("perf", "debug", line);
    }
    win = emptyWindow(now);
    return line;
}

const kb = (bytes: number): number => Math.round(bytes / 1024);

/** `["frame-events#0\0page1", "frame-events#0\0page2", "state#1"]` → `frame-events#0 ×2, state#1` */
function storeList(keys: string[]): string {
    const counts = new Map<string, number>();
    for (const k of keys) {
        const name = k.split("\u0000")[0];
        counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return [...counts].map(([name, n]) => (n > 1 ? `${name} ×${n}` : name)).join(", ");
}

/** busy work in flight, e.g. `["userScripts:sync (register) 12s"]` */
const busyParts = (now: number, minMs = 0): string[] =>
    busyNow(now)
        .filter((b) => b.ms >= minMs)
        .map((b) => `${b.label} ${Math.round(b.ms / 1000)}s`);

export interface Heartbeat {
    at: number;
    /** labelled busy work in flight, e.g. `userScripts:sync (register) 12s` */
    busy: string[];
    /** the longest event-loop block in the current 60s window */
    lagMax: number;
}

let loopTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Tick every second: a late tick means the event loop was blocked that long
 * (warned at `LOOP_BLOCKED_MS`, summed in the 60s summary); every 10 ticks,
 * busy work running `STUCK_BUSY_MS`+ is named; every 5, `heartbeat` gets the
 * state (saved, so the next background start can say what this one was doing).
 * Timers don't keep a service worker alive, so this doesn't change its lifetime.
 */
export function startLoopWatch(heartbeat?: (hb: Heartbeat) => void): void {
    if (loopTimer) return;
    let last = Date.now();
    let ticks = 0;
    const tick = () => {
        const now = Date.now();
        const lag = now - last - LOOP_TICK_MS;
        last = now;
        ticks++;
        if (lag >= LOOP_JITTER_MS && lag < LOOP_SLEPT_MS) {
            win.lagTotal += lag;
            if (lag > win.lagMax) win.lagMax = lag;
            if (lag >= LOOP_BLOCKED_MS) {
                const busy = busyParts(now);
                dlogLevel("perf", "warn", `event loop blocked ~${Math.round(lag)} ms${busy.length ? ` (busy: ${busy.join(", ")})` : ""}`);
            }
        }
        if (ticks % 10 === 0) {
            const stuck = busyParts(now, STUCK_BUSY_MS);
            if (stuck.length) dlogLevel("perf", "warn", `still busy: ${stuck.join(", ")}`);
        }
        if (heartbeat && ticks % 5 === 0) heartbeat({ at: now, busy: busyParts(now), lagMax: win.lagMax });
        maybeFlush(now);
        loopTimer = setTimeout(tick, LOOP_TICK_MS);
    };
    loopTimer = setTimeout(tick, LOOP_TICK_MS);
}

export function recordSlow(label: string, ms: number, detail?: string): void {
    if (ms < SLOW_OP_MS) return;
    dlogLevel("perf", "debug", `slow ${label} — ${Math.round(ms)} ms${detail ? ` (${detail})` : ""}`);
}

export const perf = {
    poll(ms: number, b: PollBreakdown): void {
        win.polls++;
        win.pollMs += ms;
        if (ms > win.pollMaxMs) win.pollMaxMs = ms;
        if (ms >= SLOW_OP_MS) {
            recordSlow(
                "folderSync:poll",
                ms,
                `settings ${Math.round(b.settings)}, files ${Math.round(b.files)} [${b.fileCount}], tweakData ${Math.round(b.tweakData)}`
            );
        }
        maybeFlush();
    },
    exportTweakData(ms: number, files: number): void {
        win.exports++;
        win.exportMs += ms;
        if (ms >= SLOW_OP_MS) recordSlow("folderSync:exportTweakData", ms, `${files} file(s)`);
        maybeFlush();
    },
    listScripts(ms: number, count: number): void {
        win.listScripts++;
        win.listScriptsMs += ms;
        if (ms >= SLOW_OP_MS) recordSlow("listScripts", ms, `${count} script(s)`);
        maybeFlush();
    },
    hookBundle(ms: number, url?: string): void {
        win.hookBundles++;
        win.hookBundleMs += ms;
        if (ms >= SLOW_OP_MS) recordSlow("hookBundle", ms, url ? url.slice(0, 80) : undefined);
        maybeFlush();
    },
    webRequest(): void {
        win.webRequests++;
        if ((win.webRequests & 63) === 0) maybeFlush();
    },
    storeWrite(scriptName: string, storeName: string, bytes?: number): void {
        win.storeWrites++;
        const key = `${scriptName}/${storeName}`;
        const n = (win.storeCounts.get(key) ?? 0) + 1;
        win.storeCounts.set(key, n);
        if (n >= STORE_STORM_COUNT && !win.stormWarned.has(key)) {
            win.stormWarned.add(key);
            logger("perf", { tweak: scriptName }).warn(`high store write rate: store "${storeName}" wrote ${n}x in <60s`);
        }
        if (typeof bytes === "number" && bytes >= LARGE_STORE_BYTES && !win.largeStoreWarned.has(key)) {
            win.largeStoreWarned.add(key);
            logger("perf", { tweak: scriptName }).warn(`large store write: store "${storeName}" is ${Math.round(bytes / 1024)} KB`);
        }
        maybeFlush();
    },
    /** a turned-off script's store got a write: usually its code from before is still running in a page (once per store per 60s) */
    storeWriteWhileOff(scriptName: string, storeName: string, page?: string): void {
        const key = `${scriptName}/${storeName}`;
        if (win.offWriteWarned.has(key)) return;
        win.offWriteWarned.add(key);
        logger("perf", { tweak: scriptName }).warn(`tweak is off, but its store "${storeName}" still gets writes${page ? ` (page ${page})` : ""}`);
    },
    /** the store owner snapshotted a script's changed stores to IndexedDB (survives a service-worker restart) */
    sessionWrite(scriptName: string, w: { stores: string[]; bytes: number; syncMs: number; ms: number }): void {
        win.sessionWrites++;
        win.sessionBytes += w.bytes;
        win.sessionMs += w.ms;
        if (w.ms >= SLOW_OP_MS) {
            recordSlow(
                "storeOwner:sessionWrite",
                w.ms,
                `"${scriptName}" ${kb(w.bytes)} KB, ${Math.round(w.syncMs)} ms blocking: ${storeList(w.stores)}`
            );
        }
        maybeFlush();
    },
    scriptLog(scriptId: string, label: string): void {
        const now = Date.now();
        let b = win.logBurst.get(scriptId);
        if (!b || now - b.start >= LOG_SPAM_WINDOW_MS) {
            b = { start: now, count: 1 };
            win.logBurst.set(scriptId, b);
        } else {
            b.count++;
            if (b.count >= LOG_SPAM_COUNT && !win.logSpamWarned.has(scriptId)) {
                win.logSpamWarned.add(scriptId);
                logger("perf", { tweak: label, tweakId: scriptId }).warn(`log spam: ${b.count} logs in <10s`);
            }
        }
        maybeFlush(now);
    },
    everyRun(scriptName: string, index: number, ms: number, periodMs?: number): void {
        win.everySlow++;
        logger("perf", { tweak: scriptName }).warn(`slow every #${index}: ran in ${Math.round(ms)} ms${periodMs ? ` (interval ${Math.round(periodMs / 1000)}s)` : ""}`);
        maybeFlush();
    },
    message(type: string, ms: number): void {
        if (ms >= SLOW_OP_MS) recordSlow(`message:${type}`, ms);
        maybeFlush();
    },
    flushSummary(force = false): string | null {
        return maybeFlush(Date.now(), force);
    },
    snapshot() {
        const top = topEntry(win.storeCounts);
        return {
            windowSec: Math.round((Date.now() - win.startedAt) / 1000),
            polls: win.polls,
            pollMs: Math.round(win.pollMs),
            pollMaxMs: Math.round(win.pollMaxMs),
            tweakDataExports: win.exports,
            tweakDataExportMs: Math.round(win.exportMs),
            listScripts: win.listScripts,
            listScriptsMs: Math.round(win.listScriptsMs),
            hookBundles: win.hookBundles,
            hookBundleMs: Math.round(win.hookBundleMs),
            webRequests: win.webRequests,
            storeWrites: win.storeWrites,
            ...(top ? { topStoreWriter: { store: top[0], writes: top[1] } } : {}),
            slowEveryRuns: win.everySlow,
            sessionWrites: win.sessionWrites,
            sessionWriteKB: kb(win.sessionBytes),
            sessionWriteMs: Math.round(win.sessionMs),
            loopLagMaxMs: Math.round(win.lagMax),
            loopLagTotalMs: Math.round(win.lagTotal),
            busyNow: busyParts(Date.now()),
        };
    },
};

export function resetPerfForTest(now = Date.now()): void {
    win = emptyWindow(now);
    if (loopTimer) clearTimeout(loopTimer);
    loopTimer = null;
}

/**
 * Lightweight background performance monitor.
 *
 * - Logs individual slow operations immediately (`>= SLOW_OP_MS`).
 * - Tracks steady-state activity in a 60-second rolling window and emits one
 *   compact `DEBUG [perf]` summary when meaningful work occurred (flushed
 *   opportunistically on activity — no extra interval timer waking the SW).
 * - Flags noisy tweaks writing to a store at high frequency (`>= STORE_STORM_COUNT`
 *   in 60s) so poorly written scripts stand out in diagnostics.
 */
import { dlogLevel } from "../shared/debugLog";

export const SLOW_OP_MS = 100;
export const SUMMARY_WINDOW_MS = 60_000;
export const STORE_STORM_COUNT = 30;
export const LARGE_STORE_BYTES = 256 * 1024;
export const LOG_SPAM_WINDOW_MS = 10_000;
export const LOG_SPAM_COUNT = 150;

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
        win.webRequests >= 200;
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
        if (win.everySlow) parts.push(`slowEvery ${win.everySlow}`);
        if (win.webRequests) parts.push(`webReq ${win.webRequests}`);
        line = `60s summary (${Math.round(elapsed / 1000)}s): ${parts.join(", ")}`;
        dlogLevel("perf", "debug", line);
    }
    win = emptyWindow(now);
    return line;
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
            dlogLevel("perf", "warn", `high store write rate: "${scriptName}" store "${storeName}" wrote ${n}x in <60s`);
        }
        if (typeof bytes === "number" && bytes >= LARGE_STORE_BYTES && !win.largeStoreWarned.has(key)) {
            win.largeStoreWarned.add(key);
            dlogLevel("perf", "warn", `large store write: "${scriptName}" store "${storeName}" is ${Math.round(bytes / 1024)} KB`);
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
                dlogLevel("perf", "warn", `log spam: "${label}" emitted ${b.count} logs in <10s`);
            }
        }
        maybeFlush(now);
    },
    everyRun(scriptName: string, index: number, ms: number, periodMs?: number): void {
        win.everySlow++;
        dlogLevel("perf", "warn", `slow every #${index}: "${scriptName}" ran in ${Math.round(ms)} ms${periodMs ? ` (interval ${Math.round(periodMs / 1000)}s)` : ""}`);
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
        };
    },
};

export function resetPerfForTest(now = Date.now()): void {
    win = emptyWindow(now);
}

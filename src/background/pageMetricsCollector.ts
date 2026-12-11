/**
 * On-demand per-tweak page overhead collector.
 *
 * Queries currently connected `tt-bridge` frame ports (`bridgeLinks(tabId?)`)
 * with a tight timeout so stalled or frozen tabs never block the UI, then
 * aggregates samples per TangiTweak bundle and per tab.
 */
import { bridgeLinks, type BridgeLink } from "./engine/bridgePorts";
import { listScripts, type Script } from "./engine/scriptStore";
import { ensureDataFiles, type DataFile } from "./engine/dataFiles";
import { scriptRoles } from "../shared/tweakBundle";
import { dlogLevel } from "../shared/debugLog";
import {
    activeHandleCount,
    round1,
    sanitizeSample,
    type PageMetricsReport,
    type PageMetricsSample,
    type TabPageMetrics,
    type TweakPageMetrics,
} from "../shared/pageMetrics";

const COLLECT_TIMEOUT_MS = 400;
/** a frame that timed out (frozen / discarded tab) is skipped this long, so every poll doesn't wait on it */
const SLOW_FRAME_SKIP_MS = 15_000;
const slowUntil = new Map<string, number>();

interface FrameResult {
    tabId: number;
    frameId: number;
    entries: PageMetricsSample[];
}

export interface TabInfo {
    id: number;
    title: string;
    url: string;
}

function queryLink(link: BridgeLink): Promise<FrameResult> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<FrameResult>((resolve) => {
        timer = setTimeout(() => {
            slowUntil.set(`${link.tabId}:${link.frameId}`, Date.now() + SLOW_FRAME_SKIP_MS);
            resolve({ tabId: link.tabId, frameId: link.frameId, entries: [] });
        }, COLLECT_TIMEOUT_MS);
    });
    const req = link.ep
        .call("perf.collect", {})
        .then(
            (res) => ({
                tabId: link.tabId,
                frameId: link.frameId,
                entries: Array.isArray(res?.entries)
                    ? res.entries.map((e) => sanitizeSample(e)).filter((x): x is PageMetricsSample => !!x)
                    : [],
            }),
            () => ({ tabId: link.tabId, frameId: link.frameId, entries: [] })
        )
        .finally(() => clearTimeout(timer));
    return Promise.race([req, timeout]);
}

async function tabMapFor(tabIds: Set<number>): Promise<Map<number, TabInfo>> {
    const out = new Map<number, TabInfo>();
    if (!tabIds.size) return out;
    try {
        const tabs: chrome.tabs.Tab[] = await new Promise((resolve) => {
            try {
                chrome.tabs.query({}, (t) => resolve(t || []));
            } catch {
                resolve([]);
            }
        });
        for (const t of tabs) {
            if (typeof t.id === "number" && tabIds.has(t.id)) {
                out.set(t.id, { id: t.id, title: t.title || t.url || `Tab ${t.id}`, url: t.url || "" });
            }
        }
    } catch {}
    return out;
}

export function aggregatePageMetrics(
    frames: FrameResult[],
    scripts: Script[],
    tabsById: Map<number, TabInfo>,
    dataFiles: Iterable<Pick<DataFile, "path" | "text">> = [],
    collectedAt = Date.now()
): PageMetricsReport {
    const roles = scriptRoles(scripts, dataFiles);
    const byName = new Map<string, Script>();
    for (const s of scripts) byName.set(s.meta.name.toLowerCase(), s);

    // Map any scriptId (entry or module) to its tweak entry id + display name.
    const ownerOf = new Map<string, { id: string; name: string; enabled: boolean }>();
    for (const s of scripts) {
        const role = roles.get(s.id);
        const entry = (role?.role === "module" && role.entry ? byName.get(role.entry.toLowerCase()) : undefined) ?? s;
        const entryRole = roles.get(entry.id);
        ownerOf.set(s.id, {
            id: entry.id,
            name: entryRole?.bundleName || entry.meta.name,
            enabled: entry.enabled,
        });
    }

    const activeTabs = new Set<number>();
    const activeFrames = new Set<string>();

    interface Acc {
        id: string;
        name: string;
        enabled: boolean;
        totalMs: number;
        totalCalls: number;
        recentMs: number;
        recentCalls: number;
        peakMs: number;
        byKind: TweakPageMetrics["byKind"];
        callsByKind: TweakPageMetrics["callsByKind"];
        mounts: number;
        domNodes: number;
        styles: number;
        styleBytes: number;
        watchers: number;
        patches: number;
        timeouts: number;
        intervals: number;
        rafs: number;
        observers: number;
        worlds: Set<"isolated" | "main">;
        frames: Set<string>;
        tabs: Map<number, TabPageMetrics>;
    }

    const accs = new Map<string, Acc>();

    for (const f of frames) {
        activeTabs.add(f.tabId);
        const frameKey = `${f.tabId}:${f.frameId}`;
        activeFrames.add(frameKey);
        for (const e of f.entries) {
            const owner = ownerOf.get(e.scriptId);
            if (!owner) continue; // ignore unknown/stale scriptIds
            let a = accs.get(owner.id);
            if (!a) {
                a = {
                    id: owner.id,
                    name: owner.name,
                    enabled: owner.enabled,
                    totalMs: 0,
                    totalCalls: 0,
                    recentMs: 0,
                    recentCalls: 0,
                    peakMs: 0,
                    byKind: { setup: 0, dom: 0, patch: 0, timer: 0, observer: 0 },
                    callsByKind: { setup: 0, dom: 0, patch: 0, timer: 0, observer: 0 },
                    mounts: 0,
                    domNodes: 0,
                    styles: 0,
                    styleBytes: 0,
                    watchers: 0,
                    patches: 0,
                    timeouts: 0,
                    intervals: 0,
                    rafs: 0,
                    observers: 0,
                    worlds: new Set(),
                    frames: new Set(),
                    tabs: new Map(),
                };
                accs.set(owner.id, a);
            }
            a.totalMs += e.totalMs;
            a.totalCalls += e.totalCalls;
            a.recentMs += e.recentMs;
            a.recentCalls += e.recentCalls;
            if (e.peakMs > a.peakMs) a.peakMs = e.peakMs;
            a.byKind.setup += e.byKind.setup;
            a.byKind.dom += e.byKind.dom;
            a.byKind.patch += e.byKind.patch;
            a.byKind.timer += e.byKind.timer;
            a.byKind.observer += e.byKind.observer;
            a.callsByKind.setup += e.callsByKind.setup;
            a.callsByKind.dom += e.callsByKind.dom;
            a.callsByKind.patch += e.callsByKind.patch;
            a.callsByKind.timer += e.callsByKind.timer;
            a.callsByKind.observer += e.callsByKind.observer;
            a.mounts += e.mounts;
            a.domNodes += e.domNodes;
            a.styles += e.styles;
            a.styleBytes += e.styleBytes;
            a.watchers += e.watchers;
            a.patches += e.patches;
            a.timeouts += e.timeouts;
            a.intervals += e.intervals;
            a.rafs += e.rafs;
            a.observers += e.observers;
            a.worlds.add(e.world);
            a.frames.add(frameKey);

            let tb = a.tabs.get(f.tabId);
            if (!tb) {
                const info = tabsById.get(f.tabId);
                tb = {
                    tabId: f.tabId,
                    title: info?.title || `Tab ${f.tabId}`,
                    url: info?.url || "",
                    recentMs: 0,
                    totalMs: 0,
                    peakMs: 0,
                    domNodes: 0,
                    activeHandles: 0,
                };
                a.tabs.set(f.tabId, tb);
            }
            tb.recentMs = round1(tb.recentMs + e.recentMs);
            tb.totalMs = round1(tb.totalMs + e.totalMs);
            if (e.peakMs > tb.peakMs) tb.peakMs = round1(e.peakMs);
            tb.domNodes += e.domNodes;
            tb.activeHandles += activeHandleCount(e);
        }
    }

    const tweaks: TweakPageMetrics[] = [...accs.values()]
        .map((a) => {
            const tabs = [...a.tabs.values()].sort((x, y) => y.recentMs - x.recentMs || y.totalMs - x.totalMs || x.title.localeCompare(y.title));
            return {
                id: a.id,
                name: a.name,
                enabled: a.enabled,
                tabCount: a.tabs.size,
                frameCount: a.frames.size,
                worlds: [...a.worlds].sort(),
                totalMs: round1(a.totalMs),
                totalCalls: a.totalCalls,
                recentMs: round1(a.recentMs),
                recentCalls: a.recentCalls,
                peakMs: round1(a.peakMs),
                byKind: {
                    setup: round1(a.byKind.setup),
                    dom: round1(a.byKind.dom),
                    patch: round1(a.byKind.patch),
                    timer: round1(a.byKind.timer),
                    observer: round1(a.byKind.observer),
                },
                callsByKind: a.callsByKind,
                mounts: a.mounts,
                domNodes: a.domNodes,
                styles: a.styles,
                styleBytes: a.styleBytes,
                watchers: a.watchers,
                patches: a.patches,
                timeouts: a.timeouts,
                intervals: a.intervals,
                rafs: a.rafs,
                observers: a.observers,
                activeHandles: activeHandleCount(a),
                tabs,
            };
        })
        .sort((a, b) => b.recentMs - a.recentMs || b.totalMs - a.totalMs || b.domNodes - a.domNodes || a.name.localeCompare(b.name));

    return {
        collectedAt,
        tabCount: activeTabs.size,
        frameCount: activeFrames.size,
        tweaks,
    };
}

export async function collectPageMetrics(opts?: { tabId?: number }): Promise<PageMetricsReport> {
    const now = Date.now();
    const links = bridgeLinks(opts?.tabId).filter((l) => {
        const key = `${l.tabId}:${l.frameId}`;
        const until = slowUntil.get(key);
        if (until === undefined) return true;
        if (until > now) return false;
        slowUntil.delete(key);
        return true;
    });
    if (!links.length) {
        return { collectedAt: Date.now(), tabCount: 0, frameCount: 0, tweaks: [] };
    }
    const tabIds = new Set(links.map((l) => l.tabId));
    const ms: Record<string, number> = {};
    const timed = <T>(name: string, p: Promise<T>): Promise<T> => {
        const t = Date.now();
        return p.finally(() => (ms[name] = Date.now() - t));
    };
    const [frames, scripts, tabsById, dataFiles] = await Promise.all([
        timed("frames", Promise.all(links.map((l) => queryLink(l)))),
        timed("scripts", listScripts()),
        timed("tabs", tabMapFor(tabIds)),
        timed("dataFiles", ensureDataFiles().catch(() => [] as DataFile[])),
    ]);
    const t = Date.now();
    const report = aggregatePageMetrics(frames, scripts, tabsById, dataFiles);
    if (Date.now() - now >= 1000) {
        // a frame times out at 400 ms: a slow "frames" means late timers (a blocked event loop)
        const timedOut = links.filter((l) => (slowUntil.get(`${l.tabId}:${l.frameId}`) ?? 0) > now).length;
        dlogLevel(
            "perf",
            "debug",
            `getPageMetrics: ${links.length} frame(s) (${timedOut} timed out) ${ms.frames} ms, scripts ${ms.scripts} ms, tabs ${ms.tabs} ms, dataFiles ${ms.dataFiles} ms, aggregate ${Date.now() - t} ms`
        );
    }
    return report;
}

import { RouteIndex, isNetKind, type RouteMeta } from "../shared/route";
import type { Script } from "./engine/scriptStore";
import type { FolderSyncStatus } from "../shared/folderSync";

type NetRoute = { id: string; route: RouteMeta };
const netIndexes = new WeakMap<readonly Script[], RouteIndex<NetRoute>>();
const byIdCache = new WeakMap<readonly Script[], { len: number; map: Map<string, Script> }>();

/** the network routes of the enabled scripts (onPage code counts once it ran on the tab, not when its URL matches) */
function netRoutes(scripts: readonly Script[]): RouteIndex<NetRoute> {
    let index = netIndexes.get(scripts);
    if (!index) {
        const routes = scripts.flatMap((s) => (s.enabled && s.meta.active ? (s.meta.routes || []).filter((r) => isNetKind(r.kind)).map((route) => ({ id: s.id, route })) : []));
        netIndexes.set(scripts, (index = new RouteIndex(routes, (r) => r.route)));
    }
    return index;
}

function isLive(scripts: readonly Script[], id: string): boolean {
    let cached = byIdCache.get(scripts);
    if (!cached || cached.len !== scripts.length) {
        const map = new Map<string, Script>();
        for (const s of scripts) map.set(s.id, s);
        cached = { len: scripts.length, map };
        byIdCache.set(scripts, cached);
    }
    const s = cached.map.get(id);
    return !!s && s.enabled && s.meta.active;
}

/** Badge colors: scripts active and fine / some with warnings / some with errors. */
export const BADGE_OK = "#4ec9b0";
export const BADGE_WARN = "#cca700";
export const BADGE_ERROR = "#f14c4c";

export type ScriptProblem = "error" | "warning";

/** A saved folder is no longer being watched: the issue line the toolbar's tooltip shows. */
export function folderSyncIssue(sync: FolderSyncStatus): string | undefined {
    if (!sync.paused) return undefined;
    const folder = sync.path ? ` for "${sync.path}"` : "";
    return `Folder sync paused${folder}. Open the Editor and click Reconnect in Settings → Synced folder.`;
}

export interface ToolbarInput {
    /** the scripts active on the tab, and their problems */
    names: string[];
    problems: (ScriptProblem | undefined)[];
    /** what needs the user's attention, most urgent first (the tab's notice, user scripts off, folder sync…): one line each */
    notices: string[];
    /** every script with a problem, active here or not */
    scriptProblems: { name: string; problem: ScriptProblem }[];
    /** the accents of toasts waiting in other tabs, oldest first */
    waiting: string[];
}

export interface ToolbarLook {
    text: string;
    color: string;
    title: string;
    /** a notice: the icon shows a warning triangle */
    warn: boolean;
}

/** at most this many scripts with problems are named in the tooltip */
const MAX_PROBLEM_LINES = 5;

/**
 * The toolbar button for a tab: the badge (the active scripts' count, colored
 * by their problems; a dot for toasts waiting elsewhere), whether the icon
 * shows the warning triangle, and a tooltip that lists every issue first —
 * notices, then the scripts with errors or warnings — and then what's active.
 */
export function toolbarLook(i: ToolbarInput): ToolbarLook {
    const mark = (p: ScriptProblem | undefined) => (p === "error" ? "✖" : p === "warning" ? "⚠" : "•");
    const issues = [...i.notices.map((n) => `⚠ ${n}`)];
    const sorted = [...i.scriptProblems].sort((a, b) => (a.problem === b.problem ? 0 : a.problem === "error" ? -1 : 1));
    for (const p of sorted.slice(0, MAX_PROBLEM_LINES)) issues.push(`${mark(p.problem)} ${p.name} has ${p.problem === "error" ? "errors" : "warnings"}`);
    if (sorted.length > MAX_PROBLEM_LINES) issues.push(`  …and ${sorted.length - MAX_PROBLEM_LINES} more`);
    if (sorted.length) issues.push("  See Problems in the Editor.");
    const n = i.notices.length + sorted.length;
    const sections: string[] = [];
    if (n) sections.push([`TangiTweak — ${n} issue${n === 1 ? "" : "s"}`, ...issues].join("\n"));
    const active = i.names.length;
    if (active) {
        const head = n ? `${active} active script${active === 1 ? "" : "s"} here:` : `TangiTweak — ${active} active script${active === 1 ? "" : "s"}`;
        sections.push([head, ...i.names.map((name, k) => `${mark(i.problems[k])} ${name}`)].join("\n"));
    } else if (!n) sections.push("TangiTweak");
    let text = active ? String(active) : "";
    let color = i.problems.includes("error") ? BADGE_ERROR : i.problems.includes("warning") ? BADGE_WARN : BADGE_OK;
    // toasts waiting in other tabs: a dot after the count, in the newest one's color (the tab's own show in it)
    if (i.waiting.length) {
        const w = i.waiting.length;
        text += "•";
        color = i.waiting[w - 1];
        sections.push(`A toast is waiting in ${w === 1 ? "another tab" : `${w} other tabs`}.`);
    }
    return { text, color, title: sections.join("\n\n"), warn: i.notices.length > 0 };
}

/**
 * Per-tab set of the scripts active on a tab since its last page load:
 * enabled scripts with a network route matching one of its requests, or
 * whose onPage code actually ran there (an onPage script saved while the
 * page is open isn't counted until it runs on it). Scripts disabled (or
 * left without routes) since stop counting.
 */
export function createBadgeCounter(scripts: () => readonly Script[]) {
    const tabs = new Map<number, Set<string>>();
    const setOf = (tabId: number) => {
        let set = tabs.get(tabId);
        if (!set) tabs.set(tabId, (set = new Set()));
        return set;
    };
    return {
        /** Record the scripts with a network route matching the tab's request `url`; `newPage` starts the tab over. Returns the active count. */
        note(tabId: number, url: string | undefined, newPage = false): number {
            if (newPage) tabs.delete(tabId);
            if (!url || !/^https?:/i.test(url)) return newPage ? 0 : this.count(tabId);
            const matches = netRoutes(scripts()).match(url);
            if (matches.length) {
                const set = setOf(tabId);
                for (const { id } of matches) set.add(id);
            }
            return this.count(tabId);
        },
        /** The script's page code ran (or tried to) on the tab. Returns the active count. */
        ran(tabId: number, scriptId: string): number {
            if (isLive(scripts(), scriptId)) setOf(tabId).add(scriptId);
            return this.count(tabId);
        },
        /** Active count without recording anything. */
        count(tabId: number): number {
            return this.ids(tabId).length;
        },
        /** Ids of the scripts the count is made of (the popup marks them). */
        ids(tabId: number): string[] {
            const set = tabs.get(tabId);
            if (!set || !set.size) return [];
            const list = scripts();
            for (const id of set) if (!isLive(list, id)) set.delete(id);
            return [...set];
        },
        forget(tabId: number): void {
            tabs.delete(tabId);
        },
        /** For storage across MV3 service-worker restarts. */
        save(): Record<string, string[]> {
            return Object.fromEntries([...tabs].map(([t, set]) => [String(t), [...set]]));
        },
        /** Merges into what was recorded since the restart. */
        restore(data: unknown): void {
            if (!data || typeof data !== "object") return;
            for (const [t, ids] of Object.entries(data as Record<string, unknown>)) {
                if (!Array.isArray(ids)) continue;
                const set = setOf(Number(t));
                for (const id of ids) if (typeof id === "string") set.add(id);
            }
        },
    };
}

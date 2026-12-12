/**
 * Pure change-set planner for pipeline hot-reloads.
 *
 * Computes per-subsystem signatures from the analyzed script set and diffs
 * them against the previous applied state so each reload updates only the
 * subsystems and tabs whose inputs actually changed:
 * - `docSig` (code/UI/page routes) scopes hot-reloads to matching `urls`
 * - `pageNetSig` (`strategy: "page"` network route metadata) broadcasts globally
 *   only when route metadata or relative ordering changes (not on callback edits)
 */
import type { Script } from "./scriptStore";
import type { IsoScript, SiteScript } from "../userScripts";
import { siteScriptSig } from "../../shared/siteCode";
import type { UserScriptsStatus } from "../../shared/userScriptsStatus";
import { effectiveStrategy, hookCanSee, isNetKind, isShadowOverlay, isSiteRoute, pageWorld, routePatterns, type RouteMeta } from "../../shared/route";
import { ownsAny } from "./strategies/strategyScripts";

export interface PageScriptSig {
    /** page/overlay/isolated-route signature (scoped to `urls` unless `hasPane` is true) */
    docSig: string;
    /** page-strategy network route metadata shipped to every page regardless of URL */
    pageNetSig: string;
    /** true when this script has any page-strategy network routes (order matters across pages) */
    hasPageNet: boolean;
    /** true when this script has toast panes (affects every page on code/pane changes) */
    hasPane: boolean;
    /** URL patterns of this script's page/overlay routes */
    urls: string[];
    /** only runs in top frames (onOverlay / tweak.site) */
    topOnly: boolean;
}

export interface ReloadSignatures {
    rulesSig: string;
    siteRulesSig: string;
    userScriptsSig: string;
    isoSigs: Map<string, string>;
    pageGlobalSig: string;
    pageScripts: Map<string, PageScriptSig>;
    pageOrderIds: string[];
}

export interface ReloadDiff {
    isBoot: boolean;
    rulesChanged: boolean;
    siteRulesChanged: boolean;
    userScriptsChanged: boolean;
    changedIsoIds: Set<string>;
    pageFacingChanged: boolean;
    /** a page-facing script went away (turned off, deleted, or no longer page-facing): its page code must stop */
    stopped: boolean;
    broadcastAll: boolean;
    allFrames: boolean;
    affectedPatterns: string[];
}

export function computeReloadSignatures(input: {
    scripts: Script[];
    graphSigs: Map<string, string>;
    isoScripts: IsoScript[];
    site: SiteScript[] | null;
    usStatus: UserScriptsStatus;
    debuggerOverlays: boolean;
    textTypes: readonly string[];
}): ReloadSignatures {
    const { scripts, graphSigs, isoScripts, site, usStatus, debuggerOverlays, textTypes } = input;
    const rulesSig = JSON.stringify(
        scripts
            .filter((s) => s.enabled && s.meta.active && ownsAny(s, "rules"))
            .map((s) => [s.id, s.meta.name, graphSigs.get(s.id), s.layers ?? null])
    );
    const siteRulesSig = JSON.stringify(
        scripts
            .filter((s) => s.enabled && s.meta.active)
            .map((s) => [s.id, s.meta.name, (s.meta.routes || []).filter(isSiteRoute)])
            .filter(([, , rs]) => (rs as RouteMeta[]).length > 0)
    );
    // the onSite units by key, not their code: the code made this signature (held between builds) ~18 MB
    const userScriptsSig = JSON.stringify([usStatus, debuggerOverlays, isoScripts, site && site.map((s) => [s.id, s.routes, siteScriptSig(s)])]);
    const isoSigs = new Map<string, string>();
    for (const iso of isoScripts) isoSigs.set(iso.id, JSON.stringify([iso.routes, graphSigs.get(iso.id), debuggerOverlays]));
    const pageGlobalSig = JSON.stringify([textTypes, debuggerOverlays, usStatus]);
    const pageScripts = new Map<string, PageScriptSig>();
    const pageOrderIds: string[] = [];

    for (const s of scripts) {
        if (!s.enabled || !s.meta.active) continue;
        const rs = s.meta.routes || [];
        const hasMain = rs.some((r) => r.kind === "onDocument" && pageWorld(r) !== "isolated");
        const hasOverlay = rs.some((r) => (r.kind === "onOverlay" && !isShadowOverlay(r, debuggerOverlays)) || isSiteRoute(r));
        const pageNetRoutes = rs.filter((r) => isNetKind(r.kind) && r.kind !== "onResponseHeaders" && effectiveStrategy(r) === "page" && hookCanSee(r));
        const hasPageNet = pageNetRoutes.length > 0;
        const hasPane = !!(s.meta.toast?.panes?.length);
        const isoRoutes = rs.filter((r) => (r.kind === "onDocument" && pageWorld(r) === "isolated") || isShadowOverlay(r, debuggerOverlays));
        if (!hasMain && !hasOverlay && !hasPageNet && !hasPane && !isoRoutes.length) continue;
        const docRoutes = rs.filter((r) => !isNetKind(r.kind));
        const docSig =
            hasMain || hasOverlay || hasPane
                ? JSON.stringify([s.meta.name, graphSigs.get(s.id), s.layers ?? null, docRoutes, s.meta.toast?.panes ?? null])
                : isoRoutes.length
                  ? JSON.stringify([s.meta.name, isoRoutes])
                  : "";
        const pageNetSig = JSON.stringify(pageNetRoutes);
        const urls = docRoutes.flatMap((r) => routePatterns(r.url));
        const topOnly = !hasPane && !rs.some((r) => r.kind === "onDocument");
        pageScripts.set(s.id, { docSig, pageNetSig, hasPageNet, hasPane, urls, topOnly });
        pageOrderIds.push(s.id);
    }

    return { rulesSig, siteRulesSig, userScriptsSig, isoSigs, pageGlobalSig, pageScripts, pageOrderIds };
}

export function planReloadDiff(prev: ReloadSignatures | null, next: ReloadSignatures): ReloadDiff {
    const changedIsoIds = new Set<string>();
    for (const [id, sig] of next.isoSigs) if (!prev || prev.isoSigs.get(id) !== sig) changedIsoIds.add(id);
    if (prev) for (const id of prev.isoSigs.keys()) if (!next.isoSigs.has(id)) changedIsoIds.add(id);

    const isBoot = !prev;
    const rulesChanged = isBoot || next.rulesSig !== prev.rulesSig;
    const siteRulesChanged = isBoot || next.siteRulesSig !== prev.siteRulesSig;
    const userScriptsChanged = isBoot || next.userScriptsSig !== prev.userScriptsSig;
    let broadcastAll = !isBoot && next.pageGlobalSig !== prev.pageGlobalSig;
    let allFrames = broadcastAll;
    const affectedPatternSet = new Set<string>();
    let pageFacingChanged = isBoot || broadcastAll;

    if (!isBoot) {
        // Only flag scripts whose relative order among surviving scripts actually changed
        // (adding/removing/toggling an unrelated script must not shift broad scripts below it).
        const prevCommon = prev.pageOrderIds.filter((id) => next.pageScripts.has(id));
        const nextCommon = next.pageOrderIds.filter((id) => prev.pageScripts.has(id));
        const reorderedIds = new Set<string>();
        for (let i = 0; i < prevCommon.length; i++) {
            if (prevCommon[i] !== nextCommon[i]) {
                reorderedIds.add(prevCommon[i]);
                reorderedIds.add(nextCommon[i]);
            }
        }
        const ids = new Set([...prev.pageScripts.keys(), ...next.pageScripts.keys()]);
        for (const id of ids) {
            const before = prev.pageScripts.get(id);
            const after = next.pageScripts.get(id);
            const reordered = reorderedIds.has(id);
            const pageNetChanged =
                (before?.pageNetSig ?? "[]") !== (after?.pageNetSig ?? "[]") ||
                (reordered && (!!before?.hasPageNet || !!after?.hasPageNet));
            const docChanged =
                (before?.docSig ?? "") !== (after?.docSig ?? "") ||
                (reordered && !!(before?.docSig || after?.docSig));
            if (!pageNetChanged && !docChanged) continue;
            pageFacingChanged = true;
            if (pageNetChanged) {
                broadcastAll = true;
                allFrames = true;
            }
            if (docChanged) {
                for (const entry of [before, after]) {
                    if (!entry) continue;
                    if (entry.hasPane) {
                        broadcastAll = true;
                        allFrames = true;
                    }
                    if (!entry.topOnly) allFrames = true;
                    for (const u of entry.urls) affectedPatternSet.add(u);
                }
            }
        }
    }

    return {
        isBoot,
        rulesChanged,
        siteRulesChanged,
        userScriptsChanged,
        changedIsoIds,
        pageFacingChanged,
        stopped: !!prev && [...prev.pageScripts.keys()].some((id) => !next.pageScripts.has(id)),
        broadcastAll,
        allFrames,
        affectedPatterns: [...affectedPatternSet],
    };
}

/**
 * Wires the strategies into chrome.webRequest and background messaging.
 * This is the single place that touches the blocking webRequest APIs
 * (Firefox); everything browser-specific below it lives in strategies/.
 */
import { beginBusy } from "./busy";
import type { InterceptionStrategy } from "./strategies/types";
import type { PageStrategy } from "./strategies/pageStrategy";
import type { DebuggerStrategy } from "./strategies/debuggerStrategy";
import type { HelperStrategy } from "./strategies/helperStrategy";
import type { RulesStrategy } from "./strategies/rulesStrategy";
import { IS_FIREFOX, onHelperActiveChange, helperActive, strategyUnavailable } from "./strategies/helperState";
import type { HeaderChanges } from "./strategies/types";
import type { Script } from "./scriptStore";
import {
    listScripts, getScript, onScriptsChanged, saveScript, saveScriptChecked, deleteScript, setEnabled, newId, scriptStorageGet, scriptStorageSet, loadAllParamValues, getParamValues, setParamValue, setParamFromCode, loadScriptLayers, setScriptLayer,
    listDataFiles, getDataFile, saveDataFile, saveDataFileChecked, deleteDataFile, listFolders, createFolder, renameFolder, deleteFolder,
} from "./scriptStore";
import { dataFilesSnapshot, ensureDataFiles, loadDataFiles } from "./dataFiles";
import { analyzePackage, applyPending, checkPackages, dismissPending, forgetPackage, installPackage, listPackages, offerPackage, rollbackPackage, setAutoUpdate, upgradePackage } from "./packages";
import { resolveWorkspaceIcons } from "../../shared/packageModel";
import { bundleOf, dataReader, scriptRoles } from "../../shared/tweakBundle";
import { layerOf } from "../../shared/packageMetadata";
import { loadPackages, packagesSig, packagesSnapshot, requestPackages } from "./packageImports";
import { dlog, dlogLevel, logger, senderTags } from "../../shared/debugLog";
import { isThenable, moduleSideEffectProblems, rulesProblems, siteProblems, toastEveryProblems } from "../../shared/compile";
import "../../shared/transpile";
import { log, noteRan, getScriptErrors, getScriptTypeErrors, getScriptRuleErrors, getScriptRouteWarnings, getScriptStoreWarnings, setScriptRouteWarnings, bodyObservedSince, bodySkipSince, noteBodySkip } from "./logs";
import { bypassed } from "./bypass";
import { prepareStores, storeOwner } from "./stores";
import { missedLine } from "../../shared/netTypes";
import { binaryOptedOut, debuggerMissedLine, frameHasHook as pingHook, isLoopbackUrl, missedReason, missedWhat, routeProblem, MISSED_SKIP_TYPES } from "../../shared/missedTap";
import { perf } from "../perfMonitor";
import { resolveParamValues } from "../../shared/scriptDef";
import { autoLayerLabel, isLayer } from "../../shared/route";
import { effectiveStrategy, indexRoutes, isDebuggerSafeOverlay, isNetKind, isShadowOverlay, isSiteRoute, pageWorld, routeLabel, routeMatches, routeMayMatch, takesBinary, type RouteMeta, type Strategy } from "../../shared/route";
import { originMatchAny } from "../../shared/matcher";
import { SiteRulesManager } from "./siteRules";
import { analyzeScripts, type Analyzed } from "../compileHost";
import { scriptGraph, type ScriptGraph } from "../../shared/moduleGraph";
import { withScriptSwitch, type ScriptSwitches } from "../../shared/tweakData";
import { ownsAny } from "./strategies/strategyScripts";
import { recordNetBody } from "../network";
import { netRouteRefs, reportSkipped, setSkipRoutes, stackFor } from "./skipped";
import { correlator } from "./requestCorrelator";
import { overlapHints, winnerOf } from "../../shared/precedence";
import { targetsWebSocket, WS_BLIND, wsUnseen } from "../../shared/websocketLimits";
import { isTabScope } from "../../shared/storeOps";
import { DEBUGGER_OVERLAYS_KEY, TEXT_TYPES_KEY } from "../../shared/settingsJson";
import { getTextTypes, setTextTypes } from "../../shared/bodyKind";
import { packBytes, unpackBytes } from "../../shared/bytesPack";
import type { RequestBody } from "../../shared/requestBody";
import { bridgeLinks, hasBridgeLink, pushBundleUpdate, type BridgeLink } from "./bridgePorts";
import { importFiles } from "./importFiles";
import { installPages } from "./pages";
import { pushIsoUpdate, pushPreviewUpdate, revalidateOverlayLinks, setupOverlayLinks, type IsoRun } from "./overlayLinks";
import { canRunPanes, onUserScriptsStatus, runSiteUnits, syncUserScripts, userScriptsStatus, type IsoScript } from "../userScripts";
import { debuggerFriendly, debuggerOverlaysProblem, debuggerPanesProblem, userScriptsProblem, type UserScriptsStatus } from "../../shared/userScriptsStatus";
import { contentHash } from "../../shared/folderSync";
import { STORAGE_KEYS } from "../storageRegistry";
import { reactChunkSource } from "../reactChunk";
import { createSchedules } from "./schedules";
import { sandboxRunner } from "./scheduleRunners";
import { clearToastHistory, dismissToasts, getToastPrefs, muteToasts, restyleToasts, setToastPrefs, showToast, startToastCenter, toastHistory } from "./toastCenter";
import { buildHookBundle, buildIsoRuns, bundleSiteUnits, frameBundle, makeBundleSnapshot, scriptLayersOf, siteScripts, withAnalyzedMeta, type BundleSnapshot, type HookBundleResult } from "./bundleSnapshot";
import { reconcileFrameUnits } from "./frameReconciler";
import { computeReloadSignatures, planReloadDiff, type ReloadSignatures } from "./reloadPlanner";
import { bundleModes, installBundleModes, loadBundleModes, observeSite, onBundleModesChanged } from "./bundleMode";

export { bundleSiteUnits, siteScripts };

const FILTER: chrome.webRequest.RequestFilter = { urls: ["<all_urls>"] };

/** an enabled script's body-handler route — checked by the "never ran" warning */
interface BodyWatch {
    id: string;
    name: string;
    route: RouteMeta;
    strategy: Strategy;
}
const MISSED_DELAY_MS = 1500;
/** the helper usually connects within this after a (service-worker) start */
const HELPER_GRACE_MS = 5000;

/** the page strategy's ctx.requestBody (the bridge packs bytes; anything else → undefined) */
function pageRequestBody(msg: any): RequestBody | undefined {
    const b = unpackBytes(msg?.requestBody);
    return typeof b === "string" || b instanceof Uint8Array ? b : undefined;
}

/** settings.debuggerFriendlyOverlays: every onOverlay (and toast pane) in a closed shadow root (loaded with textTypes) */
let debuggerOverlays = false;

/** settings.textTypes → bodyKind.ts, and debuggerFriendlyOverlays (every reload and hook bundle) */
function loadTextTypes(): Promise<void> {
    return new Promise((resolve) => {
        try {
            chrome.storage.local.get([TEXT_TYPES_KEY, DEBUGGER_OVERLAYS_KEY], (g: any) => {
                void (chrome.runtime as any).lastError;
                setTextTypes(g?.[TEXT_TYPES_KEY]);
                debuggerOverlays = g?.[DEBUGGER_OVERLAYS_KEY] === true;
                resolve();
            });
        } catch {
            resolve();
        }
    });
}

/** what "Debugger-friendly overlays" moves into closed shadow roots here: every non-site onOverlay, and toast panes */
async function debuggerFriendlyHere(): Promise<{ overlays: boolean; panes: boolean }> {
    return debuggerFriendly(debuggerOverlays, await userScriptsStatus(), canRunPanes());
}

/** the last applied reload's signatures (a pipeline's `prevReload`), sized by Settings → Storage & memory */
let appliedSignatures: ReloadSignatures | null = null;
export const reloadSignatures = (): ReloadSignatures | null => appliedSignatures;

export interface Pipeline {
    reload(): Promise<void>;
    needsTabReload(tabId: number): boolean;
    ready: Promise<void>;
    pageStrategy: PageStrategy;
    cdp: DebuggerStrategy;
    dispose(): void;
}

export function createPipeline(
    extensionStrategy: InterceptionStrategy & { reload(s: Script[], paramValues?: { [scriptId: string]: Record<string, any> }): void; matchingNames?(url: string): string[] },
    pageStrategy: PageStrategy,
    cdp: DebuggerStrategy,
    helperStrategy: HelperStrategy,
    rulesStrategy: RulesStrategy,
    updateTabBadge?: (tabId: number, url: string | undefined) => Promise<void>,
    noteRequestForBadge?: (tabId: number, url: string, newPage?: boolean) => number
): Pipeline {
    const tabUrls = new Map<number, string>();
    const siteRules = new SiteRulesManager();
    const onSiteTabRemoved = (tabId: number) => siteRules.forgetTab(tabId);
    chrome.tabs?.onRemoved?.addListener(onSiteTabRemoved);

    // ---- tab URL tracking ----
    /** `${tabId}|${url}` page loads re-issued through the debugger */
    const renavigated = new Set<string>();
    if ((chrome as any).webNavigation) {
        // the page request usually leaves while the debugger is still
        // attaching; remember it so a missed GET can be re-issued
        const mainFrameSeen = new Map<number, { url: string; method: string }>();
        chrome.webRequest?.onBeforeRequest?.addListener(
            (d) => {
                if (d.type === "main_frame" && d.tabId >= 0) mainFrameSeen.set(d.tabId, { url: d.url, method: d.method });
            },
            { urls: ["<all_urls>"], types: ["main_frame"] }
        );
        // debugger strategy: attach BEFORE the navigation's subresources
        // load (webNavigation also wakes an idle service worker)
        chrome.webNavigation.onBeforeNavigate.addListener((d) => {
            if (d.frameId !== 0) return;
            const wasAttached = cdp.isTabAttached(d.tabId);
            void cdp.syncTab(d.tabId, d.url).then(async () => {
                if (wasAttached || !cdp.isTabAttached(d.tabId) || !cdp.debuggerScriptsFor(d.url).length) return;
                // let in-flight requestPaused / onBeforeRequest events land
                await new Promise((r) => setTimeout(r, 60));
                const seen = mainFrameSeen.get(d.tabId);
                if (!seen || seen.url !== d.url || cdp.wasPaused(d.tabId, d.url)) return;
                const key = `${d.tabId}|${d.url}`;
                // GET only: re-sending a form POST could repeat its side effect
                if (seen.method !== "GET" || renavigated.has(key)) return;
                renavigated.add(key);
                setTimeout(() => renavigated.delete(key), 10000);
                if (await cdp.renavigate(d.tabId, d.url)) {
                    log(`[debugger] page load ${d.url} left before the debugger attached — re-loaded it through the debugger so it is intercepted`, { tabId: d.tabId });
                }
            });
        });
        chrome.tabs.onRemoved.addListener((tabId) => mainFrameSeen.delete(tabId));
    }
    // ---- "onResponseBody never ran" ----
    // A body handler can silently not run: Chromium's webRequest can't read
    // bodies and the hook only sees page fetch/XHR, a cached load skips the
    // debugger, the helper is down… Once a matching request completes, warn
    // (attributed to the script) when none of its body handlers ran for it.
    let bodyWatch: BodyWatch[] = [];
    let bodyWatchIndex = indexRoutes(bodyWatch, (w) => w.route);
    /** debugger/page routes aimed at WebSockets: those strategies never see the handshake */
    let wsBlind: BodyWatch[] = [];
    const wsWarned = new Set<string>();
    /** requestId → start time, only for requests a watched script matches */
    const watchedStarts = new Map<string, number>();
    /** `${tabId}|${url}` loads the debugger strategy warning below already reported */
    const cdpWarned = new Set<string>();
    const frameHasHook = (tabId: number, frameId?: number) => pingHook(chrome.tabs, () => chrome.runtime.lastError, tabId, frameId);
    const extOrigin = chrome.runtime.getURL("");
    const watchedFor = (url: string, method?: string, type?: string) => bodyWatchIndex.match(url, method, type);
    const ownRequest = (d: any) => d.url.startsWith(extOrigin) || (d.initiator || d.originUrl || "").startsWith(extOrigin.replace(/\/$/, ""));
    // webRequest requestIds for the strategies' log lines, Network rows and the check below
    correlator.attach(chrome.webRequest);
    if (chrome.webRequest?.onBeforeRequest) {
        chrome.webRequest.onBeforeRequest.addListener(
            (d) => {
                perf.webRequest();
                // badge: a main-frame navigation starts the tab's active-script set
                // over, then every request (page + resources) accumulates matches
                if (d.tabId >= 0 && d.type === "main_frame") {
                    noteRequestForBadge?.(d.tabId, d.url, true);
                    void updateTabBadge?.(d.tabId, d.url);
                } else if (d.tabId >= 0) noteRequestForBadge?.(d.tabId, d.url);
                if (d.type === "websocket" && wsBlind.length) {
                    for (const w of wsBlind) {
                        const key = `${w.id}|${w.route.kind}|${w.route.index}|${d.url}`;
                        if (wsWarned.has(key) || !routeMatches(w.route, d.url, d.method, d.type)) continue;
                        wsWarned.add(key);
                        if (wsWarned.size > 200) wsWarned.delete(wsWarned.values().next().value!);
                        log(wsUnseen(w.name, routeLabel(w.route), w.strategy, d.url), { tabId: d.tabId, level: "warn", scriptId: w.id, kind: "missed", url: d.url, requestId: d.requestId });
                    }
                }
                if (d.tabId < 0 || MISSED_SKIP_TYPES.has(d.type) || !bodyWatch.length || !watchedFor(d.url, d.method, d.type).length) return;
                watchedStarts.set(d.requestId, d.timeStamp);
                if (watchedStarts.size > 500) watchedStarts.delete(watchedStarts.keys().next().value!);
            },
            { urls: ["<all_urls>"] }
        );
        chrome.webRequest.onErrorOccurred?.addListener((d) => void watchedStarts.delete(d.requestId), { urls: ["<all_urls>"] });
    }
    function checkMissed(d: chrome.webRequest.WebResponseCacheDetails): void {
        const start = watchedStarts.get(d.requestId);
        if (start === undefined) return;
        watchedStarts.delete(d.requestId);
        if (ownRequest(d)) return;
        // page onRequest routes: only the page's fetch/XHR (a matching document load isn't a miss)
        const routes = watchedFor(d.url, (d as any).method, d.type).filter((w) => w.route.kind !== "onRequest" || d.type === "xmlhttprequest");
        if (!routes.length) return;
        setTimeout(async () => {
            // per request: a same-URL request's skip/tap isn't this one's
            const bodySkip = bodySkipSince(d.url, start - 250, d.requestId);
            // the hook took it: the page may simply never read the body (unless it skipped a binary one)
            if (pageStrategy.isClaimed(d.url) && bodySkip?.strategy !== "page") return;
            const hookLoaded = d.type === "xmlhttprequest" && routes.some((w) => w.strategy === "page") ? await frameHasHook(d.tabId, d.frameId) : undefined;
            const done = new Set<string>();
            const helperStatus = helperStrategy.status();
            for (const first of routes) {
                if (done.has(first.id)) continue;
                done.add(first.id);
                if (bodyObservedSince(first.id, d.url, start - 250, d.requestId)) continue;
                const own = routes.filter((r) => r.id === first.id);
                // `binary: false` on every matching route: text only, by choice
                if (binaryOptedOut(bodySkip, first.strategy, own.map((r) => r.route.binary))) continue;
                // a skipped binary body: name the route that wanted it
                const binaryRoute = bodySkip?.why === "binary" ? own.find((r) => r.strategy === bodySkip.strategy && takesBinary(r.route)) : undefined;
                const w = binaryRoute ?? first;
                const reason = missedReason({
                    takesBinary: !!binaryRoute,
                    helperOutdated: helperStatus.outdated ? helperStatus.version : undefined,
                    strategy: w.strategy,
                    type: d.type,
                    firefox: IS_FIREFOX,
                    fromCache: !!d.fromCache,
                    helperActive: helperActive(),
                    cdpWarned: cdpWarned.has(`${d.tabId}|${d.url}`),
                    hookLoaded,
                    loopback: isLoopbackUrl(d.url),
                    bodySkip,
                });
                if (!reason) continue;
                log(missedLine(w.name, routeLabel(w.route), d.url, missedWhat(d.type), reason), { tabId: d.tabId, level: "warn", scriptId: w.id, kind: "missed", url: d.url, requestId: d.requestId });
            }
        }, MISSED_DELAY_MS);
    }

    // ---- up-front: handlers that can't run where they are (Problems view, not the Log) ----
    let helperTimer: ReturnType<typeof setTimeout> | undefined;
    /** the current route warnings (Problems view): scriptId → "<handler>: <why>", one per handler */
    let routeNow = new Map<string, string[]>();
    /** helper-down warnings, once their grace period has passed: scriptId → one per handler */
    let helperNow = new Map<string, string[]>();
    /** open frames whose onSite update needs a page reload to run: scriptId → set of "tabId:frameId" */
    const siteReload = new Map<string, Set<string>>();
    /** each active onSite script's display name and first onSite route label */
    let siteRouteInfo = new Map<string, { name: string; label: string }>();
    function publishRouteWarnings(): void {
        const all = new Map<string, string[]>();
        for (const [id, w] of routeNow) all.set(id, [...w]);
        for (const [id, w] of helperNow) all.set(id, [...(all.get(id) || []), ...w]);
        for (const [id, frames] of siteReload) {
            if (!frames.size) continue;
            const label = siteRouteInfo.get(id)?.label ?? "onSite";
            all.set(id, [...(all.get(id) || []), `${label}: reload the page to run the updated code`]);
        }
        void setScriptRouteWarnings(all);
    }
    function clearSiteReloadTab(tabId: number): void {
        const prefix = `${tabId}:`;
        let changed = false;
        for (const [id, frames] of siteReload) {
            for (const f of frames) {
                if (f.startsWith(prefix)) {
                    frames.delete(f);
                    changed = true;
                }
            }
            if (!frames.size) siteReload.delete(id);
        }
        if (changed) publishRouteWarnings();
    }
    function setFrameSiteReload(tabId: number, frameId: number, scriptIds: string[]): void {
        const frame = `${tabId}:${frameId}`;
        const want = new Set(scriptIds);
        let changed = false;
        for (const [id, frames] of siteReload) {
            if (!want.has(id) && frames.delete(frame)) {
                if (!frames.size) siteReload.delete(id);
                changed = true;
            }
        }
        for (const id of want) {
            let frames = siteReload.get(id);
            const first = !frames || frames.size === 0;
            if (!frames) siteReload.set(id, (frames = new Set()));
            if (!frames.has(frame)) {
                frames.add(frame);
                changed = true;
                if (first) {
                    const name = siteRouteInfo.get(id)?.name ?? toastScripts.get(id)?.meta.name ?? id;
                    log(`[${name}] onSite update needs a page reload to run the new code`, { tabId, level: "warn", scriptId: id });
                }
            }
        }
        if (changed) publishRouteWarnings();
    }
    function warnRoutes(scripts: Script[], userScripts: UserScriptsStatus = "ok"): void {
        const problems: { id: string; msg: string }[] = [];
        const helperDown: { id: string; name: string; labels: string[] }[] = [];
        const nextSiteInfo = new Map<string, { name: string; label: string }>();
        const roles = scriptRoles(scripts, dataFilesSnapshot());
        const enabledByName = new Map(scripts.map((s) => [s.meta.name.toLowerCase(), s.enabled]));
        for (const s of scripts) {
            const role = roles.get(s.id);
            if (role?.role === "module" && (!role.entry || enabledByName.get(role.entry.toLowerCase()) !== false)) {
                for (const msg of moduleSideEffectProblems(s.code)) problems.push({ id: s.id, msg });
            }
            if (!s.enabled) continue;
            if (!s.meta.active) continue;
            const down: string[] = [];
            for (const msg of siteProblems(s.code, s.meta.routes || [])) problems.push({ id: s.id, msg });
            for (const msg of rulesProblems(s.code, s.meta.routes || [])) problems.push({ id: s.id, msg });
            for (const msg of toastEveryProblems(s.code, s.meta)) problems.push({ id: s.id, msg });
            // Chrome: "Debugger-friendly overlays" can't draw its toast panes in the page (a warning, they still draw in their iframe)
            if (debuggerOverlays && s.meta.toast?.panes?.length && !debuggerFriendly(true, userScripts, canRunPanes()).panes) {
                const at = /\.\s*toastPane\s*\(/.exec(s.code);
                const line = at ? `line ${s.code.slice(0, at.index).split("\n").length} (warning): ` : "";
                problems.push({ id: s.id, msg: line + debuggerPanesProblem(userScripts, chrome.runtime.id) });
            }
            for (const r of s.meta.routes || []) {
                if (r.kind === "onDocument" && pageWorld(r) !== "isolated" && !nextSiteInfo.has(s.id)) nextSiteInfo.set(s.id, { name: s.meta.name, label: routeLabel(r) });
                // onPage, onSite and debuggerSafe onOverlay code need chrome.userScripts (an error, see problems.ts)
                if (userScripts !== "ok" && (r.kind === "onDocument" || isDebuggerSafeOverlay(r))) problems.push({ id: s.id, msg: userScriptsProblem(routeLabel(r), userScripts, chrome.runtime.id) });
                // the "Debugger-friendly overlays" setting can't move it into the page: it stays in its iframe (a warning, it still runs)
                else if (userScripts !== "ok" && isShadowOverlay(r, debuggerOverlays)) problems.push({ id: s.id, msg: debuggerOverlaysProblem(routeLabel(r), userScripts, chrome.runtime.id) });
                if (!isNetKind(r.kind)) continue;
                const strategy = effectiveStrategy(r);
                const msg = routeProblem({ kind: r.kind, strategy, resourceTypes: r.resourceTypes }, { firefox: IS_FIREFOX });
                // one warning per handler: each points at its own line
                if (msg) problems.push({ id: s.id, msg: `${routeLabel(r)}: ${msg}` });
                else if (strategy === "helper" && strategyUnavailable("helper")) down.push(routeLabel(r));
            }
            if (down.length) helperDown.push({ id: s.id, name: s.meta.name, labels: down });
        }
        for (const [id, hints] of overlapHints(netRouteRefs(scripts))) for (const msg of hints) problems.push({ id, msg });
        routeNow = new Map();
        for (const p of problems) routeNow.set(p.id, [...(routeNow.get(p.id) || []), p.msg]);
        if (helperTimer) clearTimeout(helperTimer);
        const stillDown = new Set(helperDown.map((h) => h.id));
        helperNow = new Map([...helperNow].filter(([id]) => stillDown.has(id)));
        siteRouteInfo = nextSiteInfo;
        for (const id of [...siteReload.keys()]) if (!siteRouteInfo.has(id)) siteReload.delete(id);
        publishRouteWarnings();
        if (!helperDown.length) return;
        // the helper may only now be (re)starting: give every reload a grace
        // period, and keep waiting while it is still connecting
        const check = (): void => {
            helperTimer = undefined;
            if (helperActive()) return;
            const st = helperStrategy.status();
            if (st.state === "connecting" || (st.state === "ready" && !st.routing?.reason)) {
                helperTimer = setTimeout(check, HELPER_GRACE_MS);
                return;
            }
            const why = `strategy "helper" — ${strategyUnavailable("helper")}; these handlers don't run until it is`;
            for (const h of helperDown) helperNow.set(h.id, h.labels.map((l) => `${l}: ${why}`));
            publishRouteWarnings();
        };
        helperTimer = setTimeout(check, HELPER_GRACE_MS);
    }

    function refreshBodyWatch(scripts: Script[]): void {
        const next: BodyWatch[] = [];
        const blind: BodyWatch[] = [];
        for (const s of scripts) {
            if (!s.enabled || !s.meta.active) continue;
            for (const r of s.meta.routes || []) {
                const strategy = effectiveStrategy(r);
                if (isNetKind(r.kind) && WS_BLIND.has(strategy) && targetsWebSocket(r)) blind.push({ id: s.id, name: s.meta.name, route: r, strategy });
                // onRequest: only "page" routes — the hook claims every request it handles, so an unclaimed one in a hook-less tab was missed
                if (r.kind === "onResponseBody" || (r.kind === "onRequest" && strategy === "page")) next.push({ id: s.id, name: s.meta.name, route: r, strategy });
            }
        }
        bodyWatch = next;
        bodyWatchIndex = indexRoutes(next, (w) => w.route);
        wsBlind = blind;
    }

    if (chrome.webRequest?.onCompleted) {
        chrome.webRequest.onCompleted.addListener((d) => checkMissed(d), { urls: ["<all_urls>"] });
        // observe-only: a debugger strategy load that left before the tab's
        // debugger attached is NOT intercepted — say so instead of failing
        // silently. Typical: the page itself after a cold service-worker
        // start or a very fast navigation.
        const neverPaused = new Set(["xmlhttprequest", "websocket", "ping", "csp_report", "webbundle", "webtransport"]);
        chrome.webRequest.onCompleted.addListener(
            (d) => {
                if (d.tabId < 0 || neverPaused.has(d.type)) return;
                const names = cdp.debuggerScriptsFor(d.url);
                if (!names.length) return;
                // any pause (request or response stage) precedes completion
                setTimeout(() => {
                    if (cdp.wasPaused(d.tabId, d.url) || renavigated.has(`${d.tabId}|${d.url}`)) return;
                    const what = d.type === "main_frame" ? "page load" : d.type;
                    cdpWarned.add(`${d.tabId}|${d.url}`);
                    setTimeout(() => cdpWarned.delete(`${d.tabId}|${d.url}`), 10000);
                    log(debuggerMissedLine(what, d.url, names, d.fromCache), { tabId: d.tabId, level: "warn" });
                }, 300);
            },
            { urls: ["<all_urls>"] }
        );
    }
    chrome.tabs.onUpdated.addListener((tabId, info) => {
        if (info.status === "loading") clearSiteReloadTab(tabId);
        if (info.url) {
            tabUrls.set(tabId, info.url);
            void cdp.syncTab(tabId, info.url);
        }
    });
    chrome.tabs.onRemoved.addListener((tabId) => {
        tabUrls.delete(tabId);
        clearSiteReloadTab(tabId);
        pageStrategy.forgetTab(tabId);
        cdp.forgetTab(tabId);
        helperStrategy.forgetTab(tabId);
    });

    function tabUrlFor(tabId: number, requestUrl: string): string | null {
        if (tabId === -1) return requestUrl;
        return tabUrls.get(tabId) || null;
    }

    function applyHeaderChanges(
        headers: { name: string; value?: string }[],
        changes: HeaderChanges
    ): { name: string; value?: string }[] {
        // normalize set keys case-insensitively, preserving original casing
        // for headers that end up appended
        const setMap = new Map<string, { name: string; value: string }>();
        for (const [name, value] of Object.entries(changes.set || {})) {
            setMap.set(name.toLowerCase(), { name, value });
        }
        const removeSet = new Set([...(changes.remove || []).map((n) => n.toLowerCase()), ...setMap.keys()]);
        const out: { name: string; value?: string }[] = [];
        for (const h of headers) {
            const lower = h.name.toLowerCase();
            if (removeSet.has(lower)) {
                const replacement = setMap.get(lower);
                if (replacement) {
                    out.push({ name: h.name, value: replacement.value });
                    setMap.delete(lower);
                }
                continue;
            }
            out.push(h);
        }
        for (const replacement of setMap.values()) {
            out.push({ name: replacement.name, value: replacement.value });
        }
        return out;
    }

    // ---- webRequest wiring ----
    /** requestId → first URL of requests a extension-strategy script matched (diagnostics) */
    const traced = new Map<string, { url: string; tabId: number; at: number }>();
    const onBeforeRequest = (details: any) => {
        if (bypassed(details, `wr:${details.requestId}`)) return {};
        const tabUrl = tabUrlFor(details.tabId, details.url);
        logger("pipeline", { tabId: details.tabId, frameId: details.frameId, requestId: details.requestId, url: details.url }).debug("onBeforeRequest", { type: details.type });

        // let the CDP strategy ensure attachment for main frames
        if (details.type === "main_frame" && tabUrl !== null) {
            void cdp.ensureAttached(details.tabId, details.url);
        }
        // workers/service-workers can't host the hook — sweep their
        // targets so respond-with-status works for worker fetches too
        if (details.type === "main_frame" && cdp.hasOwners()) {
            void cdp.ensureWorkerAttached(details.url);
        }

        const disposition = extensionStrategy.handleBeforeRequest(details, tabUrl);
        if (!traced.has(details.requestId) && extensionStrategy.matchingNames?.(details.url).length) {
            traced.set(details.requestId, { url: details.url, tabId: details.tabId, at: Date.now() });
            if (traced.size > 500) traced.delete(traced.keys().next().value as string);
        }

        // Firefox: blocking listeners accept promises — pass straight through
        if (isThenable(disposition)) {
            return disposition.then((d: any) => this2.applyDisposition(d, details));
        }

        // a cdp-owned route matches — make sure the debugger is on this tab
        return this2.applyDisposition(disposition.kind === "allow" && cdp.needs(details) ? { kind: "needsCdp" } : disposition, details);
    };

    const this2 = {
        applyDisposition,
    };

    function applyDisposition(disposition: any, details: any): any {
        switch (disposition.kind) {
            case "redirect": {
                log(`redirected ${details.url} → ${disposition.url}`, { tabId: details.tabId });
                return { redirectUrl: disposition.url };
            }
            case "cancel": {
                log(`blocked ${details.url}`, { tabId: details.tabId });
                return { cancel: true };
            }
            case "needsCdp": {
                logger("pipeline", { tabId: details.tabId, requestId: details.requestId, url: details.url }).debug("needsCdp → attach");
                if (details.tabId === -1) {
                    // worker/service-worker initiated (no content scripts
                    // there) — attach to the worker targets directly
                    void cdp.ensureWorkerAttached(details.url);
                } else {
                    // forced: this request explicitly needs CDP (e.g. a
                    // respond-with-status the hook cannot serve)
                    void cdp.ensureAttachedForced(details.tabId, details.url);
                    // cover worker-initiated twins of the same origin
                    void cdp.ensureWorkerAttached(details.url);
                }
                return {};
            }
            default:
                return {};
        }
    }

    const onBeforeSendHeaders = (details: any) => {
        if (bypassed(details, `wr:${details.requestId}`)) return {};
        const tabUrl = tabUrlFor(details.tabId, details.url);
        const changes =
            extensionStrategy.handleBeforeSendHeaders(details, tabUrl) ||
            pageStrategy.handleBeforeSendHeaders(details, tabUrl);
        if (isThenable(changes)) {
            return changes.then((c: any) => (c ? { requestHeaders: applyHeaderChanges(details.requestHeaders || [], c) } : {}));
        }
        if (!changes) return {};
        return { requestHeaders: applyHeaderChanges(details.requestHeaders || [], changes) };
    };

    const mergeHeaderChanges = (a: HeaderChanges | null, b: HeaderChanges | null): HeaderChanges | null => {
        if (!a) return b;
        if (!b) return a;
        return {
            set: { ...(a.set || {}), ...(b.set || {}) },
            remove: [...(a.remove || []), ...(b.remove || [])],
        };
    };

    const onHeadersReceived = (details: any) => {
        if (bypassed(details, `wr:${details.requestId}`)) return {};
        const tabUrl = tabUrlFor(details.tabId, details.url);
        const siteChanges = siteRules.headerChangesFor(details);
        const changes =
            extensionStrategy.handleHeadersReceived(details, tabUrl) ||
            pageStrategy.handleHeadersReceived(details, tabUrl);
        if (isThenable(changes)) {
            return changes.then((c: any) => {
                const merged = mergeHeaderChanges(c || null, siteChanges);
                return merged ? { responseHeaders: applyHeaderChanges(details.responseHeaders || [], merged) } : {};
            });
        }
        const merged = mergeHeaderChanges(changes || null, siteChanges);
        if (!merged) return {};
        return { responseHeaders: applyHeaderChanges(details.responseHeaders || [], merged) };
    };

    if (__FIREFOX__) {
        // blocking webRequest is the extension strategy's dispatch path: Firefox keeps it
        // in MV3, Chrome MV3 forbids "blocking" (the page strategy carries interception there)
        const addBlocking = (event: string, fn: any, extra: string[]) => {
            try {
                try {
                    // Chrome hides Cookie/Referer/Accept-Language/Set-Cookie from header listeners without it
                    (chrome.webRequest as any)[event].addListener(fn, FILTER, extra);
                } catch (e) {
                    // Firefox rejects "extraHeaders"; "requestBody" (ctx.requestBody) is optional too
                    const optional = ["extraHeaders", "requestBody"];
                    if (!extra.some((s) => optional.includes(s))) throw e;
                    extra = extra.filter((s) => !optional.includes(s));
                    (chrome.webRequest as any)[event].addListener(fn, FILTER, extra);
                }
                dlogLevel("extension", "debug", `${event} listener registered (${extra.join(", ")})`);
            } catch (e: any) {
                // e.g. a browser build that dropped blocking webRequest
                log(`[extension] cannot register blocking ${event} listener — the "extension" strategy is inactive in this browser: ${e?.message || e}`, { level: "error" });
            }
        };
        addBlocking("onBeforeRequest", onBeforeRequest, ["blocking", "requestBody"]);
        addBlocking("onBeforeSendHeaders", onBeforeSendHeaders, ["requestHeaders", "blocking", "extraHeaders"]);
        addBlocking("onHeadersReceived", onHeadersReceived, ["responseHeaders", "blocking", "extraHeaders"]);

        // per-request caches must not leak for requests that never reach the
        // response-header phase
        const onDone = (details: any) => {
            extensionStrategy.pruneRequest?.(details.requestId);
        };
        chrome.webRequest.onCompleted.addListener(onDone, FILTER);
        chrome.webRequest.onErrorOccurred.addListener(onDone, FILTER);

        // diagnostics: what the browser did with requests a extension-strategy
        // script matched (LOG panel at logLevel: debug; failures as warn)
        const tr = (details: any, msg: string, level: "debug" | "warn" = "debug") => {
            const t = traced.get(details.requestId);
            if (!t) return;
            log(`[extension] ${msg}${details.url !== t.url ? ` (originally ${t.url})` : ""}`, { tabId: details.tabId, level });
        };
        chrome.webRequest.onBeforeRedirect.addListener(
            (d: any) => tr(d, `browser followed redirect ${d.url} → ${d.redirectUrl} (status ${d.statusCode}${d.fromCache ? ", from cache" : ""})`),
            FILTER
        );
        chrome.webRequest.onResponseStarted.addListener(
            (d: any) => tr(d, `response started ${d.statusLine || d.statusCode} ${d.url}${d.fromCache ? " (from cache)" : ""}${d.ip ? ` ip=${d.ip}` : ""}`),
            FILTER
        );
        chrome.webRequest.onCompleted.addListener((d: any) => {
            tr(d, `completed ${d.statusCode} ${d.url}${d.fromCache ? " (from cache)" : ""}`);
            traced.delete(d.requestId);
        }, FILTER);
        chrome.webRequest.onErrorOccurred.addListener((d: any) => {
            tr(d, `request FAILED ${d.error} ${d.type} ${d.url}`, "warn");
            traced.delete(d.requestId);
        }, FILTER);
        // another extension's conflicting change won (e.g. two copies of
        // TangiTweak, or an ad blocker redirecting the same request)
        // (Chromium only)
        if (!__FIREFOX__) (chrome.webRequest as any).onActionIgnored?.addListener((d: any) => {
            const t = traced.get(d.requestId);
            log(`[extension] the browser IGNORED this extension's "${d.action}"${t ? ` for ${t.url}` : ""} — another extension's change to the same request took precedence (disable other request-modifying extensions, e.g. a second TangiTweak install)`, { tabId: t?.tabId ?? -1, level: "warn" });
        });
    } else {
        dlog("pipeline", "Chrome MV3: no blocking webRequest — the page strategy carries page fetch/XHR; the debugger or helper strategy carries browser-initiated loads");
    }

    // ---- manager protocol ----
    let snapshotGen = 0;
    let snapshot: BundleSnapshot | null = null;
    let snapshotStale = false;
    let snapshotPending: { gen: number; promise: Promise<BundleSnapshot> } | null = null;
    // the minified bodies of the onSite registrations last sent: a snapshot built between reloads goes with them
    let registeredMinified: ReadonlyMap<string, string> = new Map();

    function invalidateSnapshot(): void {
        snapshotGen++;
        snapshotStale = true;
        snapshotPending = null;
    }

    async function getSnapshot(): Promise<BundleSnapshot> {
        if (snapshot && !snapshotStale && snapshot.pkgsSig === packagesSig()) return snapshot;
        if (reloadInFlight) {
            // a reload takes seconds: pages keep getting the last whole snapshot meanwhile, and its hot update when it lands
            const last = snapshot;
            if (last) return last;
            await reloadInFlight.catch(() => {});
            if (snapshot && !snapshotStale && snapshot.pkgsSig === packagesSig()) return snapshot;
        }
        const gen = snapshotGen;
        if (snapshotPending && snapshotPending.gen === gen) return snapshotPending.promise;
        const p = (async () => {
            await loadTextTypes();
            await ensureDataFiles();
            await loadPackages();
            const pageScripts = await listScripts();
            const paramValues = await loadAllParamValues();
            const analyzed = await analyzeScripts(pageScripts.map((s) => ({ id: s.id, name: s.meta.name, code: s.code, updatedAt: s.updatedAt })), paramValues);
            const usStatus = await userScriptsStatus();
            const dataFiles = dataFilesSnapshot();
            const pkgs = packagesSnapshot();
            const layers = await scriptLayersOf(pageScripts);
            const built = makeBundleSnapshot(pageScripts, paramValues, analyzed, dataFiles, pkgs, layers, usStatus, debuggerOverlays, undefined, registeredMinified);
            if (gen === snapshotGen && analyzed.size === pageScripts.length) {
                snapshot = built;
                snapshotStale = false;
            }
            return built;
        })().finally(() => {
            if (snapshotPending?.promise === p) snapshotPending = null;
        });
        snapshotPending = { gen, promise: p };
        return p;
    }

    /** Fast path for `iso.load` (overlayLinks.ts): skips full bundle assembly and caches per `(top, url)`. */
    async function isoRunsFor(url: string, top: boolean): Promise<Map<string, IsoRun>> {
        return buildIsoRuns(await getSnapshot(), url, top);
    }

    /** What a page's hook and bridge get (getHookBundle), for `url` (see `bundleSnapshot.ts`). */
    /** `used`: given, gets the snapshot the bundle is from */
    async function hookBundle(url: string, top: boolean, preview?: string, pane?: boolean | "preview", tabId?: number, used?: { snap?: BundleSnapshot }): Promise<HookBundleResult> {
        const activeSite = preview === undefined && !pane && top && typeof tabId === "number" ? (await siteRules.ensureReady(), siteRules.activeForTab(url, tabId)) : null;
        const snap = await getSnapshot();
        if (used) used.snap = snap;
        return buildHookBundle({
            snap,
            url,
            top,
            preview,
            pane,
            activeSite,
            getCspNonce: () => siteRules.getCspNonce(),
        });
    }
    installPages();
    // tweak.every and tweak.toast (alarms listen from here on: an alarm can be what woke the service worker)
    const schedules = createSchedules(sandboxRunner());
    let toastScripts = new Map<string, Script>();
    startToastCenter({
        script: async (s) => {
            const x = toastScripts.get(s) ?? (await getScript(s));
            return x && { name: x.meta.name, enabled: x.enabled, meta: x.meta };
        },
        runAction: (s, event) => schedules.toastAction(s, event),
    });
    setupOverlayLinks({
        toast: showToast,
        overlayRuns: async (url, tabId) => (await hookBundle(url, true, undefined, undefined, tabId)).overlayRuns,
        isoRuns: (url, top) => isoRunsFor(url, top),
        userScriptsOff: async () => (await userScriptsStatus()) !== "ok",
        storageGet: (s, key) => scriptStorageGet(s, key),
        storageSet: async (s, key, value) => void (await scriptStorageSet(s, key, value)),
        paramSet: (s, key, value, lib) => setParamFromCode(s, key, value, lib),
        log: (tabId, s, level, msg, ctx) => log(msg, { tabId, level, scriptId: s, ctx }),
        ran: (tabId, s, name, api, url) => noteRan(tabId, s, name, api, url),
        previewRun: async (s) => {
            const { overlayRuns, previewWhy } = await hookBundle("", true, s);
            const run = overlayRuns.get(s);
            if (!run) throw new Error(previewWhy);
            return run;
        },
        paneRun: async (s) => {
            const { overlayRuns, previewWhy } = await hookBundle("", true, s, true);
            const run = overlayRuns.get(s);
            if (!run) throw new Error(previewWhy);
            return run;
        },
        previewPaneRun: async (s) => {
            const { overlayRuns, previewWhy } = await hookBundle("", true, s, "preview");
            const run = overlayRuns.get(s);
            if (!run) throw new Error(previewWhy);
            return run;
        },
        showOriginal: async (tabId) => {
            await siteRules.setTabMode(tabId, "original");
            chrome.tabs.reload(tabId, {}, () => void (chrome.runtime as any).lastError);
        },
    });

    chrome.runtime.onMessage.addListener((msg: any, sender, sendResponse) => {
        // storage that can't be read answers an error: the page says so, rather than wait or take it for "nothing stored"
        const fail = (e: any) => sendResponse({ error: String(e?.message || e) });
        if (msg && msg.type === "listScripts") {
            listScripts().then(async (scripts) => {
                // scripts saved before params existed have no stored
                // paramDefs — compile them on the fly so the UI can offer ⚙
                // (with every script: imported param definitions resolve)
                const missing = scripts.some((s) => s.paramDefs === undefined);
                const analyzed = missing ? await analyzeScripts(scripts.map((s) => ({ id: s.id, name: s.meta.name, code: s.code, updatedAt: s.updatedAt })), await loadAllParamValues()) : new Map<string, Analyzed>();
                const [errors, typeErrors, ruleErrors, routeWarnings, storeWarnings, dataFiles, installedPkgs] = await Promise.all([
                    getScriptErrors(),
                    getScriptTypeErrors(),
                    getScriptRuleErrors(),
                    getScriptRouteWarnings(),
                    getScriptStoreWarnings(),
                    listDataFiles(),
                    listPackages(),
                ]);
                const roles = scriptRoles(scripts, dataFiles);
                const { scriptIcons } = resolveWorkspaceIcons(scripts, dataFiles, installedPkgs);
                sendResponse(
                    scripts.map((s) => {
                        const iconUrl = scriptIcons.get(s.id);
                        return {
                            ...s,
                            ...roles.get(s.id)!,
                            ...(iconUrl ? { iconUrl } : {}),
                            paramDefs: s.paramDefs === undefined ? analyzed.get(s.id)?.paramDefs || {} : s.paramDefs,
                            runtimeError: errors.get(s.id) ?? null,
                            typeErrors: typeErrors.get(s.id) ?? [],
                            ruleErrors: ruleErrors.get(s.id) ?? [],
                            routeWarnings: routeWarnings.get(s.id) ?? [],
                            storeWarnings: storeWarnings.get(s.id) ?? [],
                        };
                    })
                );
            }).catch(fail);
            return true;
        }
        // the install page's package downloads: where each URL stands (starting the downloads it needs)
        if (msg && msg.type === "packageStatus") {
            requestPackages(Array.isArray(msg.urls) ? msg.urls.map(String) : []).then(
                (statuses) => sendResponse({ statuses }),
                (e) => sendResponse({ error: String(e?.message ?? e) })
            );
            return true;
        }
        // the Editor's "user scripts are off" banner
        if (msg && msg.type === "userScriptsStatus") {
            void userScriptsStatus(true).then((status) => sendResponse({ status, scripts: userScriptCount, id: chrome.runtime.id }));
            return true;
        }
        // the Editor's welcome page: wait until a just-saved script runs before opening its page
        if (msg && msg.type === "settleScripts") {
            void settle().then(() => sendResponse({}), () => sendResponse({}));
            return true;
        }
        if (msg && msg.type === "saveScript") {
            // the editor sends the text it loaded (`base`): the store checks it in its write queue
            saveScriptChecked({ id: msg.id || newId(), code: msg.code, name: msg.name, enabled: msg.enabled }, typeof msg.base === "string" && msg.id ? msg.base : undefined)
                .then((s) => sendResponse(s))
                .catch((e) => sendResponse({ error: String(e) }));
            return true;
        }
        // data files and folders (the Editor's explorer); changes notify like
        // script changes (chrome.storage resDataFiles / resFolders)
        if (msg && msg.type === "listDataFiles") {
            listDataFiles().then((files) => sendResponse(files), fail);
            return true;
        }
        if (msg && msg.type === "listFolders") {
            listFolders().then((folders) => sendResponse(folders), fail);
            return true;
        }
        if (msg && msg.type === "saveDataFile") {
            // as saveScript: `base` is the text the editor loaded, checked in the store's write queue
            saveDataFileChecked({ id: msg.id, path: msg.path, text: msg.text }, typeof msg.base === "string" && msg.id ? msg.base : undefined)
                .then((d) => sendResponse(d))
                .catch((e) => sendResponse({ error: String(e?.message || e) }));
            return true;
        }
        if (msg && msg.type === "renameDataFile") {
            saveDataFile({ id: msg.id, path: msg.path })
                .then((d) => sendResponse(d))
                .catch((e) => sendResponse({ error: String(e?.message || e) }));
            return true;
        }
        if (msg && msg.type === "deleteDataFile") {
            deleteDataFile(msg.id).then(() => sendResponse({}), fail);
            return true;
        }
        if (msg && (msg.type === "createFolder" || msg.type === "renameFolder" || msg.type === "deleteFolder")) {
            const op = msg.type === "createFolder" ? createFolder(msg.path) : msg.type === "renameFolder" ? renameFolder(msg.from, msg.to) : deleteFolder(msg.path);
            (op as Promise<unknown>)
                .then((r) => sendResponse(r ?? {}))
                .catch((e) => sendResponse({ error: String(e?.message || e) }));
            return true;
        }
        if (msg && msg.type === "deleteScript") {
            deleteScript(msg.id).then(() => sendResponse({}), fail);
            return true;
        }
        // the Editor's Import…: everything picked, as one change
        if (msg && msg.type === "importFiles") {
            importFiles(msg.files)
                .then((r) => sendResponse(r))
                .catch((e) => sendResponse({ error: String(e?.message || e) }));
            return true;
        }
        if (msg && msg.type === "setEnabled") {
            setEnabled(msg.id, msg.enabled).then(() => sendResponse({}), (e) => sendResponse({ error: String(e.message ?? e) }));
            return true;
        }
        // packages (install page, Explorer): every reply is the result or {error}
        const pkgOp: Record<string, () => Promise<unknown>> = {
            listPackages: () => listPackages(),
            packageAnalyze: () => analyzePackage(msg.fetched, msg.updateOf),
            packageInstall: () => installPackage(msg.fetched, { enabled: msg.enabled !== false, autoUpdate: msg.autoUpdate !== false }),
            packageUpgrade: () => upgradePackage(msg.fetched, { packageId: msg.packageId, autoUpdate: msg.autoUpdate !== false }),
            packageCheck: () => checkPackages(msg.id),
            packageOffer: () => offerPackage(msg.id, msg.fetched, !!msg.manual),
            packageApply: () => applyPending(msg.id),
            packageDismiss: () => dismissPending(msg.id),
            packageRollback: () => rollbackPackage(msg.id),
            packageSetAutoUpdate: () => setAutoUpdate(msg.id, !!msg.on),
            packageForget: () => forgetPackage(msg.id),
        };
        if (msg && Object.prototype.hasOwnProperty.call(pkgOp, msg.type)) {
            pkgOp[msg.type]()
                .then((r) => sendResponse(r ?? {}))
                .catch((e) => sendResponse({ error: String(e?.message || e) }));
            return true;
        }
        if (msg && msg.type === "openTab") {
            chrome.windows.getLastFocused((win) => {
                if (win && win.id !== undefined) {
                    chrome.tabs.create({ windowId: win.id, url: msg.url });
                } else {
                    chrome.windows.create({ url: msg.url, width: 1100, height: 750 });
                }
            });
            sendResponse({});
            return false;
        }

        if (msg && msg.type === "claimRequest") {
            pageStrategy.claimRequest(msg.url);
            sendResponse({});
            return false;
        }
        if (msg && msg.type === "getBuiltinReact") {
            // a toast pane drawn in the page imports React
            reactChunkSource().then(
                (src) => sendResponse({ src }),
                (e) => sendResponse({ error: String(e?.message || e) })
            );
            return true;
        }
        if (msg && msg.type === "siteTabState") {
            const tabId = typeof msg.tabId === "number" ? msg.tabId : sender.tab?.id;
            if (typeof tabId !== "number") {
                sendResponse(null);
                return false;
            }
            void (async () => {
                let url = typeof msg.url === "string" ? msg.url : tabId === sender.tab?.id ? sender.tab?.url || "" : "";
                if (!url) {
                    url = await new Promise<string>((r) => chrome.tabs.get(tabId, (t) => r((chrome.runtime as any).lastError ? "" : t?.url || "")));
                }
                if (!url) return sendResponse(null);
                const s = await siteRules.tabState(tabId, url);
                sendResponse(s.matched ? s : null);
            })().catch(() => sendResponse(null));
            return true;
        }
        if (msg && msg.type === "toggleSiteTab") {
            const tabId = typeof msg.tabId === "number" ? msg.tabId : sender.tab?.id;
            if (typeof tabId !== "number") {
                sendResponse({});
                return false;
            }
            const mode = msg.mode === "original" ? "original" : "custom";
            siteRules.setTabMode(tabId, mode).then(
                () => {
                    chrome.tabs.reload(tabId, {}, () => void (chrome.runtime as any).lastError);
                    sendResponse({ mode });
                },
                (e) => sendResponse({ error: String(e?.message || e) })
            );
            return true;
        }
        if (msg && msg.type === "getHookBundle") {
            void (async () => {
                const hb0 = Date.now();
                const url = msg.url || "";
                const tabId = sender.tab?.id;
                const { bundle } = await hookBundle(url, sender.frameId === 0 || sender.frameId === undefined, undefined, undefined, tabId);
                perf.hookBundle(Date.now() - hb0, url);
                // no onSite code goes with it (frameBundle): only the frame's hook knows which units it holds, and asks for the rest (`siteUnits`)
                const reply = frameBundle(bundle);
                logger("pipeline", { ...senderTags(sender), url, bundle: bundle.rev }).debug("getHookBundle responding", { routes: bundle.count, dom: bundle.domHandlers.length, iso: bundle.isoHandlers.length, overlays: bundle.overlays.length, kb: Math.round(JSON.stringify(reply).length / 1024), ms: Date.now() - hb0 });
                sendResponse(reply);
            })();
            return true; // async sendResponse above
        }
        // a frame's hook lacks onSite code its bundle names (a save while the page was open, a page back from the
        // back/forward cache): run those units in that document. Only code of the frame's own bundle goes, whatever keys it names
        if (msg && msg.type === "siteUnits") {
            const tabId = sender.tab?.id;
            if (typeof tabId !== "number" || tabId < 0 || !Array.isArray(msg.keys)) {
                sendResponse({ status: "failed" });
                return false;
            }
            const keys = msg.keys.filter((k: unknown): k is string => typeof k === "string");
            const top = sender.frameId === 0 || sender.frameId === undefined;
            void (async () => {
                try {
                    const from: { snap?: BundleSnapshot } = {};
                    const { bundle } = await hookBundle(msg.url || "", top, undefined, undefined, tabId, from);
                    if (typeof msg.rev === "string" && bundle.rev !== msg.rev) {
                        sendResponse({ status: "refresh", bundle: frameBundle(bundle) });
                        return;
                    }
                    const res = await reconcileFrameUnits({
                        target: { tabId, frameId: sender.frameId ?? 0, documentId: (sender as any).documentId, url: sender.url },
                        bundle,
                        requested: keys,
                        active: !!sender.tab?.active,
                        canExecute: canRunPanes(),
                        runUnits: runSiteUnits,
                        minified: from.snap?.siteMinified,
                    });
                    sendResponse({ status: res.status });
                } catch (e: any) {
                    logger("userScripts", { ...senderTags(sender), url: msg.url || undefined }).debug("onSite code didn't reach the frame", { units: keys.length, error: e });
                    sendResponse({ status: "failed" });
                }
            })();
            return true;
        }
        if (msg && msg.type === "siteReload") {
            const tabId = sender.tab?.id;
            if (typeof tabId === "number" && tabId >= 0 && Array.isArray(msg.scriptIds)) {
                setFrameSiteReload(tabId, sender.frameId ?? 0, msg.scriptIds.filter((id: unknown): id is string => typeof id === "string"));
            }
            return false;
        }
        if (msg && msg.type === "scriptStorageGet") {
            scriptStorageGet(msg.scriptId, msg.key).then((value: any) => sendResponse({ value }), fail);
            return true;
        }
        if (msg && msg.type === "getScriptParams") {
            void (async () => {
                const scripts = await listScripts();
                const s = scripts.find((x) => x.id === msg.scriptId);
                if (!s) {
                    sendResponse({ defs: {}, values: {} });
                    return;
                }
                // analyze with all scripts so the module resolver sees imported libraries
                // (and the stored values: params may be declared conditionally)
                const analyzed = await analyzeScripts(scripts.map((x) => ({ id: x.id, name: x.meta.name, code: x.code, updatedAt: x.updatedAt })), await loadAllParamValues());
                const defs = analyzed.get(s.id)?.paramDefs || {};
                sendResponse({
                    defs,
                    values: resolveParamValues(defs, await getParamValues(s.id)),
                    name: s.meta.name,
                });
            })().catch(fail);
            return true;
        }
        if (msg && msg.type === "netStack") {
            sendResponse(typeof msg.url === "string" ? stackFor({ url: msg.url, method: msg.method, type: msg.resourceType }) : []);
            return;
        }
        if (msg && msg.type === "getScriptLayer") {
            void (async () => {
                const scripts = await listScripts();
                const s = scripts.find((x) => x.id === msg.scriptId);
                if (!s) return sendResponse({ auto: "Automatic" });
                await ensureDataFiles();
                const l = (await scriptLayersOf(scripts)).get(s.id)!;
                sendResponse({ layer: l.user, auto: autoLayerLabel(s.meta.routes || [], l.pkg) });
            })().catch(fail);
            return true;
        }
        if (msg && msg.type === "setScriptLayer") {
            void (async () => {
                const layer = isLayer(msg.layer) ? msg.layer : undefined;
                const s = (await listScripts()).find((x) => x.id === msg.scriptId);
                if (s) {
                    await setScriptLayer(s.id, layer);
                    log(`[${s.meta.name}] layer = ${layer ?? "automatic"}`, { scriptId: s.id });
                }
                sendResponse({});
            })().catch(fail);
            return true;
        }
        if (msg && msg.type === "setScriptParam") {
            void (async () => {
                const scripts = await listScripts();
                const s = scripts.find((x) => x.id === msg.scriptId);
                if (s) {
                    await setParamValue(s.id, msg.key, msg.value);
                    log(`[${s.meta.name}] param ${msg.key} = ${JSON.stringify(msg.value)}`, { scriptId: s.id });
                }
                sendResponse({});
            })().catch(fail);
            return true;
        }
        if (msg && msg.type === "scriptParamSet") {
            setParamFromCode(msg.scriptId, msg.key, msg.value, msg.lib).then(() => sendResponse({}), () => sendResponse({}));
            return true;
        }
        if (msg && msg.type === "scriptStorageSet") {
            scriptStorageSet(msg.scriptId, msg.key, msg.value).then(() => sendResponse({}), fail);
            return true;
        }
        // page strategy (page fetch/XHR) — bodies recorded for the Network tab
        if (msg && msg.type === "runRequestDecision") {
            logger("pipeline", { ...senderTags(sender), url: msg.url }).debug("runRequestDecision", { method: msg.method });
            const tabId = sender?.tab?.id ?? -1;
            const method = msg.method || "GET";
            pageStrategy.runRequestDecision(msg.url, method, tabId, pageRequestBody(msg)).then((r) => {
                reportSkipped(tabId, { url: msg.url, method, type: "xmlhttprequest" }, winnerOf(r, "page"));
                if (r?.kind === "respond") recordNetBody({ tabId, url: msg.url, method, modified: r.content, mime: r.mime, status: r.status || 200 });
                // a request answered (or blocked) in the page never reaches webRequest: its scripts count on the badge here
                if (r && tabId >= 0) noteRequestForBadge?.(tabId, msg.url);
                sendResponse(r || null);
            });
            return true;
        }
        if (msg && msg.type === "runTransform") {
            const tabId = sender?.tab?.id ?? -1;
            const method = msg.method || "GET";
            // the bridge packs binary bodies (runtime messaging is JSON)
            const original = unpackBytes(msg.body);
            // the response is in: its webRequest request has started (onRequest ran before it, by URL)
            const requestId = correlator.claim("page", method, msg.url, { tabId })?.requestId;
            pageStrategy.runTransform(msg.url, method, original || "", { status: msg.status, contentType: msg.contentType, requestId, requestBody: pageRequestBody(msg) }, tabId).then((body) => {
                recordNetBody({ tabId, url: msg.url, method, original: original ?? "", modified: body, requestId });
                sendResponse(packBytes({ body }));
            });
            return true;
        }
        if (msg && msg.type === "bodySkip") {
            const requestId = correlator.claim("page", msg.method || "GET", msg.url, { tabId: sender?.tab?.id ?? -1 })?.requestId;
            noteBodySkip("page", msg.url, msg.why || "binary", msg.contentType || "", requestId);
            sendResponse({});
            return false;
        }
        return false;
    });

    // ---- reload plumbing ----
    let reloadSeq = 0;
    let reloadInFlight: Promise<void> | null = null;
    let reloadDirty = false;
    /** the last full reload's browser rules (installed asynchronously) */
    let rulesApplied: Promise<unknown> = Promise.resolve();
    /** enabled scripts with onPage or onSite code, which needs user scripts (the Editor's "user scripts are off" banner) */
    let userScriptCount = 0;
    /** last applied subsystem signatures for change-set-scoped reloads */
    let prevReload: ReloadSignatures | null = null;
    // Only a switch may reuse these inputs. A save, a permission/setting change or an
    // explicit reload invalidates them immediately, even when it joins a running pass.
    let toggleBase: { snapshot: BundleSnapshot; graph: ScriptGraph; codeHashes: Map<string, string>; checkedStatus?: UserScriptsStatus } | undefined;
    let pendingSwitches: ScriptSwitches = {};
    /** reload and wait until the current scripts are fully applied, rules included */
    async function settle(): Promise<void> {
        await reload();
        while (reloadInFlight || reloadDirty) await reloadInFlight;
        await rulesApplied.catch(() => {});
    }
    /** single-flight coalesced reload: concurrent triggers share one pass and run at most one trailing pass */
    let reloadRetryMs = 0;
    let reloadRetry: ReturnType<typeof setTimeout> | undefined;
    function reload(switches?: ScriptSwitches): Promise<void> {
        if (switches) Object.assign(pendingSwitches, switches);
        else {
            toggleBase = undefined;
            pendingSwitches = {};
        }
        reloadSeq++;
        reloadDirty = true;
        if (!reloadInFlight) {
            const end = beginBusy("pipeline:reload");
            reloadInFlight = (async () => {
                try {
                    while (reloadDirty) {
                        reloadDirty = false;
                        try {
                            await reloadNow(reloadSeq);
                            reloadRetryMs = 0;
                        } catch (e: any) {
                            // what runs stays as it was (nothing read is taken as empty): the reload runs again a bit later
                            reloadRetryMs = Math.min(Math.max(reloadRetryMs * 2, 1000), 60_000);
                            logger("pipeline").warn(`reload failed — trying again in ${Math.round(reloadRetryMs / 1000)} s`, { error: e });
                            clearTimeout(reloadRetry);
                            reloadRetry = setTimeout(() => void reload(), reloadRetryMs);
                        }
                    }
                } finally {
                    reloadInFlight = null;
                    void rulesApplied.catch(() => {}).then(end);
                }
            })();
        }
        return reloadInFlight;
    }
    function notifyAffectedTabs(tabs: chrome.tabs.Tab[], broadcastAll: boolean, allFrames: boolean, affectedPatterns: string[]): void {
        const matchesUrl = (url: string | undefined): boolean => broadcastAll || !url || originMatchAny(affectedPatterns, url);
        {
            for (const t of tabs) {
                if (t.id === undefined) continue;
                const tabId = t.id;
                if (broadcastAll) {
                    try {
                        chrome.tabs.sendMessage(tabId, { type: "bundleUpdate" }, () => void (chrome.runtime as any).lastError);
                    } catch {}
                    continue;
                }
                if (!allFrames) {
                    if (!matchesUrl(t.url) || hasBridgeLink(tabId, 0)) continue;
                    try {
                        chrome.tabs.sendMessage(tabId, { type: "bundleUpdate" }, { frameId: 0 }, () => void (chrome.runtime as any).lastError);
                    } catch {}
                    continue;
                }
                const getAllFrames = (chrome as any).webNavigation?.getAllFrames;
                if (typeof getAllFrames === "function") {
                    try {
                        getAllFrames({ tabId }, (frames: chrome.webNavigation.GetAllFrameResultDetails[] | null) => {
                            void (chrome.runtime as any).lastError;
                            if (!Array.isArray(frames)) {
                                if (matchesUrl(t.url)) {
                                    try {
                                        chrome.tabs.sendMessage(tabId, { type: "bundleUpdate" }, () => void (chrome.runtime as any).lastError);
                                    } catch {}
                                }
                                return;
                            }
                            for (const f of frames) {
                                if (hasBridgeLink(tabId, f.frameId)) continue;
                                if (!matchesUrl(f.url)) continue;
                                try {
                                    chrome.tabs.sendMessage(tabId, { type: "bundleUpdate" }, { frameId: f.frameId }, () => void (chrome.runtime as any).lastError);
                                } catch {}
                            }
                        });
                    } catch {}
                } else if (matchesUrl(t.url)) {
                    try {
                        chrome.tabs.sendMessage(tabId, { type: "bundleUpdate" }, () => void (chrome.runtime as any).lastError);
                    } catch {}
                }
            }
        }
    }
    // Hot updates go to the tabs on screen (each window's active tab) right away. Hidden tabs only get
    // marked: with dozens of tabs and their utility iframes, re-running onSite code everywhere at once
    // queued the visible tab behind them for seconds. A hidden tab catches up when it's shown. A tweak turned off
    // or deleted is the exception: it stops in every tab right away.
    // Kept in chrome.storage.session too: a hidden tab marked before the worker restarts still catches up
    // after it (the boot reload pushes nothing: it finds the pages given the same scripts as before).
    const staleTabs = new Set<number>();
    const STALE_KEY = STORAGE_KEYS.SESSION_STALE_TABS;
    const sessionArea = (globalThis as any).chrome?.storage?.session;
    const staleLoaded: Promise<void> = sessionArea
        ? new Promise<void>((resolve) =>
              sessionArea.get(STALE_KEY, (d: any) => {
                  void chrome.runtime?.lastError;
                  for (const id of Array.isArray(d?.[STALE_KEY]) ? d[STALE_KEY] : []) if (typeof id === "number") staleTabs.add(id);
                  resolve();
              })
          )
        : Promise.resolve();
    function saveStaleTabs(): void {
        sessionArea?.set({ [STALE_KEY]: [...staleTabs] }, () => void chrome.runtime?.lastError);
    }
    // what every tab should run: the enabled scripts of the last reload (null before the first one)
    let lastPushed: { s: string; codeHash: string }[] | null = null;
    let firstReloadDone!: () => void;
    const firstReload = new Promise<void>((r) => (firstReloadDone = r));
    // tabs shown while a push waited for the tab list: that list may still have them hidden, and their catch-up came first
    let listing = 0;
    const shownWhileListing = new Set<number>();
    function pushHotUpdate(
        scripts: { s: string; codeHash: string }[],
        broadcastAll: boolean,
        allFrames: boolean,
        affectedPatterns: string[],
        stopped: boolean
    ): void {
        // overlays of turned-off tweaks lose their store access now, not after tabs.query (seconds when Chrome is busy)
        revalidateOverlayLinks();
        const affected = (link: BridgeLink) =>
            broadcastAll || ((allFrames || link.frameId === 0) && (!link.port.sender?.url || originMatchAny(affectedPatterns, link.port.sender.url)));
        // a turned-off or deleted tweak stops now in every tab: hidden, its code would keep running (recording, writing
        // stores) until shown. Bridges don't need the tab list for that
        if (stopped) pushBundleUpdate(scripts, affected);
        listing++;
        chrome.tabs.query({}, (all) => {
            const tabs = all || [];
            const hidden = stopped ? new Set<number>() : new Set(tabs.filter((t) => t.active === false && t.id !== undefined && !shownWhileListing.has(t.id)).map((t) => t.id!));
            if (--listing === 0) shownWhileListing.clear();
            for (const id of hidden) staleTabs.add(id);
            if (hidden.size) saveStaleTabs();
            if (!stopped) pushBundleUpdate(scripts, (link) => !hidden.has(link.tabId) && affected(link));
            notifyAffectedTabs(
                tabs.filter((t) => t.id === undefined || !hidden.has(t.id)),
                broadcastAll,
                allFrames,
                affectedPatterns
            );
        });
    }
    async function catchUpTab(tabId: number): Promise<void> {
        if (listing) shownWhileListing.add(tabId);
        await staleLoaded;
        if (!staleTabs.delete(tabId)) return;
        saveStaleTabs();
        // (a worker that just started: what the tabs should run is known after its first reload)
        await firstReload;
        pushBundleUpdate(lastPushed ?? [], (link) => link.tabId === tabId);
        try {
            chrome.tabs.sendMessage(tabId, { type: "bundleUpdate" }, () => void (chrome.runtime as any).lastError);
        } catch {}
    }
    const onTabActivated = (info: { tabId: number }) => void catchUpTab(info.tabId);
    const onTabGone = (tabId: number) => {
        if (staleTabs.delete(tabId)) saveStaleTabs();
    };
    chrome.tabs?.onActivated?.addListener(onTabActivated);
    chrome.tabs?.onRemoved?.addListener(onTabGone);
    /**
     * What open pages were last given, kept across service worker restarts: a
     * change the worker's first reload finds (a tweak turned off by the message
     * that woke it) reaches them too, as the boot reload pushes nothing.
     * null: nothing changed (or nothing was given yet this browser session).
     */
    async function pagesChangedSinceRestart(next: ReloadSignatures, isBoot: boolean): Promise<{ stopped: boolean } | null> {
        const area = (globalThis as any).chrome?.storage?.session;
        if (!area) return null;
        const KEY = STORAGE_KEYS.SESSION_PAGES_GIVEN;
        const ids = [...next.pageScripts.keys()];
        const sig = contentHash(JSON.stringify([next.pageGlobalSig, [...next.pageScripts], [...next.isoSigs]]));
        let changed: { stopped: boolean } | null = null;
        if (isBoot) {
            const last = await new Promise<{ sig?: string; ids?: string[] } | undefined>((r) => area.get(KEY, (d: any) => (void chrome.runtime?.lastError, r(d?.[KEY]))));
            if (last?.sig && last.sig !== sig) changed = { stopped: (last.ids ?? []).some((id) => !next.pageScripts.has(id)) };
        }
        area.set({ [KEY]: { sig, ids } }, () => void chrome.runtime?.lastError);
        return changed;
    }

    async function reloadNow(seq: number): Promise<void> {
        // every line of this pass carries op=reload#seq, so a report shows what one reload did
        const L = logger("pipeline", { op: `reload#${seq}` });
        invalidateSnapshot();
        const snapGen = snapshotGen;
        const t0 = performance.now();
        // per-step times for the timing line (steps under 10 ms are left out)
        const steps: string[] = [];
        let tStep = t0;
        const lap = (name: string) => {
            const now = performance.now();
            if (now - tStep >= 10) steps.push(`${name} ${Math.round(now - tStep)}`);
            tStep = now;
        };
        const base = toggleBase?.snapshot.pkgs === packagesSnapshot() ? toggleBase : undefined;
        let scripts: Script[];
        let paramValues: BundleSnapshot["paramValues"];
        let layers: BundleSnapshot["layers"];
        let analyzed: Map<string, Analyzed> | undefined;
        let t1 = t0;
        if (base) {
            ({ paramValues, layers, analyzed } = base.snapshot);
            scripts = base.snapshot.pageScripts.map((s) => withScriptSwitch(s, pendingSwitches));
        } else {
            await loadTextTypes();
            lap("textTypes");
            await loadDataFiles();
            lap("dataFiles");
            await loadPackages();
            lap("packages");
            scripts = await listScripts();
            lap("scripts");
            paramValues = await loadAllParamValues();
            lap("params");
            await prepareStores(scripts.map((s) => s.id));
            lap("stores");
            t1 = performance.now();
            // Stored meta can have stubbed imports. Analyze with real params and imports before serving frames.
            try {
                analyzed = await analyzeScripts(scripts.map((s) => ({ id: s.id, name: s.meta.name, code: s.code, updatedAt: s.updatedAt })), paramValues);
                scripts = withAnalyzedMeta(scripts, analyzed);
            } catch (e: any) {
                L.warn("script analysis failed, using saved routes", { error: e });
            }
            lap("analyze");
            layers = await scriptLayersOf(scripts);
            lap("layers");
            scripts = scripts.map((s) => ({ ...s, layers: layers.get(s.id) }));
        }
        const isoScripts: IsoScript[] = scripts
            .filter((x) => x.enabled && x.meta.active)
            .map((x) => ({ id: x.id, routes: (x.meta.routes || []).filter((r) => (r.kind === "onDocument" && pageWorld(r) === "isolated") || isShadowOverlay(r, debuggerOverlays)) }))
            .filter((x) => x.routes.length);
        // onSite code: user scripts in the page's world, development or optimized (engine/bundleMode.ts)
        await loadBundleModes();
        const siteMinified = new Map<string, string>();
        const site = analyzed ? siteScripts(scripts, analyzed, packagesSnapshot(), bundleModes, siteMinified) : [];
        if (analyzed) observeSite(site, scripts.map((s) => s.id));
        lap("site");
        const needsUserScripts = !!(isoScripts.length || site.length || debuggerOverlays);
        // A permission change invalidates this generation. The registration sync probes again;
        // stopping a running tweak mustn't wait behind that browser call.
        const usStatus = needsUserScripts ? (base?.checkedStatus ?? await userScriptsStatus(true)) : "ok";
        lap("usStatus");
        if (reloadDirty || seq !== reloadSeq) return; // coalesced: a newer trigger will apply the latest state
        pendingSwitches = {};
        const graph = base?.graph ?? scriptGraph(
            scripts.map((s) => ({ id: s.id, name: s.meta.name, code: s.code })),
            paramValues,
            dataFilesSnapshot(),
            packagesSnapshot(),
            analyzed && new Map([...analyzed].map(([id, a]) => [id, a.deps]))
        );
        lap("graph");
        const codeHashes = base?.codeHashes ?? new Map(scripts.map((s) => [s.id, contentHash(s.code)]));
        // the registrations this reload sends (or keeps: the same) use these bodies
        if (analyzed) registeredMinified = siteMinified;
        if (analyzed && analyzed.size === scripts.length && snapGen === snapshotGen) {
            snapshot = makeBundleSnapshot(scripts, paramValues, analyzed, dataFilesSnapshot(), packagesSnapshot(), layers, usStatus, debuggerOverlays, base?.snapshot, registeredMinified);
            snapshotStale = false;
            toggleBase = { snapshot, graph, codeHashes, checkedStatus: needsUserScripts ? usStatus : base?.checkedStatus };
        } else toggleBase = undefined;
        lap("snapshot");
        const nextReload = computeReloadSignatures({
            scripts,
            graphSigs: graph.sigs,
            isoScripts,
            site: analyzed ? site : null,
            usStatus,
            debuggerOverlays,
            textTypes: getTextTypes(),
        });
        const { isBoot, rulesChanged, siteRulesChanged, userScriptsChanged, changedIsoIds, pageFacingChanged, stopped, broadcastAll, allFrames, affectedPatterns } =
            planReloadDiff(prevReload, nextReload);
        prevReload = appliedSignatures = nextReload;
        const sinceRestart = await pagesChangedSinceRestart(nextReload, isBoot);

        L.debug("reload", { total: scripts.length, enabled: scripts.filter((x) => x.enabled).map((x) => x.meta.name) });
        const t2 = performance.now();
        extensionStrategy.reload(scripts, paramValues);
        pageStrategy.reload(scripts, paramValues);
        cdp.reload(scripts, paramValues);
        helperStrategy.reload(scripts, paramValues);
        const prevRulesApplied = rulesApplied;
        rulesApplied = Promise.all([
            rulesChanged ? rulesStrategy.reload(scripts, paramValues, graph) : prevRulesApplied,
            siteRulesChanged ? siteRules.reload(scripts) : Promise.resolve(),
        ]);
        // toasts of tweaks turned off or deleted go; the others take a changed toastStyle
        const wasOn = [...toastScripts.values()].filter((x) => x.enabled).map((x) => x.id);
        toastScripts = new Map(scripts.map((x) => [x.id, x]));
        for (const id of wasOn) if (!toastScripts.get(id)?.enabled) dismissToasts(id);
        for (const x of scripts) if (x.enabled) restyleToasts(x.id, x.meta.toast?.style);
        void schedules.reload(scripts, paramValues).catch((e: any) => L.warn("schedules failed to reload", { error: e }));
        const t3 = performance.now();
        refreshBodyWatch(scripts);
        setSkipRoutes(scripts);
        warnRoutes(scripts, usStatus);
        userScriptCount = new Set([...isoScripts, ...site].map((x) => x.id)).size;
        // turned-off, deleted or no-longer-isolated code stops now: its iso.load is refused already, so it
        // doesn't wait on (un)registering, which takes seconds when Chrome is busy and lets it keep writing stores
        const goneIsoIds = new Set([...changedIsoIds].filter((id) => !nextReload.isoSigs.has(id)));
        const wakeIsoIds = new Set([...changedIsoIds].filter((id) => !goneIsoIds.has(id)));
        if (goneIsoIds.size) {
            for (const link of bridgeLinks()) for (const id of goneIsoIds) link.isoNeedsReload?.delete(id);
            pushIsoUpdate(goneIsoIds);
        }
        // onPage and onSite code: (un)register user scripts only when registrations changed; wake only changed isolated worlds
        if (userScriptsChanged) {
            void syncUserScripts(isoScripts, analyzed ? site : undefined).then(() => {
                if (wakeIsoIds.size) pushIsoUpdate(wakeIsoIds);
            });
        } else if (wakeIsoIds.size) {
            pushIsoUpdate(wakeIsoIds);
        }

        lastPushed = scripts.filter((x) => x.enabled).map((x) => ({ s: x.id, codeHash: codeHashes.get(x.id)! }));
        firstReloadDone();
        // HOT RELOAD: push the new bundle only to tabs/frames whose URL matches the changed scripts
        // (on boot, startup bootstrapping waits for pipeline.ready and fetches fresh bundles).
        if ((pageFacingChanged && !isBoot) || sinceRestart) {
            pushHotUpdate(
                lastPushed,
                broadcastAll || !!sinceRestart,
                allFrames || !!sinceRestart,
                affectedPatterns,
                stopped || !!sinceRestart?.stopped
            );
        }
        // The editor previews code even when its tweak is off.
        if (!base) pushPreviewUpdate(scripts.map((x) => ({ s: x.id, codeHash: codeHashes.get(x.id)! })));
        const end = performance.now();
        logger("compile", L.tags).debug(
            `timing: reload${base ? " (switch only)" : ""} — ${Math.round(end - t0)} ms (load ${Math.round(t1 - t0)}, analyze ${Math.round(t2 - t1)}, strategies ${Math.round(t3 - t2)}, push ${Math.round(end - t3)})${steps.length ? `: ${steps.join(", ")}` : ""}`
        );
    }

    const off = onScriptsChanged((switches) => {
        invalidateSnapshot();
        void reload(switches);
    });
    // a tweak turned stable, its modules got minified, or the bundle mode changed: re-register its onSite code
    installBundleModes();
    const offBundleModes = onBundleModesChanged(() => void reload());
    // the user granted the permission or allowed user scripts (or took it back): register, update Problems and pages
    onUserScriptsStatus(() => {
        invalidateSnapshot();
        void reload();
    });
    const recheck = (p: chrome.permissions.Permissions) => p.permissions?.includes("userScripts" as any) && void userScriptsStatus(true);
    chrome.permissions?.onAdded?.addListener(recheck);
    chrome.permissions?.onRemoved?.addListener(recheck);
    // rules handlers may read a global or tab store: a change re-probes
    const offStores = storeOwner.onChange((s, _name, page) => {
        if (page === undefined) schedules.storeChanged(s);
        if (page === undefined || isTabScope(page)) rulesStrategy.storeChanged(s);
    });
    // the Editor, popup and Settings: schedules and toasts
    const onToastMessage = (msg: any, _sender: chrome.runtime.MessageSender, sendResponse: (r: any) => void): boolean => {
        const t = msg?.type;
        if (typeof t !== "string" || !(t.startsWith("schedules.") || t.startsWith("toasts."))) return false;
        const s = typeof msg.scriptId === "string" ? msg.scriptId : undefined;
        const index = typeof msg.index === "number" ? msg.index : undefined;
        const answer: Promise<unknown> | undefined =
            t === "schedules.list" ? schedules.list(s)
            : t === "schedules.runNow" && s && index !== undefined ? schedules.runNow(s, index)
            : t === "schedules.pause" && s ? schedules.setPaused(s, index, !!msg.paused)
            : t === "schedules.pauseAll" ? schedules.setPauseAll(!!msg.paused)
            : t === "schedules.pausedAll" ? schedules.pausedAll()
            : t === "toasts.prefs" ? getToastPrefs()
            : t === "toasts.setPrefs" ? setToastPrefs(msg.prefs ?? {})
            : t === "toasts.mute" && s ? muteToasts(s, !!msg.muted)
            : t === "toasts.history" ? Promise.resolve(toastHistory(s))
            : t === "toasts.clearHistory" && s ? Promise.resolve(clearToastHistory(s))
            : undefined;
        if (!answer) return false;
        answer.then(
            (result) => sendResponse({ result: result ?? null }),
            (e) => sendResponse({ error: String(e?.message ?? e) })
        );
        return true;
    };
    chrome.runtime.onMessage.addListener(onToastMessage);
    // ownership moves between the helper strategy and the other strategies
    const offProcess = onHelperActiveChange(() => {
        invalidateSnapshot();
        void reload();
    });
    const onStorage = (changes: Record<string, any>) => {
        if (changes[DEBUGGER_OVERLAYS_KEY]) {
            const on = changes[DEBUGGER_OVERLAYS_KEY].newValue === true;
            invalidateSnapshot();
            // open pages need the newly registered user scripts
            void reload().then(() => (on ? reloadShadowOverlayTabs() : undefined));
        } else if (changes[TEXT_TYPES_KEY]) {
            invalidateSnapshot();
            void reload();
        }
    };
    /**
     * "Debugger-friendly overlays" just turned on: a script whose
     * only isolated code is its onOverlay wasn't registered as a user script, and
     * a registration only reaches documents that load next. Reload the tabs
     * whose overlays moved, once the registrations are in.
     */
    async function reloadShadowOverlayTabs(): Promise<void> {
        await syncUserScripts();
        if (!(await debuggerFriendlyHere()).overlays) return;
        const moved = [...toastScripts.values()].filter(
            (x) => x.enabled && x.meta.active && !(x.meta.routes || []).some((r) => (r.kind === "onDocument" && pageWorld(r) === "isolated") || isDebuggerSafeOverlay(r)) && (x.meta.routes || []).some((r) => isShadowOverlay(r, true))
        );
        if (!moved.length) return;
        const tabs = await new Promise<chrome.tabs.Tab[]>((r) => chrome.tabs.query({}, (t) => r(t || [])));
        for (const t of tabs) {
            if (t.id === undefined || !t.url || !/^https?:/.test(t.url)) continue;
            if (moved.some((x) => (x.meta.routes || []).some((r) => isShadowOverlay(r, true) && routeMayMatch(r, t.url!)))) chrome.tabs.reload(t.id, {}, () => void (chrome.runtime as any).lastError);
        }
    }
    chrome.storage.local.onChanged.addListener(onStorage);
    const ready = reload();

    return {
        reload,
        needsTabReload(tabId) {
            const links = bridgeLinks(tabId);
            return links.some((link) => link.isoNeedsReload?.size || [...siteReload.values()].some((frames) => frames.has(`${tabId}:${link.frameId}`)));
        },
        ready,
        pageStrategy,
        cdp,
        dispose() {
            clearTimeout(reloadRetry);
            off();
            offBundleModes();
            offStores();
            offProcess();
            chrome.storage.local.onChanged.removeListener(onStorage);
            chrome.tabs?.onRemoved?.removeListener(onSiteTabRemoved);
            chrome.tabs?.onActivated?.removeListener(onTabActivated);
            chrome.tabs?.onRemoved?.removeListener(onTabGone);
            if (__FIREFOX__) {
                const onDone = (details: any) => {
                    extensionStrategy.pruneRequest?.(details.requestId);
                };
                chrome.webRequest.onBeforeRequest.removeListener(onBeforeRequest);
                chrome.webRequest.onBeforeSendHeaders.removeListener(onBeforeSendHeaders as any);
                chrome.webRequest.onHeadersReceived.removeListener(onHeadersReceived as any);
                chrome.webRequest.onCompleted.removeListener(onDone);
                chrome.webRequest.onErrorOccurred.removeListener(onDone);
            }
            extensionStrategy.dispose();
            pageStrategy.dispose();
        },
    };
}


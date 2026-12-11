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
    listScripts, getScript, onScriptsChanged, saveScript, deleteScript, setEnabled, newId, scriptStorageGet, scriptStorageSet, loadAllParamValues, getParamValues, setParamValue, setParamFromCode, loadScriptLayers, setScriptLayer,
    listDataFiles, getDataFile, saveDataFile, deleteDataFile, listFolders, createFolder, renameFolder, deleteFolder,
} from "./scriptStore";
import { dataFilesSnapshot, ensureDataFiles, loadDataFiles } from "./dataFiles";
import { analyzePackage, applyPending, checkPackages, dismissPending, forgetPackage, installPackage, listPackages, offerPackage, rollbackPackage, setAutoUpdate, upgradePackage } from "./packages";
import { resolveWorkspaceIcons } from "../../shared/packageModel";
import { bundleOf, dataReader, scriptRoles } from "../../shared/tweakBundle";
import { layerOf } from "../../shared/packageMetadata";
import { loadPackages, packagesSig, packagesSnapshot, requestPackages } from "./packageImports";
import { isUrlSpec, packageClosure, type PackageModules } from "../../shared/packageImports";
import { packageUnits, scriptUnit, siteKey } from "../../shared/siteCode";
import { dlog, dlogLevel } from "../../shared/debugLog";
import { isThenable, moduleSideEffectProblems, rulesProblems, siteProblems, syntaxErrorOf, toastEveryProblems, toRunnableJs } from "../../shared/compile";
import "../../shared/transpile";
import { log, noteRan, getScriptErrors, getScriptTypeErrors, getScriptRuleErrors, getScriptRouteWarnings, setScriptRouteWarnings, bodyObservedSince, bodySkipSince, noteBodySkip } from "./logs";
import { bypassed } from "./bypass";
import { prepareStores, storeOwner } from "./stores";
import { needsReact } from "../../shared/builtins";
import { missedLine } from "../../shared/netTypes";
import { binaryOptedOut, debuggerMissedLine, frameHasHook as pingHook, isLoopbackUrl, missedReason, missedWhat, routeProblem, MISSED_SKIP_TYPES } from "../../shared/missedTap";
import { perf } from "../perfMonitor";
import { resolveParamValues } from "../../shared/scriptDef";
import type { ShippedLib } from "../../shared/scriptImports";
import { autoLayerLabel, isLayer, type ScriptLayers } from "../../shared/route";
import { effectiveStrategy, hookCanSee, indexRoutes, isDebuggerSafeOverlay, isNetKind, isShadowOverlay, isSiteRoute, pageWorld, routeLabel, routeMatches, routeMayMatch, routePatterns, takesBinary, type RouteMeta, type Strategy } from "../../shared/route";
import { originMatchAny } from "../../shared/matcher";
import { SiteRulesManager } from "./siteRules";
import { analyzeScripts, type Analyzed } from "../compileHost";
import { scriptGraph } from "../../shared/moduleGraph";
import { ownsAny } from "./strategies/strategyScripts";
import { recordNetBody } from "../network";
import { netRouteRefs, reportSkipped, setSkipRoutes, stackFor } from "./skipped";
import { correlator } from "./requestCorrelator";
import { overlapHints, winnerOf } from "../../shared/precedence";
import { targetsWebSocket, WS_BLIND, wsUnseen } from "../../shared/websocketLimits";
import { isTabScope } from "../../shared/storeOps";
import { TEXT_TYPES_KEY } from "../settingsFile";
import { DEBUGGER_OVERLAYS_KEY } from "../../shared/settingsJson";
import { getTextTypes, setTextTypes } from "../../shared/bodyKind";
import { packBytes, unpackBytes } from "../../shared/bytesPack";
import type { RequestBody } from "../../shared/requestBody";
import { hasBridgeLink, pushBundleUpdate } from "./bridgePorts";
import { importFiles } from "./importFiles";
import { installPages } from "./pages";
import { pushIsoUpdate, pushPreviewUpdate, revalidateOverlayLinks, setupOverlayLinks, type IsoRun, type OverlayRun } from "./overlayLinks";
import { canRunPanes, onUserScriptsStatus, runSiteUnits, syncUserScripts, userScriptsStatus, type IsoScript, type SiteScript } from "../userScripts";
import { USER_SCRIPTS_OFF, debuggerFriendly, debuggerOverlaysProblem, debuggerPanesProblem, userScriptsProblem, type UserScriptsStatus } from "../../shared/userScriptsStatus";
import { contentHash } from "../../shared/folderSync";
import { reactChunkSource } from "../reactChunk";
import { createSchedules } from "./schedules";
import { sandboxRunner } from "./scheduleRunners";
import { clearToastHistory, dismissToasts, getToastPrefs, muteToasts, restyleToasts, setToastPrefs, showToast, startToastCenter, toastHistory } from "./toastCenter";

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

/** stored scripts with their meta replaced by the analyzed one (real params + imports) */
function withAnalyzedMeta(scripts: Script[], analyzed: Map<string, Analyzed>): Script[] {
    return scripts.map((s) => {
        const a = analyzed.get(s.id);
        return a ? { ...s, meta: { ...a.meta, name: s.meta.name } } : s;
    });
}

/** each script's explicit layers: the user's setting and its package.json `tangitweak.layer` (data files must be loaded) */
async function scriptLayersOf(scripts: Script[]): Promise<Map<string, ScriptLayers>> {
    const user = await loadScriptLayers();
    const read = dataReader(dataFilesSnapshot());
    // a bundle's modules take the setting of its entry (the tweak the user sets)
    const roles = scriptRoles(scripts, dataFilesSnapshot());
    const idOf = new Map(scripts.map((s) => [s.meta.name, s.id]));
    const out = new Map<string, ScriptLayers>();
    for (const s of scripts) {
        const l: ScriptLayers = {};
        const r = roles.get(s.id);
        const u = user[s.id] ?? (r?.role === "module" && r.entry ? user[idOf.get(r.entry) ?? ""] : undefined);
        if (u) l.user = u;
        const pkg = layerOf(bundleOf(s.meta.name, read)?.pkg);
        if (pkg) l.pkg = pkg;
        out.set(s.id, l);
    }
    return out;
}

/** `libsOf(deps)`: the library sources, data files and package modules a set of imports ships (transitively) */
function shippedLibs(pageScripts: Script[], analyzed: Map<string, Analyzed>, dataFiles: { path: string; text: string }[], pkgs: PackageModules, paramValues: { [scriptId: string]: Record<string, any> }): (depNames: Set<string>) => ShippedLib[] {
    const scriptByName = new Map<string, Script>();
    for (const s of pageScripts) if (!scriptByName.has(s.meta.name)) scriptByName.set(s.meta.name, s);
    const dataByPath = new Map<string, { path: string; text: string }>();
    for (const d of dataFiles) if (!dataByPath.has(d.path)) dataByPath.set(d.path, d);
    const builtScriptLib = new Map<string, ShippedLib>();
    return (depNames) => {
        const libs = new Map<string, ShippedLib>();
        const urls = [...depNames].filter(isUrlSpec);
        for (const u of urls) if (pkgs.aliases[u]) libs.set(u, { name: u, alias: pkgs.aliases[u] });
        for (const u of packageClosure(pkgs, urls)) libs.set(u, { name: u, pkg: pkgs.modules[u] });
        for (const depName of depNames) {
            if (isUrlSpec(depName)) continue;
            const lib = scriptByName.get(depName);
            const data = !lib ? dataByPath.get(depName) : undefined;
            if (data && !libs.has(data.path)) libs.set(data.path, { name: data.path, json: data.text });
            if (!lib || libs.has(lib.meta.name)) continue;
            let built = builtScriptLib.get(lib.id);
            if (!built) {
                const defs = analyzed.get(lib.id)?.paramDefs || {};
                const src = toRunnableJs(lib.code);
                const syntaxError = analyzed.get(lib.id)?.syntaxError ?? syntaxErrorOf(lib.code) ?? undefined;
                built = { id: lib.id, name: lib.meta.name, src, ...(syntaxError ? { syntaxError } : {}), params: resolveParamValues(defs, paramValues[lib.id]) };
                builtScriptLib.set(lib.id, built);
            }
            libs.set(lib.meta.name, built);
        }
        return [...libs.values()];
    };
}

/** a shipped library or package module with its user-script unit's key (shared/siteCode.ts) */
const withUnitKey = (l: ShippedLib): ShippedLib => (l.src !== undefined ? { ...l, fk: siteKey(l.name, l.src) } : l.pkg ? { ...l, fk: siteKey(l.name, l.pkg.js) } : l);

/**
 * the user-script registrations of the scripts with onSite handlers
 * (any page's): each script's unit, then its imports' (background/userScripts.ts).
 */
export function siteScripts(scripts: Script[], analyzed: Map<string, Analyzed>, pkgs: PackageModules): SiteScript[] {
    const libsOf = shippedLibs(scripts, analyzed, [], pkgs, {});
    const out: SiteScript[] = [];
    for (const s of scripts) {
        const a = analyzed.get(s.id);
        if (!s.enabled || !a || a.error || !a.meta.active) continue;
        if (!a.meta.routes.some((r) => r.kind === "onDocument" && pageWorld(r) !== "isolated")) continue;
        const units = [scriptUnit(s.meta.name, toRunnableJs(s.code), a.syntaxError)];
        const pkgMods: { url: string; js: string }[] = [];
        for (const l of libsOf(new Set(a.deps))) {
            if (l.src !== undefined) units.push(scriptUnit(l.name, l.src, l.syntaxError));
            else if (l.pkg) pkgMods.push({ url: l.name, js: l.pkg.js });
        }
        if (pkgMods.length) units.push(packageUnits(pkgMods));
        out.push({ id: s.id, units });
    }
    return out;
}

/**
 * the units (shared/siteCode.ts) of a page bundle's onSite code that
 * have one of `keys`: what a hook lacking them asked for.
 */
export function bundleSiteUnits(bundle: { domHandlers: { name: string; src: string; fk?: string; syntaxError?: string }[]; libs: ShippedLib[] }, keys: Set<string>): string[] {
    const units: string[] = [];
    const pkgMods: { url: string; js: string }[] = [];
    for (const h of bundle.domHandlers) if (h.fk && keys.has(h.fk)) units.push(scriptUnit(h.name, h.src, h.syntaxError));
    for (const l of bundle.libs) {
        if (!l.fk || !keys.has(l.fk)) continue;
        if (l.src !== undefined) units.push(scriptUnit(l.name, l.src, l.syntaxError));
        else if (l.pkg) pkgMods.push({ url: l.name, js: l.pkg.js });
    }
    if (pkgMods.length) units.push(packageUnits(pkgMods));
    return units;
}

export interface Pipeline {
    reload(): Promise<void>;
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
                    log(d.tabId, `[debugger] page load ${d.url} left before the debugger attached — re-loaded it through the debugger so it is intercepted`, "info");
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
                        log(d.tabId, wsUnseen(w.name, routeLabel(w.route), w.strategy, d.url), "warn", w.id, "missed", d.url, d.requestId);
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
                log(d.tabId, missedLine(w.name, routeLabel(w.route), d.url, missedWhat(d.type), reason), "warn", w.id, "missed", d.url, d.requestId);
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
                    log(tabId, `[${name}] onSite update needs a page reload to run the new code`, "warn", id);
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
                    log(d.tabId, debuggerMissedLine(what, d.url, names, d.fromCache), "warn");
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
        dlogLevel("pipeline", "debug", "onBeforeRequest", { url: details.url, type: details.type, tabId: details.tabId });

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
                log(details.tabId, `redirected ${details.url} → ${disposition.url}`, "info");
                return { redirectUrl: disposition.url };
            }
            case "cancel": {
                log(details.tabId, `blocked ${details.url}`, "info");
                return { cancel: true };
            }
            case "needsCdp": {
                dlogLevel("pipeline", "debug", "needsCdp → attach", { url: details.url, tabId: details.tabId });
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
                log(-1, `[extension] cannot register blocking ${event} listener — the "extension" strategy is inactive in this browser: ${e?.message || e}`, "error");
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
            log(details.tabId, `[extension] ${msg}${details.url !== t.url ? ` (originally ${t.url})` : ""}`, level);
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
            log(t?.tabId ?? -1, `[extension] the browser IGNORED this extension's "${d.action}"${t ? ` for ${t.url}` : ""} — another extension's change to the same request took precedence (disable other request-modifying extensions, e.g. a second TangiTweak install)`, "warn");
        });
    } else {
        dlog("pipeline", "Chrome MV3: no blocking webRequest — the page strategy carries page fetch/XHR; the debugger or helper strategy carries browser-initiated loads");
    }

    // ---- manager protocol ----
    type HookBundleResult = {
        bundle: {
            count: number;
            routes: RouteMeta[];
            textTypes: readonly string[];
            domHandlers: { scriptId: string; name: string; src: string; params: Record<string, any>; v: string; fk?: string; depFks?: string[]; codeHash?: string; layers?: ScriptLayers }[];
            isoHandlers: { scriptId: string; name: string; shadowOverlay?: boolean | "all" }[];
            overlays: { scriptId: string; name: string; routes: RouteMeta[]; codeHash: string; fullPage?: boolean; debuggerSafe?: boolean; react?: boolean }[];
            libs: ShippedLib[];
            rev: string;
            isoOff?: string;
            siteOff?: string;
            siteNoExecute?: boolean;
            site?: { scriptId: string; name: string; debuggerSafe: boolean; cspNonce?: string; exclude: string[] };
            shadowPanes?: boolean;
        };
        overlayRuns: Map<string, OverlayRun>;
        isoRuns: Map<string, IsoRun>;
        previewWhy: string;
    };

    interface CompiledScriptInfo {
        src: string;
        params: Record<string, any>;
        v: string;
        deps: Set<string>;
        libs: ShippedLib[];
        isoCodeHash: string;
        isoCodeHashAll: string;
        overlayReact: boolean;
        overlayCodeHash: string;
    }

    interface ActiveEntry {
        s: Script;
        a: Analyzed;
        hasIsoCandidate: boolean;
    }

    interface BundleSnapshot {
        pkgsSig: string;
        textTypes: readonly string[];
        shadowAll: boolean;
        shadowPanesBase: boolean;
        usOk: boolean;
        pageScripts: Script[];
        scriptById: Map<string, Script>;
        paramValues: { [scriptId: string]: Record<string, any> };
        analyzed: Map<string, Analyzed>;
        pkgs: PackageModules;
        layers: Map<string, ScriptLayers>;
        libsOf: (depNames: Set<string>) => ShippedLib[];
        activeEntries: ActiveEntry[];
        isoCandidates: ActiveEntry[];
        compiled: Map<string, CompiledScriptInfo>;
        bundleCache: Map<string, HookBundleResult>;
        isoCache: Map<string, Map<string, IsoRun>>;
    }

    const BUNDLE_CACHE_MAX = 200;
    let snapshotGen = 0;
    let snapshot: BundleSnapshot | null = null;
    let snapshotStale = false;
    let snapshotPending: { gen: number; promise: Promise<BundleSnapshot> } | null = null;

    function invalidateSnapshot(): void {
        snapshotGen++;
        snapshotStale = true;
        snapshotPending = null;
    }

    function makeBundleSnapshot(
        pageScripts: Script[],
        paramValues: { [scriptId: string]: Record<string, any> },
        analyzed: Map<string, Analyzed>,
        dataFiles: { path: string; text: string }[],
        pkgs: PackageModules,
        layers: Map<string, ScriptLayers>,
        usStatus: UserScriptsStatus
    ): BundleSnapshot {
        const friendly = debuggerFriendly(debuggerOverlays, usStatus, canRunPanes());
        const shadowAll = friendly.overlays;
        const scriptById = new Map<string, Script>();
        const activeEntries: ActiveEntry[] = [];
        const isoCandidates: ActiveEntry[] = [];
        for (const s of pageScripts) {
            scriptById.set(s.id, s);
            if (!s.enabled) continue;
            const a = analyzed.get(s.id);
            if (!a || a.error || !a.meta.active) continue;
            const hasIsoCandidate = a.meta.routes.some(
                (r) => (r.kind === "onDocument" && pageWorld(r) === "isolated") || (r.kind === "onOverlay" && !isSiteRoute(r) && isShadowOverlay(r, shadowAll))
            );
            const entry: ActiveEntry = { s, a, hasIsoCandidate };
            activeEntries.push(entry);
            if (hasIsoCandidate) isoCandidates.push(entry);
        }
        return {
            pkgsSig: packagesSig(),
            textTypes: getTextTypes(),
            shadowAll,
            shadowPanesBase: friendly.panes,
            usOk: usStatus === "ok",
            pageScripts,
            scriptById,
            paramValues,
            analyzed,
            pkgs,
            layers,
            libsOf: shippedLibs(pageScripts, analyzed, dataFiles, pkgs, paramValues),
            activeEntries,
            isoCandidates,
            compiled: new Map(),
            bundleCache: new Map(),
            isoCache: new Map(),
        };
    }

    function getCompiled(snap: BundleSnapshot, s: Script, a: Analyzed): CompiledScriptInfo {
        let info = snap.compiled.get(s.id);
        if (info) return info;
        const src = toRunnableJs(s.code);
        const params = resolveParamValues(a.paramDefs || {}, snap.paramValues[s.id]);
        const v = contentHash(JSON.stringify([src, params]));
        const deps = new Set(a.deps);
        const libs = snap.libsOf(deps);
        const libParts = libs.map((l) => [l.name, l.src ?? l.json ?? l.alias ?? ""]);
        const isoCodeHash = contentHash(JSON.stringify([src, params, libParts]));
        const isoCodeHashAll = contentHash(JSON.stringify([src, params, libParts, "all"]));
        const overlayReact = needsReact([s.code, src, ...libs.map((l) => l.src ?? "")], snap.pkgs);
        info = { src, params, v, deps, libs, isoCodeHash, isoCodeHashAll, overlayReact, overlayCodeHash: isoCodeHash };
        snap.compiled.set(s.id, info);
        return info;
    }

    async function getSnapshot(): Promise<BundleSnapshot> {
        if (snapshot && !snapshotStale && snapshot.pkgsSig === packagesSig()) return snapshot;
        if (reloadInFlight) {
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
            const built = makeBundleSnapshot(pageScripts, paramValues, analyzed, dataFiles, pkgs, layers, usStatus);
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
        const snap = await getSnapshot();
        const key = `${top ? 1 : 0}\0${url}`;
        const hit = snap.isoCache.get(key);
        if (hit) return hit;
        const isoRuns = new Map<string, IsoRun>();
        for (const { s, a } of snap.isoCandidates) {
            let iso = false;
            let shadowOver = false;
            let hasOverlay = false;
            for (const r of a.meta.routes) {
                if (r.kind === "onDocument") {
                    if (pageWorld(r) === "isolated" && routeMayMatch(r, url)) iso = true;
                } else if (r.kind === "onOverlay" && top && routeMayMatch(r, url) && !isSiteRoute(r)) {
                    if (isShadowOverlay(r, snap.shadowAll)) {
                        shadowOver = true;
                        iso = true;
                    } else {
                        hasOverlay = true;
                    }
                }
            }
            if (!iso) continue;
            const c = getCompiled(snap, s, a);
            const shadowOverlay = shadowOver ? (snap.shadowAll ? ("all" as const) : true) : undefined;
            isoRuns.set(s.id, {
                name: s.meta.name,
                src: c.src,
                siteV: c.v,
                params: c.params,
                libs: c.libs,
                codeHash: shadowOverlay === "all" ? c.isoCodeHashAll : c.isoCodeHash,
                overlay: hasOverlay,
                ...(shadowOverlay ? { shadowOverlay } : {}),
            });
        }
        if (snap.isoCache.size >= BUNDLE_CACHE_MAX) snap.isoCache.clear();
        snap.isoCache.set(key, isoRuns);
        return isoRuns;
    }

    /**
     * What a page's hook and bridge get (getHookBundle), for `url`. Network
     * handlers run in the background (the hook is eval-free and immune to
     * page CSP): the page gets only the ROUTES of hook-owned handlers, so it
     * touches fetch/XHR to those and leaves everything else native. onPage
     * handlers need the page's window: their scripts' FULL sources ship
     * (top-level helpers/closures survive), compiled in the MAIN world when
     * the page CSP allows, else in the bridge. Overlays (top frame only)
     * ship as routes and a code hash; their code goes to the overlay frame
     * over the bridge's port (`overlayRuns`, overlayLinks.ts).
     *
     * `preview` (the Editor's Preview tab): only that script's overlay,
     * with every onOverlay route — matching `url` or not, enabled or not.
     * `pane`: only that script's overlay run, for its toast panes' frames
     * (it must be enabled and have a `tweak.toastPane`; onOverlay routes don't matter).
     */
    async function hookBundle(url: string, top: boolean, preview?: string, pane?: boolean | "preview", tabId?: number): Promise<HookBundleResult> {
        const t0 = performance.now();
        const activeSite = preview === undefined && !pane && top && typeof tabId === "number" ? (await siteRules.ensureReady(), siteRules.activeForTab(url, tabId)) : null;
        const snap = await getSnapshot();
        const cacheKey = preview === undefined && !pane
            ? `${top ? 1 : 0}\0${activeSite ? `${activeSite.scriptId}:${activeSite.debuggerSafe ? 1 : 0}` : ""}\0${url}`
            : undefined;
        if (cacheKey) {
            const cached = snap.bundleCache.get(cacheKey);
            if (cached) {
                dlogLevel("compile", "debug", `timing: page bundle for ${url.slice(0, 80)} — ${Math.round(performance.now() - t0)} ms (cached)`);
                return cached;
            }
        }
        // onSite scripts (hook.ts; the bridge when CSP blocks eval)
        // `v`: the onSite code's version — onPage code tags its calls with it, and the hook waits for that version (hook.ts answerCall)
        // `layers`: the script's explicit layers, for the order of its ctx.patch chains (runLifecycle.ts)
        const domHandlers: { scriptId: string; name: string; src: string; params: Record<string, any>; v: string; fk?: string; depFks?: string[]; codeHash?: string; layers?: ScriptLayers }[] = [];
        // onPage scripts (and opt-in debuggerSafe onOverlay scripts): never shipped to the page's own world.
        // They run in chrome.userScripts worlds that load the code from the owner (`isoRuns`)
        const isoHandlers: { scriptId: string; name: string; shadowOverlay?: boolean | "all" }[] = [];
        const isoRuns = new Map<string, IsoRun>();
        // onOverlay / tweak.site routes only — overlay code never goes through the page
        const overlays: { scriptId: string; name: string; routes: RouteMeta[]; codeHash: string; fullPage?: boolean; debuggerSafe?: boolean; react?: boolean }[] = [];
        const overlayRuns = new Map<string, OverlayRun>();
        const routes: RouteMeta[] = [];
        const shadowAll = snap.shadowAll;
        // and the top frame's toast panes in the page, not an overlay.html frame
        const shadowPanes = snap.shadowPanesBase && top && preview === undefined;
        const mainDeps = new Set<string>();
        const mainCompiled = new Map<string, CompiledScriptInfo>();
        let previewWhy = "no such script";

        if (preview !== undefined || pane) {
            for (const s of snap.pageScripts) {
                const a = snap.analyzed.get(s.id);
                if (preview !== undefined) {
                    if (s.id !== preview) continue;
                    previewWhy = !a || a.error ? "the script doesn't compile" : pane ? "the script has no tweak.toastPane" : "the script has no overlay or site handler (tweak.onOverlay / tweak.site)";
                    if (pane === true && !s.enabled) {
                        previewWhy = "the script is off";
                        continue;
                    }
                } else if (!s.enabled) continue;
                if (pane) {
                    if (a && !a.error && a.meta.toast?.panes?.length) {
                        const c = getCompiled(snap, s, a);
                        overlays.push({ scriptId: s.id, name: s.meta.name, routes: [], codeHash: c.overlayCodeHash, ...(c.overlayReact ? { react: true } : {}) });
                        overlayRuns.set(s.id, { name: s.meta.name, code: c.src, routes: [], params: c.params, libs: c.libs, react: c.overlayReact, codeHash: c.overlayCodeHash, panes: [...a.meta.toast.panes] });
                    }
                    continue;
                }
                if (!a || a.error || !a.meta.active) continue;
                const over = a.meta.routes.filter((r) => r.kind === "onOverlay");
                if (over.length) {
                    const fullPage = over.some(isSiteRoute);
                    const c = getCompiled(snap, s, a);
                    overlays.push({ scriptId: s.id, name: s.meta.name, routes: over, codeHash: c.overlayCodeHash, ...(fullPage ? { fullPage: true } : {}), ...(c.overlayReact ? { react: true } : {}) });
                    overlayRuns.set(s.id, {
                        name: s.meta.name,
                        code: c.src,
                        routes: over,
                        params: c.params,
                        libs: c.libs,
                        react: c.overlayReact,
                        codeHash: c.overlayCodeHash,
                        ...(fullPage ? { fullPage: true } : {}),
                    });
                }
            }
        } else {
            for (const { s, a } of snap.activeEntries) {
                let main = false;
                let iso = false;
                let shadowOver = false;
                const over: RouteMeta[] = [];
                const siteOver: RouteMeta[] = [];
                for (const r of a.meta.routes) {
                    if (r.kind === "onDocument") {
                        // a route that follows in-place navigation ships wherever its origin matches
                        if (!routeMayMatch(r, url)) continue;
                        if (pageWorld(r) === "isolated") iso = true;
                        else main = true;
                    } else if (r.kind === "onOverlay") {
                        if (top && routeMayMatch(r, url)) {
                            if (isSiteRoute(r)) {
                                if (activeSite && activeSite.scriptId === s.id) siteOver.push(r);
                            } else if (isShadowOverlay(r, shadowAll)) {
                                shadowOver = true;
                                iso = true;
                            } else {
                                over.push(r);
                            }
                        }
                    } else if (r.kind !== "onResponseHeaders" && effectiveStrategy(r) === "page" && hookCanSee(r)) routes.push(r);
                }
                const combinedOver = [...over, ...siteOver];
                const c = combinedOver.length || main || iso ? getCompiled(snap, s, a) : undefined;
                if (combinedOver.length && c) {
                    const fullPage = siteOver.length > 0;
                    const debuggerSafe = fullPage && !!activeSite?.debuggerSafe;
                    overlays.push({ scriptId: s.id, name: s.meta.name, routes: combinedOver, codeHash: c.overlayCodeHash, ...(fullPage ? { fullPage: true } : {}), ...(debuggerSafe ? { debuggerSafe: true } : {}), ...(c.overlayReact ? { react: true } : {}) });
                    overlayRuns.set(s.id, {
                        name: s.meta.name,
                        code: c.src,
                        routes: combinedOver,
                        params: c.params,
                        libs: c.libs,
                        react: c.overlayReact,
                        codeHash: c.overlayCodeHash,
                        ...(fullPage ? { fullPage: true } : {}),
                        ...(debuggerSafe ? { debuggerSafe: true } : {}),
                    });
                }
                if ((!main && !iso) || !c) continue;
                const h = { scriptId: s.id, name: s.meta.name, src: c.src, params: c.params, v: c.v };
                if (main) {
                    domHandlers.push(h);
                    mainCompiled.set(s.id, c);
                    for (const d of c.deps) mainDeps.add(d);
                }
                const shadowOverlay = shadowOver ? (shadowAll ? ("all" as const) : true) : undefined;
                if (iso) {
                    isoHandlers.push({ scriptId: s.id, name: s.meta.name, ...(shadowOverlay ? { shadowOverlay } : {}) });
                    isoRuns.set(s.id, {
                        name: s.meta.name,
                        src: c.src,
                        siteV: c.v,
                        params: c.params,
                        libs: c.libs,
                        codeHash: shadowOverlay === "all" ? c.isoCodeHashAll : c.isoCodeHash,
                        overlay: !!combinedOver.length,
                        ...(shadowOverlay ? { shadowOverlay } : {}),
                    });
                }
            }
        }
        // the onSite code itself comes as user scripts — the hook finds each unit by its key
        const libs = mainDeps.size ? snap.libsOf(mainDeps).map(withUnitKey) : [];
        const libFk = new Map<string, string>();
        for (const l of libs) if (l.fk) libFk.set(l.name, l.fk);
        const libRev = (l: ShippedLib) => [l.name, siteKey(l.name, l.src ?? l.pkg?.js ?? l.json ?? l.alias ?? ""), l.params, l.syntaxError ?? ""];
        if (domHandlers.length) {
            for (const h of domHandlers) {
                const l = snap.layers.get(h.scriptId);
                if (l?.user || l?.pkg) h.layers = l;
            }
        }
        for (const h of domHandlers) {
            h.fk = siteKey(h.name, h.src);
            const c = mainCompiled.get(h.scriptId);
            const depLibs = c ? c.libs : [];
            if (c) {
                const fks: string[] = [];
                for (const l of depLibs) {
                    const fk = libFk.get(l.name);
                    if (fk) fks.push(fk);
                }
                h.depFks = fks;
            }
            // skip re-running untouched onSite scripts on unrelated saves (compare code, params, layers and imported libs)
            h.codeHash = contentHash(JSON.stringify([h.name, h.src, h.params, h.layers ?? null, depLibs.map(libRev)]));
        }
        // without user scripts: the overlay's calls into isolated code say why at once
        const isoOff = isoRuns.size && !snap.usOk ? USER_SCRIPTS_OFF : undefined;
        // without user scripts: no onSite code either (the hook answers calls into it with why)
        const siteOff = domHandlers.length && !snap.usOk ? USER_SCRIPTS_OFF : undefined;
        // without userScripts.execute (Chrome < 135): missing units can't be pushed into an open page
        const siteNoExecute = domHandlers.length && !siteOff && !canRunPanes() ? true : undefined;
        const siteOverlay = activeSite && overlays.find((o) => o.scriptId === activeSite.scriptId && o.fullPage);
        const siteInfo = siteOverlay && activeSite
            ? {
                  scriptId: activeSite.scriptId,
                  name: activeSite.scriptName,
                  debuggerSafe: activeSite.debuggerSafe,
                  ...(activeSite.debuggerSafe ? { cspNonce: await siteRules.getCspNonce() } : {}),
                  exclude: activeSite.route.exclude || [],
              }
            : undefined;
        // what a frame runs from this bundle (its overlays apart: they carry their own code hash): a page back from the back/forward cache compares it
        const rev = contentHash(JSON.stringify([routes, snap.textTypes, domHandlers.map((h) => [h.scriptId, h.v]), libs.map(libRev), isoHandlers.map((h) => [h.scriptId, h.shadowOverlay ?? false]), isoOff, siteOff, siteInfo?.scriptId ?? null, !!siteInfo?.debuggerSafe, shadowPanes]));
        const result: HookBundleResult = { bundle: { count: routes.length, routes, textTypes: snap.textTypes, domHandlers, isoHandlers, overlays, libs, rev, ...(isoOff ? { isoOff } : {}), ...(siteOff ? { siteOff } : {}), ...(siteNoExecute ? { siteNoExecute } : {}), ...(siteInfo ? { site: siteInfo } : {}), ...(shadowPanes ? { shadowPanes } : {}) }, overlayRuns, isoRuns, previewWhy };
        if (cacheKey) {
            if (snap.bundleCache.size >= BUNDLE_CACHE_MAX) snap.bundleCache.clear();
            snap.bundleCache.set(cacheKey, result);
        }
        dlogLevel("compile", "debug", `timing: page bundle for ${url.slice(0, 80)} — ${Math.round(performance.now() - t0)} ms`);
        return result;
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
        log: (tabId, s, level, msg, ctx) => log(tabId, msg, level, s, undefined, undefined, undefined, ctx),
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
        if (msg && msg.type === "listScripts") {
            listScripts().then(async (scripts) => {
                // scripts saved before params existed have no stored
                // paramDefs — compile them on the fly so the UI can offer ⚙
                // (with every script: imported param definitions resolve)
                const missing = scripts.some((s) => s.paramDefs === undefined);
                const analyzed = missing ? await analyzeScripts(scripts.map((s) => ({ id: s.id, name: s.meta.name, code: s.code, updatedAt: s.updatedAt })), await loadAllParamValues()) : new Map<string, Analyzed>();
                const [errors, typeErrors, ruleErrors, routeWarnings, dataFiles, installedPkgs] = await Promise.all([
                    getScriptErrors(),
                    getScriptTypeErrors(),
                    getScriptRuleErrors(),
                    getScriptRouteWarnings(),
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
                        };
                    })
                );
            });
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
            void (async () => {
                // optimistic concurrency: the editor sends the text it loaded;
                // refuse when the stored copy has moved on since
                if (typeof msg.base === "string" && msg.id) {
                    const cur = await getScript(msg.id);
                    if (!cur) return { conflict: "deleted" };
                    if (cur.code !== msg.base && cur.code !== msg.code) return { conflict: "changed", code: cur.code };
                }
                return saveScript({
                id: msg.id || newId(),
                code: msg.code,
                name: msg.name,
                    enabled: msg.enabled,
                });
            })()
                .then((s) => sendResponse(s))
                .catch((e) => sendResponse({ error: String(e) }));
            return true;
        }
        // data files and folders (the Editor's explorer); changes notify like
        // script changes (chrome.storage resDataFiles / resFolders)
        if (msg && msg.type === "listDataFiles") {
            listDataFiles().then((files) => sendResponse(files));
            return true;
        }
        if (msg && msg.type === "listFolders") {
            listFolders().then((folders) => sendResponse(folders));
            return true;
        }
        if (msg && msg.type === "saveDataFile") {
            void (async () => {
                // optimistic concurrency like saveScript: `base` is the text the editor loaded
                if (typeof msg.base === "string" && msg.id) {
                    const cur = await getDataFile(msg.id);
                    if (!cur) return { conflict: "deleted" };
                    if (cur.text !== msg.base && cur.text !== msg.text) return { conflict: "changed", text: cur.text };
                }
                return saveDataFile({ id: msg.id, path: msg.path, text: msg.text });
            })()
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
            deleteDataFile(msg.id).then(() => sendResponse({}));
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
            deleteScript(msg.id).then(() => sendResponse({}));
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
            setEnabled(msg.id, msg.enabled).then(() => sendResponse({}));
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
                // proactively push missing onSite units only when explicitly asked (hot updates, bfcache restores);
                // initial loads and non-HTTP(S) frames let the hook check what it actually lacks via `units?`
                const needPush = msg.pushUnits === true;
                if (needPush && typeof tabId === "number" && tabId >= 0 && bundle.domHandlers.length > 0 && !bundle.siteOff && canRunPanes()) {
                    const have = new Set<string>(Array.isArray(msg.have) ? msg.have.filter((k: unknown): k is string => typeof k === "string") : []);
                    const missing = new Set<string>();
                    for (const d of bundle.domHandlers) if (d.fk && !have.has(d.fk)) missing.add(d.fk);
                    for (const l of bundle.libs) if (l.fk && !have.has(l.fk)) missing.add(l.fk);
                    const units = bundleSiteUnits(bundle, missing);
                    if (units.length) {
                        const exec = runSiteUnits(
                            { tabId, frameId: sender.frameId ?? 0, documentId: (sender as any).documentId },
                            units,
                            !!sender.tab?.active
                        ).catch((e: any) => dlogLevel("userScripts", "debug", `proactive onSite push failed for tab ${tabId}: ${e?.message || e}`));
                        // wait briefly so units land before status; a paused/dialog tab falls back to `units?`
                        await Promise.race([exec, new Promise<void>((r) => setTimeout(r, 250))]);
                    }
                }
                dlogLevel("pipeline", "debug", "getHookBundle responding", { routes: bundle.count, dom: bundle.domHandlers.length, iso: bundle.isoHandlers.length, overlays: bundle.overlays.length, url });
                sendResponse(bundle);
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
            const keys = new Set<string>(msg.keys.filter((k: unknown) => typeof k === "string"));
            const top = sender.frameId === 0 || sender.frameId === undefined;
            void (async () => {
                try {
                    const { bundle } = await hookBundle(msg.url || "", top, undefined, undefined, tabId);
                    if (typeof msg.rev === "string" && bundle.rev !== msg.rev) {
                        sendResponse({ status: "refresh", bundle });
                        return;
                    }
                    if (!canRunPanes()) {
                        sendResponse({ status: "reload" });
                        return;
                    }
                    const units = bundleSiteUnits(bundle, keys);
                    if (!units.length) {
                        sendResponse({ status: "ok" });
                        return;
                    }
                    await runSiteUnits({ tabId, frameId: sender.frameId ?? 0, documentId: (sender as any).documentId }, units, !!sender.tab?.active);
                    sendResponse({ status: "ok" });
                } catch (e: any) {
                    dlogLevel("userScripts", "debug", `onSite code didn't reach tab ${tabId}: ${e?.message || e}`);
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
            scriptStorageGet(msg.scriptId, msg.key).then((value: any) => sendResponse({ value }));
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
            })();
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
            })();
            return true;
        }
        if (msg && msg.type === "setScriptLayer") {
            void (async () => {
                const layer = isLayer(msg.layer) ? msg.layer : undefined;
                const s = (await listScripts()).find((x) => x.id === msg.scriptId);
                if (s) {
                    await setScriptLayer(s.id, layer);
                    log(-1, `[${s.meta.name}] layer = ${layer ?? "automatic"}`, "info", s.id);
                }
                sendResponse({});
            })();
            return true;
        }
        if (msg && msg.type === "setScriptParam") {
            void (async () => {
                const scripts = await listScripts();
                const s = scripts.find((x) => x.id === msg.scriptId);
                if (s) {
                    await setParamValue(s.id, msg.key, msg.value);
                    log(-1, `[${s.meta.name}] param ${msg.key} = ${JSON.stringify(msg.value)}`, "info", s.id);
                }
                sendResponse({});
            })();
            return true;
        }
        if (msg && msg.type === "scriptParamSet") {
            setParamFromCode(msg.scriptId, msg.key, msg.value, msg.lib).then(() => sendResponse({}), () => sendResponse({}));
            return true;
        }
        if (msg && msg.type === "scriptStorageSet") {
            scriptStorageSet(msg.scriptId, msg.key, msg.value).then(() => sendResponse({}));
            return true;
        }
        // page strategy (page fetch/XHR) — bodies recorded for the Network tab
        if (msg && msg.type === "runRequestDecision") {
            dlogLevel("pipeline", "debug", `runRequestDecision ${msg.url}`);
            const tabId = sender?.tab?.id ?? -1;
            const method = msg.method || "GET";
            pageStrategy.runRequestDecision(msg.url, method, tabId, pageRequestBody(msg)).then((r) => {
                reportSkipped(tabId, { url: msg.url, method, type: "xmlhttprequest" }, winnerOf(r, "page"));
                if (r?.kind === "respond") recordNetBody({ tabId, url: msg.url, method, modified: r.content, mime: r.mime, status: r.status || 200 });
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
    interface PageScriptSig {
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
    let reloadSeq = 0;
    let reloadInFlight: Promise<void> | null = null;
    let reloadDirty = false;
    /** the last full reload's browser rules (installed asynchronously) */
    let rulesApplied: Promise<unknown> = Promise.resolve();
    /** enabled scripts with onPage or onSite code, which needs user scripts (the Editor's "user scripts are off" banner) */
    let userScriptCount = 0;
    /** last applied subsystem signatures for change-set-scoped reloads */
    let prevReload: {
        rulesSig: string;
        siteRulesSig: string;
        userScriptsSig: string;
        isoSigs: Map<string, string>;
        pageGlobalSig: string;
        pageScripts: Map<string, PageScriptSig>;
        pageOrderIds: string[];
    } | null = null;
    /** reload and wait until the current scripts are fully applied, rules included */
    async function settle(): Promise<void> {
        await reload();
        while (reloadInFlight || reloadDirty) await reloadInFlight;
        await rulesApplied.catch(() => {});
    }
    /** single-flight coalesced reload: concurrent triggers share one pass and run at most one trailing pass */
    function reload(): Promise<void> {
        reloadSeq++;
        reloadDirty = true;
        if (!reloadInFlight) {
            const end = beginBusy("pipeline:reload");
            reloadInFlight = (async () => {
                try {
                    while (reloadDirty) {
                        reloadDirty = false;
                        await reloadNow(reloadSeq);
                    }
                } finally {
                    reloadInFlight = null;
                    void rulesApplied.catch(() => {}).then(end);
                }
            })();
        }
        return reloadInFlight;
    }
    function notifyAffectedTabs(broadcastAll: boolean, allFrames: boolean, affectedPatterns: string[]): void {
        const matchesUrl = (url: string | undefined): boolean => broadcastAll || !url || originMatchAny(affectedPatterns, url);
        chrome.tabs.query({}, (tabs) => {
            for (const t of tabs || []) {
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
        });
    }
    async function reloadNow(seq: number): Promise<void> {
        invalidateSnapshot();
        const snapGen = snapshotGen;
        const t0 = performance.now();
        await loadTextTypes();
        await loadDataFiles();
        await loadPackages();
        const stored = await listScripts();
        const paramValues = await loadAllParamValues();
        await prepareStores(stored.map((s) => s.id));
        // routes come from running each script's top level with its real
        // params and imports (stored meta had imports stubbed). This
        // also warms the analyze cache so the next getHookBundle is served
        // without waking the sandbox (keeps onDocument document_start early).
        let scripts = stored;
        let analyzed: Map<string, Analyzed> | undefined;
        const t1 = performance.now();
        try {
            analyzed = await analyzeScripts(stored.map((s) => ({ id: s.id, name: s.meta.name, code: s.code, updatedAt: s.updatedAt })), paramValues);
            scripts = withAnalyzedMeta(stored, analyzed);
        } catch (e: any) {
            dlogLevel("pipeline", "warn", `script analysis failed, using saved routes: ${e?.message || e}`);
        }
        const layers = await scriptLayersOf(scripts);
        scripts = scripts.map((s) => ({ ...s, layers: layers.get(s.id) }));
        const isoScripts: IsoScript[] = scripts
            .filter((x) => x.enabled && x.meta.active)
            .map((x) => ({ id: x.id, routes: (x.meta.routes || []).filter((r) => (r.kind === "onDocument" && pageWorld(r) === "isolated") || isShadowOverlay(r, debuggerOverlays)) }))
            .filter((x) => x.routes.length);
        // onSite code: user scripts in the page's world
        const site = analyzed ? siteScripts(stored, analyzed, packagesSnapshot()) : [];
        const usStatus = isoScripts.length || site.length || debuggerOverlays ? await userScriptsStatus(true) : "ok";
        if (reloadDirty || seq !== reloadSeq) return; // coalesced: a newer trigger will apply the latest state
        if (analyzed && analyzed.size === stored.length && snapGen === snapshotGen) {
            snapshot = makeBundleSnapshot(stored, paramValues, analyzed, dataFilesSnapshot(), packagesSnapshot(), layers, usStatus);
            snapshotStale = false;
        }
        const analyzedDeps = new Map<string, string[]>();
        if (analyzed) for (const [id, a] of analyzed) analyzedDeps.set(id, a.deps);
        const graph = scriptGraph(
            stored.map((s) => ({ id: s.id, name: s.meta.name, code: s.code })),
            paramValues,
            dataFilesSnapshot(),
            packagesSnapshot(),
            analyzedDeps
        );
        const rulesSig = JSON.stringify(
            scripts
                .filter((s) => s.enabled && s.meta.active && ownsAny(s, "rules"))
                .map((s) => [s.id, s.meta.name, graph.sigs.get(s.id), s.layers ?? null])
        );
        const siteRulesSig = JSON.stringify(
            scripts
                .filter((s) => s.enabled && s.meta.active)
                .map((s) => [s.id, s.meta.name, (s.meta.routes || []).filter(isSiteRoute)])
                .filter(([, , rs]) => (rs as RouteMeta[]).length > 0)
        );
        const userScriptsSig = JSON.stringify([usStatus, debuggerOverlays, isoScripts, analyzed ? site : null]);
        const isoSigs = new Map<string, string>();
        for (const iso of isoScripts) isoSigs.set(iso.id, JSON.stringify([iso.routes, graph.sigs.get(iso.id), debuggerOverlays]));
        const changedIsoIds = new Set<string>();
        for (const [id, sig] of isoSigs) if (!prevReload || prevReload.isoSigs.get(id) !== sig) changedIsoIds.add(id);
        if (prevReload) for (const id of prevReload.isoSigs.keys()) if (!isoSigs.has(id)) changedIsoIds.add(id);
        const pageGlobalSig = JSON.stringify([getTextTypes(), debuggerOverlays, usStatus]);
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
                    ? JSON.stringify([s.meta.name, graph.sigs.get(s.id), s.layers ?? null, docRoutes, s.meta.toast?.panes ?? null])
                    : isoRoutes.length
                      ? JSON.stringify([s.meta.name, isoRoutes])
                      : "";
            const pageNetSig = JSON.stringify(pageNetRoutes);
            const urls = docRoutes.flatMap((r) => routePatterns(r.url));
            const topOnly = !hasPane && !rs.some((r) => r.kind === "onDocument");
            pageScripts.set(s.id, { docSig, pageNetSig, hasPageNet, hasPane, urls, topOnly });
            pageOrderIds.push(s.id);
        }
        const isBoot = !prevReload;
        const rulesChanged = isBoot || rulesSig !== prevReload!.rulesSig;
        const siteRulesChanged = isBoot || siteRulesSig !== prevReload!.siteRulesSig;
        const userScriptsChanged = isBoot || userScriptsSig !== prevReload!.userScriptsSig;
        let broadcastAll = !isBoot && pageGlobalSig !== prevReload!.pageGlobalSig;
        let allFrames = broadcastAll;
        const affectedPatternSet = new Set<string>();
        let pageFacingChanged = isBoot || broadcastAll;
        if (!isBoot) {
            // Only flag scripts whose relative order among surviving scripts actually changed
            // (adding/removing/toggling an unrelated script must not shift broad scripts below it).
            const prevCommon = prevReload!.pageOrderIds.filter((id) => pageScripts.has(id));
            const nextCommon = pageOrderIds.filter((id) => prevReload!.pageScripts.has(id));
            const reorderedIds = new Set<string>();
            for (let i = 0; i < prevCommon.length; i++) {
                if (prevCommon[i] !== nextCommon[i]) {
                    reorderedIds.add(prevCommon[i]);
                    reorderedIds.add(nextCommon[i]);
                }
            }
            const ids = new Set([...prevReload!.pageScripts.keys(), ...pageScripts.keys()]);
            for (const id of ids) {
                const before = prevReload!.pageScripts.get(id);
                const after = pageScripts.get(id);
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
        const affectedPatterns = [...affectedPatternSet];
        prevReload = { rulesSig, siteRulesSig, userScriptsSig, isoSigs, pageGlobalSig, pageScripts, pageOrderIds };

        dlog("pipeline", "reload", { total: scripts.length, enabled: scripts.filter((x) => x.enabled).map((x) => x.meta.name) });
        const t2 = performance.now();
        extensionStrategy.reload(scripts, paramValues);
        pageStrategy.reload(scripts, paramValues);
        cdp.reload(scripts, paramValues);
        helperStrategy.reload(scripts, paramValues);
        const prevRulesApplied = rulesApplied;
        rulesApplied = Promise.all([
            rulesChanged ? rulesStrategy.reload(scripts, paramValues) : prevRulesApplied,
            siteRulesChanged ? siteRules.reload(scripts) : Promise.resolve(),
        ]);
        // toasts of tweaks turned off or deleted go; the others take a changed toastStyle
        const wasOn = [...toastScripts.values()].filter((x) => x.enabled).map((x) => x.id);
        toastScripts = new Map(scripts.map((x) => [x.id, x]));
        for (const id of wasOn) if (!toastScripts.get(id)?.enabled) dismissToasts(id);
        for (const x of scripts) if (x.enabled) restyleToasts(x.id, x.meta.toast?.style);
        void schedules.reload(scripts, paramValues).catch((e: any) => dlogLevel("pipeline", "warn", `schedules: ${e?.message || e}`));
        dlogLevel("compile", "debug", `timing: reload — ${Math.round(performance.now() - t0)} ms (load ${Math.round(t1 - t0)}, analyze ${Math.round(t2 - t1)}, strategies ${Math.round(performance.now() - t2)})`);
        refreshBodyWatch(scripts);
        setSkipRoutes(scripts);
        warnRoutes(scripts, usStatus);
        userScriptCount = new Set([...isoScripts, ...site].map((x) => x.id)).size;
        // onPage and onSite code: (un)register user scripts only when registrations changed; wake only changed isolated worlds
        if (userScriptsChanged) {
            void syncUserScripts(isoScripts, analyzed ? site : undefined).then(() => {
                if (changedIsoIds.size) pushIsoUpdate(changedIsoIds);
            });
        } else if (changedIsoIds.size) {
            pushIsoUpdate(changedIsoIds);
        }

        // HOT RELOAD: push the new bundle only to tabs/frames whose URL matches the changed scripts
        // (on boot, startup bootstrapping waits for pipeline.ready and fetches fresh bundles).
        if (pageFacingChanged && !isBoot) {
            pushBundleUpdate(
                scripts.filter((x) => x.enabled).map((x) => ({ s: x.id, codeHash: contentHash(x.code) })),
                broadcastAll
                    ? undefined
                    : (link) => (allFrames || link.frameId === 0) && (!link.port.sender?.url || originMatchAny(affectedPatterns, link.port.sender.url))
            );
            revalidateOverlayLinks();
            notifyAffectedTabs(broadcastAll, allFrames, affectedPatterns);
        }
        pushPreviewUpdate(scripts.map((x) => ({ s: x.id, codeHash: contentHash(x.code) })));
    }

    const off = onScriptsChanged(() => {
        invalidateSnapshot();
        void reload();
    });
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
    const onStorage = (changes: Record<string, any>, area: string) => {
        if (area !== "local") return;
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
    chrome.storage.onChanged.addListener(onStorage);
    const ready = reload();

    return {
        reload,
        ready,
        pageStrategy,
        cdp,
        dispose() {
            off();
            offStores();
            offProcess();
            chrome.storage.onChanged.removeListener(onStorage);
            chrome.tabs?.onRemoved?.removeListener(onSiteTabRemoved);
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


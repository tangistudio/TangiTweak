/**
 * Rolling per-tab request log, pushed to the manager UI over a port.
 */
import { annotateFromLog, URL_AT_END } from "../network";
import { HINT_PREFIX, SKIPPED_MARK } from "../../shared/precedence";
import { outcomeKind, observedLine, RAN_ACTIONS, isRanApi, type OutcomeKind, type NetKind } from "../../shared/netTypes";
import type { Strategy } from "../../shared/route";
import { saveLine } from "../logArchive";
import { perf } from "../perfMonitor";
import { cleanTags, type LogTags } from "../../shared/debugLog";

export interface LogEntry {
    tabId: number;
    scriptId: string | null;
    level: "debug" | "info" | "warn" | "error";
    message: string;
    at: number;
    /** set on "observed (no change)" lines — the UI caps how many it keeps */
    kind?: NetKind;
    /** the webRequest requestId the line is about, when the strategy knew it */
    requestId?: string;
    /** where a script's GUI code wrote it: "page › host", "isolated › host", "overlay › host" (scriptLog.ts contextTag) */
    ctx?: string;
    /** frame, document, page URL, bundle…: what the line is about beyond tabId/scriptId/requestId */
    tags?: LogTags;
}

export interface LogOptions {
    /** -1 (the default): not about one tab */
    tabId?: number;
    level?: LogEntry["level"];
    scriptId?: string | null;
    /** see {@link log} */
    kind?: OutcomeKind;
    /** the request the line is about, for the Network row (defaults to the URL at the end of the message) */
    url?: string;
    requestId?: string;
    ctx?: string;
    tags?: LogTags;
}

const MAX_PER_TAB = 200;
const tabLogs = new Map<number, LogEntry[]>();
/**
 * "observed (no change)" DEBUG lines (one per handler run) get their own small
 * per-tab ring, so a busy page can't evict the useful lines from the
 * replay ring above.
 */
const MAX_OBSERVED_PER_TAB = 50;
const observedLogs = new Map<number, LogEntry[]>();

function pushCapped(rings: Map<number, LogEntry[]>, entry: LogEntry, cap: number): void {
    const list = rings.get(entry.tabId) || [];
    list.push(entry);
    if (list.length > cap) list.splice(0, list.length - cap);
    rings.set(entry.tabId, list);
}

const uiPorts = new Set<chrome.runtime.Port>();

/** The manager's "clear": drop the replay rings too, so a reconnecting manager doesn't bring old lines back. */
export function clearLogHistory(): void {
    tabLogs.clear();
    observedLogs.clear();
}

export function addUiPort(port: chrome.runtime.Port): void {
    uiPorts.add(port);
    port.onDisconnect.addListener(() => uiPorts.delete(port));
    // replay this tab's recent logs to the newly connected manager page
    const all: LogEntry[] = [];
    for (const entries of tabLogs.values()) {
        all.push(...entries);
    }
    all.sort((a, b) => a.at - b.at);
    const observed = [...observedLogs.values()].flat();
    const replay = observed.length ? [...all.slice(-MAX_PER_TAB), ...observed].sort((a, b) => a.at - b.at) : all.slice(-MAX_PER_TAB);
    for (const entry of replay) {
        port.postMessage({ type: "log", entry });
    }
}

/**
 * One LOG line. `kind` marks a script-attributed line that names a request
 * (ends with its URL) as "observed" (handler ran, no change) or "modified";
 * omitted, it is inferred (see outcomeKind).
 */
export function log(message: string, o: LogOptions = {}): void {
    const { tabId = -1, level = "info", scriptId = null, kind, url, requestId, ctx } = o;
    const { tabId: _t, tweakId: _s, requestId: _r, ...rest } = o.tags ?? {};
    const tags = cleanTags(rest);
    const netKind = scriptId ? outcomeKind(level, message, kind) : undefined;
    // a skipped handler isn't "missed" twice (the onCompleted check)
    if (scriptId && (netKind !== "missed" || message.includes(SKIPPED_MARK))) noteTap(scriptId, level, message, requestId);
    const observedOnly = kind === "observed" && level === "debug";
    const entry: LogEntry = { tabId, scriptId, level, message, at: Date.now(), ...(observedOnly ? { kind: "observed" as const } : {}), ...(requestId ? { requestId } : {}), ...(ctx ? { ctx } : {}), ...(tags ? { tags } : {}) };
    if (observedOnly) pushCapped(observedLogs, entry, MAX_OBSERVED_PER_TAB);
    else {
        pushCapped(tabLogs, entry, MAX_PER_TAB);
        saveLine(level, message, entry.at, { ...(tabId >= 0 ? { tabId } : {}), ...(scriptId ? { tweakId: scriptId } : {}), ...(requestId ? { requestId } : {}), ...tags });
        if (scriptId && !message.includes("[perf]")) {
            const m = message.match(/^\[([^\]]+)\]/);
            perf.scriptLog(scriptId, m ? m[1] : scriptId);
        }
    }
    broadcastToUi({ type: "log", entry });
    if (scriptId) annotateFromLog(tabId, scriptId, message, level, netKind, url, requestId);
    if (scriptId && level === "error" && !/^\[[^\]]*\] console\.error/.test(message)) {
        recordScriptError(scriptId, message, ctx);
        // page code that failed still ran on the tab
        if (tabId >= 0) for (const cb of activityListeners) cb(tabId, scriptId);
    }
    if (level === "error") {
        console.error("[TangiTweak]", message);
    }
}

const activityListeners = new Set<(tabId: number, scriptId: string) => void>();
/** A script's page code ran on a tab (or failed there): the toolbar badge counts it. */
export function onScriptActivity(cb: (tabId: number, scriptId: string) => void): () => void {
    activityListeners.add(cb);
    return () => activityListeners.delete(cb);
}

/**
 * Page-side code ran (onPage, onOverlay) on the document at `url`, or the
 * overlay fetched `url` as the page: tag that Network row with the script.
 */
export function noteRan(tabId: number, scriptId: string, name: string, api: unknown, url: unknown): void {
    if (!isRanApi(api) || typeof url !== "string" || !/^https?:/.test(url)) return;
    if (tabId >= 0) for (const cb of activityListeners) cb(tabId, scriptId);
    log(`[${String(name).replace(/[\[\]]/g, "") || scriptId}] ${RAN_ACTIONS[api]}`, { tabId, level: "debug", scriptId, kind: "observed", url: url.split("#")[0] });
}

// ---- tap registry: did a script's handler run for a URL? ----
// Recorded whether or not a manager is open (annotateFromLog needs a port),
// keyed without the tab — the helper strategy logs with tabId -1. Feeds the
// "onResponseBody never ran" warning (pipeline.ts). A line that knows its
// webRequest requestId is recorded for that request only (two same-URL
// requests each get their own answer); the URL maps hold the rest.

const MAX_TAPS = 2000;
/** `${scriptId}|${url}` → when a body handler last ran (or onRequest ended the request) */
const bodyTaps = new Map<string, number>();
/** `${scriptId}|${requestId}` → same, for lines that know their request */
const tapsById = new Map<string, number>();

function setCapped<V>(map: Map<string, V>, key: string, value: V): void {
    map.delete(key);
    map.set(key, value);
    if (map.size > MAX_TAPS) map.delete(map.keys().next().value!);
}
const lastScriptError = new Map<string, number>();
/** lines that mean the body handlers ran — or legitimately never will */
const BODY_TAP = /\b(onResponseBody|replaceResponse)\b|onRequest → (block|redirect)\b| → skipped: /;

function noteTap(scriptId: string, level: LogEntry["level"], message: string, requestId?: string): void {
    const now = Date.now();
    if (level === "error" && !/^\[[^\]]*\] console\.error/.test(message)) lastScriptError.set(scriptId, now);
    if (!BODY_TAP.test(message)) return;
    const m = URL_AT_END.exec(message);
    if (!m) return;
    if (requestId) setCapped(tapsById, `${scriptId}|${requestId}`, now);
    else setCapped(bodyTaps, `${scriptId}|${m[1]}`, now);
}

/**
 * Did a body handler of scriptId run for url (or the script throw anywhere) at
 * or after `since` (ms epoch)? With a requestId: for that request, or a line
 * that didn't know its request.
 */
export function bodyObservedSince(scriptId: string, url: string, since: number, requestId?: string): boolean {
    const byId = requestId ? tapsById.get(`${scriptId}|${requestId}`) : undefined;
    if (byId !== undefined && byId >= since) return true;
    const t = bodyTaps.get(`${scriptId}|${url}`);
    if (t !== undefined && t >= since) return true;
    const e = lastScriptError.get(scriptId);
    return e !== undefined && e >= since;
}

type BodySkip = { at: number; strategy: Strategy; why: string; contentType: string };
/** url → the latest body a strategy didn't hand to onResponseBody, and why ("binary", "empty"…) */
const bodySkips = new Map<string, BodySkip>();
/** requestId → same, when the strategy knew the request */
const skipsById = new Map<string, BodySkip>();

export function noteBodySkip(strategy: Strategy, url: string, why: string, contentType: string, requestId?: string): void {
    const s = { at: Date.now(), strategy, why, contentType };
    if (requestId) setCapped(skipsById, requestId, s);
    else setCapped(bodySkips, url, s);
}

/** Did a strategy skip the body of url (of that request, when requestId is given) at or after `since`? */
export function bodySkipSince(url: string, since: number, requestId?: string): { strategy: Strategy; why: string; contentType: string } | undefined {
    const byId = requestId ? skipsById.get(requestId) : undefined;
    if (byId && byId.at >= since) return byId;
    const s = bodySkips.get(url);
    return s && s.at >= since ? s : undefined;
}

export function noteHelperSkip(url: string, why: string, contentType: string, requestId?: string): void {
    noteBodySkip("helper", url, why, contentType, requestId);
}

/** Did the helper skip the body of url at or after `since`? */
export function helperSkipSince(url: string, since: number, requestId?: string): { why: string; contentType: string } | undefined {
    const s = bodySkipSince(url, since, requestId);
    return s?.strategy === "helper" ? s : undefined;
}

/** test seam */
export function __resetTaps(): void {
    bodyTaps.clear();
    tapsById.clear();
    lastScriptError.clear();
    bodySkips.clear();
    skipsById.clear();
}

/** A handler ran for `url` but changed nothing: a DEBUG line that marks the request "observed". */
export function logObserved(tabId: number, scriptName: string, handler: string, url: string, scriptId: string, requestId?: string): void {
    log(observedLine(scriptName, handler, url), { tabId, level: "debug", scriptId, kind: "observed", requestId });
}

/** every tab's retained LOG lines, oldest first (diagnostic report) */
export function allLogs(): LogEntry[] {
    return [...tabLogs.values(), ...observedLogs.values()].flat().sort((a, b) => a.at - b.at);
}

/** Push an arbitrary message to all connected manager/popup pages. */
export function broadcastToUi(msg: any): void {
    for (const port of uiPorts) {
        try { port.postMessage(msg); } catch { uiPorts.delete(port); } // a closing Editor mustn't block updates to the others
    }
}

/** Stream an arbitrary entry (e.g. debug log mirror) to the UI ports. */
export function broadcastEntry(entry: LogEntry): void {
    broadcastToUi({ type: "log", entry });
}

export function clearTab(tabId: number): void {
    tabLogs.delete(tabId);
    observedLogs.delete(tabId);
}

export function scriptError(scriptId: string, message: string): void {
    log(message, { level: "error", scriptId });
}

// ---- per-script runtime errors (indicator in the manager list + popup) ----

export interface ScriptRuntimeError {
    message: string;
    at: number;
    count: number;
    /** where it was thrown, for GUI code (LogEntry.ctx) */
    ctx?: string;
}

const ERR_KEY = "ttScriptErrors";
const TYPE_KEY = "ttScriptTypeErrors";
const RULE_KEY = "ttScriptRuleErrors";
const ROUTE_KEY = "ttScriptRouteWarnings";
const STORE_KEY = "ttScriptStoreWarnings";
const runtimeErrors = new Map<string, ScriptRuntimeError>();
/** TypeScript diagnostics of the SAVED code, reported by the manager's editor */
const typeErrors = new Map<string, string[]>();
/** `rules` handlers that couldn't become rules: "onRequest #2: reason" */
const ruleErrors = new Map<string, string[]>();
/** handlers that can't run where they are: "<route labels>: <why>" (Problems view warnings) */
const routeWarnings = new Map<string, string[]>();
/** stores past STORE_WARN_BYTES (storeOps.storeSizeWarning) */
const storeWarnings = new Map<string, string[]>();
let errorsLoaded: Promise<void> | null = null;
let errorsTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * MV3: survive service-worker restarts via session storage (cleared with the browser session).
 * Firefox MV2's `chrome.*` takes callbacks only (no promise), its `browser.*` returns promises.
 */
function sessionArea(): chrome.storage.StorageArea | null {
    try {
        const g = globalThis as any;
        return (g.browser ?? g.chrome)?.storage?.session ?? null;
    } catch {
        return null;
    }
}

function loadErrors(): Promise<void> {
    if (!errorsLoaded) {
        const area = sessionArea();
        errorsLoaded = area
            ? area.get([ERR_KEY, TYPE_KEY, RULE_KEY, ROUTE_KEY, STORE_KEY]).then(
                  (d) => {
                      for (const [k, v] of Object.entries((d?.[ERR_KEY] || {}) as Record<string, ScriptRuntimeError>)) {
                          if (!runtimeErrors.has(k)) runtimeErrors.set(k, v);
                      }
                      for (const [k, v] of Object.entries((d?.[TYPE_KEY] || {}) as Record<string, string[]>)) {
                          if (!typeErrors.has(k)) typeErrors.set(k, v);
                      }
                      for (const [k, v] of Object.entries((d?.[RULE_KEY] || {}) as Record<string, string[]>)) {
                          if (!ruleErrors.has(k)) ruleErrors.set(k, v);
                      }
                      for (const [k, v] of Object.entries((d?.[ROUTE_KEY] || {}) as Record<string, string[]>)) {
                          if (!routeWarnings.has(k)) routeWarnings.set(k, v);
                      }
                      for (const [k, v] of Object.entries((d?.[STORE_KEY] || {}) as Record<string, string[]>)) {
                          if (!storeWarnings.has(k)) storeWarnings.set(k, v);
                      }
                  },
                  () => {}
              )
            : Promise.resolve();
    }
    return errorsLoaded;
}

const problemListeners = new Set<() => void>();
/** A script's problems (runtime, type, rule errors; route warnings) changed. */
export function onScriptProblemsChanged(cb: () => void): () => void {
    problemListeners.add(cb);
    return () => problemListeners.delete(cb);
}

/** Each script's worst problem: errors (runtime, type, rules) or warnings (route, store size). */
export async function getScriptProblems(): Promise<Map<string, "error" | "warning">> {
    await loadErrors();
    const out = new Map<string, "error" | "warning">();
    // (hints, like two tweaks' overlapping handlers, are not problems)
    for (const [id, w] of routeWarnings) if (w.some((x) => !x.startsWith(HINT_PREFIX))) out.set(id, "warning");
    for (const id of storeWarnings.keys()) out.set(id, "warning");
    for (const id of runtimeErrors.keys()) out.set(id, "error");
    for (const [id, e] of typeErrors) if (e.length) out.set(id, "error");
    for (const [id, e] of ruleErrors) if (e.length) out.set(id, "error");
    return out;
}

function errorsChanged(): void {
    if (errorsTimer) return;
    errorsTimer = setTimeout(() => {
        errorsTimer = null;
        for (const cb of problemListeners) cb();
        void sessionArea()?.set({ [ERR_KEY]: Object.fromEntries(runtimeErrors), [TYPE_KEY]: Object.fromEntries(typeErrors), [RULE_KEY]: Object.fromEntries(ruleErrors), [ROUTE_KEY]: Object.fromEntries(routeWarnings), [STORE_KEY]: Object.fromEntries(storeWarnings) }).catch(() => {});
        broadcastToUi({
            type: "scriptErrors",
            errors: Object.fromEntries(runtimeErrors),
            typeErrors: Object.fromEntries(typeErrors),
            ruleErrors: Object.fromEntries(ruleErrors),
            routeWarnings: Object.fromEntries(routeWarnings),
            storeWarnings: Object.fromEntries(storeWarnings),
        });
    }, 150);
}

export function recordScriptError(scriptId: string, message: string, ctx?: string): void {
    void loadErrors().then(() => {
        const prev = runtimeErrors.get(scriptId);
        runtimeErrors.set(scriptId, { message: message.slice(0, 2000), at: Date.now(), count: (prev?.count ?? 0) + 1, ...(ctx ? { ctx } : {}) });
        errorsChanged();
    });
}

/** Dismiss one script's runtime error, or all of them. */
export async function clearScriptErrors(scriptId?: string): Promise<void> {
    await loadErrors();
    if (scriptId === undefined) {
        if (!runtimeErrors.size) return;
        runtimeErrors.clear();
    } else if (!runtimeErrors.delete(scriptId)) return;
    errorsChanged();
}

export async function getScriptErrors(): Promise<Map<string, ScriptRuntimeError>> {
    await loadErrors();
    return runtimeErrors;
}

export async function getScriptTypeErrors(): Promise<Map<string, string[]>> {
    await loadErrors();
    return typeErrors;
}

/**
 * The editor's TypeScript errors for a script's saved code (empty = clean).
 * They're problems (Problems view), not Log lines.
 */
export async function setScriptTypeErrors(scriptId: string, _name: string, errors: string[]): Promise<void> {
    await loadErrors();
    const prev = typeErrors.get(scriptId) || [];
    const next = errors.slice(0, 50).map((e) => e.slice(0, 500));
    if (JSON.stringify(prev) === JSON.stringify(next)) return;
    if (next.length) typeErrors.set(scriptId, next);
    else typeErrors.delete(scriptId);
    errorsChanged();
}

export async function clearScriptTypeErrors(scriptId: string): Promise<void> {
    await loadErrors();
    if (typeErrors.delete(scriptId)) errorsChanged();
}

export async function getScriptRuleErrors(): Promise<Map<string, string[]>> {
    await loadErrors();
    return ruleErrors;
}

/**
 * Replace every script's `rules` errors (scriptId → "onRequest #2: reason").
 * They're problems (Problems view), not Log lines.
 */
export async function setScriptRuleErrors(next: Map<string, string[]>, _names: Map<string, string>): Promise<void> {
    await loadErrors();
    let changed = false;
    for (const id of [...ruleErrors.keys()]) {
        if (!next.has(id)) {
            ruleErrors.delete(id);
            changed = true;
        }
    }
    for (const [id, errs] of next) {
        const prev = ruleErrors.get(id) || [];
        if (JSON.stringify(prev) === JSON.stringify(errs)) continue;
        if (errs.length) ruleErrors.set(id, errs);
        else ruleErrors.delete(id);
        changed = true;
    }
    if (changed) errorsChanged();
}

export async function getScriptRouteWarnings(): Promise<Map<string, string[]>> {
    await loadErrors();
    return routeWarnings;
}

/**
 * Replace every script's route warnings (scriptId → "<route labels>: <why>").
 * They're problems (Problems view), not Log lines.
 */
export async function setScriptRouteWarnings(next: Map<string, string[]>): Promise<void> {
    await loadErrors();
    const cur = JSON.stringify([...routeWarnings].sort(([a], [b]) => a.localeCompare(b)));
    const want = [...next].filter(([, w]) => w.length).sort(([a], [b]) => a.localeCompare(b));
    if (cur === JSON.stringify(want)) return;
    routeWarnings.clear();
    for (const [id, w] of want) routeWarnings.set(id, w);
    errorsChanged();
}

export async function getScriptStoreWarnings(): Promise<Map<string, string[]>> {
    await loadErrors();
    return storeWarnings;
}

/** drop the store size warnings of scripts not in `scriptIds` (deleted) */
export async function retainScriptStoreWarnings(scriptIds: Iterable<string>): Promise<void> {
    await loadErrors();
    const keep = new Set(scriptIds);
    let changed = false;
    for (const id of [...storeWarnings.keys()]) if (!keep.has(id)) changed = storeWarnings.delete(id) || changed;
    if (changed) errorsChanged();
}

/** One script's store size warnings (empty = none). They're problems (Problems view); storeWarnings.ts logs them too. */
export async function setScriptStoreWarnings(scriptId: string, warnings: string[]): Promise<void> {
    await loadErrors();
    if (JSON.stringify(storeWarnings.get(scriptId) ?? []) === JSON.stringify(warnings)) return;
    if (warnings.length) storeWarnings.set(scriptId, warnings);
    else storeWarnings.delete(scriptId);
    errorsChanged();
}

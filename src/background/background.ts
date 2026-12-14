/**
 * Background entry point (MV2 event page).
 */
import { ExtensionStrategy } from "./engine/strategies/extensionStrategy";
import { PageStrategy } from "./engine/strategies/pageStrategy";
import { DebuggerStrategy } from "./engine/strategies/debuggerStrategy";
import { HelperStrategy } from "./engine/strategies/helperStrategy";
import { RulesStrategy } from "./engine/strategies/rulesStrategy";
import { createPipeline } from "./engine/pipeline";
import { startPackageUpdates } from "./engine/packages";
import { installTargetUrl } from "../shared/packageSource";
import { addUiPort, clearTab, clearLogHistory, log, noteRan, broadcastEntry, broadcastToUi, clearScriptErrors, setScriptTypeErrors, onScriptActivity, onScriptProblemsChanged, getScriptProblems } from "./engine/logs";
import { onScriptsChanged, listScripts, refreshStaleMeta } from "./engine/scriptStore";
import { dlog, dlogLevel, logger, getDebugBuffer, pushEntry, clearDebugBuffer, setSink, entryText, receivedEntry, senderTags } from "../shared/debugLog";
import * as folderSync from "./folderSync";
import { addNetworkCountsPort, addNetworkPort } from "./network";
import { collectDiagnostics } from "./diagnostics";
import { cleanupStorage, collectStorageUsage, type CleanupAction } from "./storageUsage";
import { bundleStatuses, getBundleModeSettings, setBundleModeSettings } from "./engine/bundleMode";
import { collectPageMetrics } from "./pageMetricsCollector";
import { clearSaved, lastHeartbeat, saveHeartbeat, saveLine, startedAt } from "./logArchive";
import { getSettingsText, applySettingsText, applySettingsDoc } from "./settingsFile";
import { applyTweakDataFile, getDataFolder, listTweakDataFiles, readTweakDataFiles, setDataFolder, tweakDataFiles } from "./tweakDataFiles";
import { badgeSetText, badgeSetColor, actionSetTitle, tabsQueryAll, tabsGet } from "../shared/chromeApi";
import { createBadgeCounter, toolbarLook, folderSyncIssue, BADGE_WARN } from "./badgeCounter";
import { onUnreadToastsChanged, unreadToastTabs } from "./engine/toastCenter";
import { frameHasHook } from "../shared/missedTap";
import { tabStatus, isErrorFrame, TAB_NOTICE, type TabStatus } from "../shared/tabStatus";
import { onUserScriptsStatus, runIsoScriptsInTab, userScriptsStatus } from "./userScripts";
import { USER_SCRIPTS_NOTICE } from "../shared/userScriptsStatus";
import { actionIconView, createBusyIndicator } from "./busyIcon";
import { onBusyChange, whenIdle } from "./engine/busy";
import { addBridgePort } from "./engine/bridgePorts";
import { addPanePort, addPreviewPort, addUserScriptPort } from "./engine/overlayLinks";
import { contextTag, SCRIPT_CONTEXTS } from "../shared/scriptLog";
import { storeOwner } from "./engine/stores";
import { perf, startLoopWatch } from "./perfMonitor";

const IS_FIREFOX =
    typeof (globalThis as any).browser !== "undefined" &&
    typeof (globalThis as any).browser.webRequest?.filterResponseData === "function";

// mirror every debug entry into the Editor's Log view, and save it (survives crashes and restarts)
setSink((e) => {
    const t = e.tags;
    const message = `[${e.src}] ${entryText(e)}`;
    broadcastEntry({ tabId: t?.tabId ?? -1, scriptId: t?.tweakId ?? null, level: e.level || "info", message, at: e.at, ...(t ? { tags: t } : {}) });
    saveLine(e.level || "debug", message, e.at, t);
});

dlog("bg", "background starting", { firefox: (globalThis as any).browser !== undefined });
// what the previous background was doing when it stopped (read before this one saves its first heartbeat)
void lastHeartbeat().then((hb) => {
    if (!hb) return;
    const blocked = hb.lagMax >= 1000 ? `; its event loop was blocked up to ${Math.round(hb.lagMax)} ms` : "";
    const last = `previous background: last heartbeat ${Math.round((startedAt - hb.at) / 1000)}s before this start`;
    if (hb.busy.length) dlogLevel("bg", "warn", `${last}, busy with ${hb.busy.join(", ")}${blocked}`);
    else dlogLevel("bg", "info", `${last}, idle${blocked}`);
});
startLoopWatch((hb) => void saveHeartbeat(hb));
chrome.runtime.onStartup?.addListener(() => dlogLevel("bg", "info", "browser started"));

const extensionStrategy = new ExtensionStrategy();
const pageStrategy = new PageStrategy();
const debuggerStrategy = new DebuggerStrategy();
const helperStrategy = new HelperStrategy();
helperStrategy.onStatus = (status) => broadcastToUi({ type: "processStatus", status });
// MV3: talking to the helper needs the optional `nativeMessaging` permission (Settings → Local helper → Allow)
const onHelperPermission = (p: chrome.permissions.Permissions) => {
    if (p.permissions?.includes("nativeMessaging")) helperStrategy.permissionsChanged();
};
chrome.permissions?.onAdded?.addListener(onHelperPermission);
chrome.permissions?.onRemoved?.addListener(onHelperPermission);

const pipeline = createPipeline(extensionStrategy, pageStrategy, debuggerStrategy, helperStrategy, new RulesStrategy(), updateTabBadge, noteRequestForBadge);

// ---- local helper controls for the Editor ----
chrome.runtime.onMessage.addListener((msg: any, _s, sendResponse) => {
    if (msg?.type === "processStatus") {
        sendResponse(helperStrategy.status());
        return false;
    }
    if (msg?.type === "processRetry") {
        helperStrategy.reconnect();
        sendResponse(helperStrategy.status());
        return false;
    }
    if (msg?.type === "processTrustCa") {
        helperStrategy.trustCa();
        sendResponse({});
        return false;
    }
    return false;
});

// ---- synced folder ----
storeOwner.onChange((scriptId, name, page, bytes) => {
    const s = cachedScripts.find((x) => x.id === scriptId);
    perf.storeWrite(s?.meta.name || scriptId, name, bytes);
    // bytes: a context's write (or an Editor edit), not a closed page's copies being dropped
    if (s && !s.enabled && bytes !== undefined) perf.storeWriteWhileOff(s.meta.name || scriptId, name, page);
});
const folderSyncReady = folderSync.initFromStorage();
/** answers a message with `work`'s result, or `{ error }` when it throws (storage unreadable: the page says so instead of waiting) */
const answer = <T,>(work: Promise<T>, sendResponse: (r: any) => void): true => {
    work.then(sendResponse, (e) => sendResponse({ error: String(e?.message || e) }));
    return true;
};
chrome.runtime.onMessage.addListener((msg: any, _s, sendResponse) => {
    if (msg && msg.type === "getSettingsJson") return answer(getSettingsText().then((text) => ({ text })), sendResponse);
    if (msg && msg.type === "applySettingsJson") {
        return answer(
            applySettingsText(msg.text).then(async (r) => {
                if (!r.error) await folderSync.exportSettingsFrom();
                return r;
            }),
            sendResponse
        );
    }
    if (msg && msg.type === "applySettingsDoc") return answer(applySettingsDoc(msg.doc), sendResponse);
    if (msg && msg.type === "getTweakDataFiles") return answer(tweakDataFiles().then((files) => ({ files })), sendResponse);
    // the Editor: the list (no texts), then the texts of the files it has open
    if (msg && msg.type === "listTweakDataFiles") return answer(listTweakDataFiles().then((files) => ({ files })), sendResponse);
    if (msg && msg.type === "readTweakDataFiles" && Array.isArray(msg.paths)) {
        return answer(readTweakDataFiles(msg.paths.filter((p: unknown): p is string => typeof p === "string")).then((files) => ({ files })), sendResponse);
    }
    if (msg && msg.type === "applyTweakDataFile") {
        return answer(
            applyTweakDataFile(msg.path, typeof msg.text === "string" ? msg.text : null).then(async (r) => {
                if (!r.error) await folderSync.exportTweakDataFile(msg.path);
                return r;
            }),
            sendResponse
        );
    }
    if (msg && msg.type === "getDataFolder") return answer(getDataFolder().then((name) => ({ name })), sendResponse);
    if (msg && msg.type === "setDataFolder") {
        return answer(
            setDataFolder(msg.name).then(async (r) => {
                if (!r.error) await folderSync.exportSettingsFrom();
                return r;
            }),
            sendResponse
        );
    }
    if (msg && msg.type === "folderSyncAdopt") {
        // handle was stored to IndexedDB by the sender (handles can't cross
        // runtime messaging — JSON only)
        folderSync.startFromStoredHandle({ fresh: !!msg.fresh }).then((ok) => sendResponse({ ok })).catch((e) => sendResponse({ ok: false, error: String(e) }));
        return true;
    }
    if (msg && msg.type === "folderSyncStart") {
        folderSync
            .startFromStoredHandle({ fresh: !!msg.fresh, token: msg.token })
            .then((ok) => sendResponse({ ok }))
            .catch((e) => sendResponse({ ok: false, cancelled: e?.name === "AbortError", error: String(e) }));
        return true;
    }
    if (msg && msg.type === "folderSyncCancel") {
        folderSync.cancelPick(String(msg.token));
        sendResponse({});
        return false;
    }
    if (msg && msg.type === "folderSyncStop") {
        folderSync.stop().then(() => sendResponse({}));
        return true;
    }
    if (msg && msg.type === "folderSyncStatus") {
        void folderSyncReady.then(() => sendResponse(folderSync.getStatus()));
        return true;
    }
    if (msg && msg.type === "folderSyncPreview") {
        folderSync.previewStoredHandle(msg.token).then((p) => sendResponse(p)).catch((e) => sendResponse({ error: String(e) }));
        return true;
    }
    return false;
});

// ---- manager UI port: logs stream over it ----
// L6: a script's isolated-world onPage code (MV3 chrome.userScripts world)
// (and a toast pane drawn in the page, src/overlay/paneWorld.ts)
// Firefox defines runtime.onUserScriptConnect only once the optional userScripts permission is granted
let userScriptConnect = false;
const listenUserScriptConnect = (): void => {
    const ev = (chrome.runtime as any).onUserScriptConnect;
    if (userScriptConnect || !ev) return;
    userScriptConnect = true;
    ev.addListener((port: chrome.runtime.Port) => addPanePort(port) || addUserScriptPort(port));
};
listenUserScriptConnect();
if (__FIREFOX__) onUserScriptsStatus((s) => s === "ok" && listenUserScriptConnect());
chrome.runtime.onConnect.addListener((port) => {
    if (addBridgePort(port)) return; // L2: a content-script bridge
    if (addPreviewPort(port)) return; // L5: the Editor's Preview tab
    if (port.name === "logs") {
        addUiPort(port);
    }
    if (port.name === "network") {
        addNetworkPort(port);
    }
    if (port.name === "network-counts") {
        addNetworkCountsPort(port);
    }
});

// ---- debug log relay: hook/sw/push entries + download support ----
chrome.runtime.onMessage.addListener((msg: any, sender, sendResponse) => {
    if (msg && msg.type === "scriptLog" && typeof msg.msg === "string") {
        // script output relayed from a page (hook/bridge): into the tab's LOG
        const level = ["debug", "info", "warn", "error"].includes(msg.level) ? msg.level : "info";
        // GUI code's lines say where they came from (onPage main/isolated world, the overlay)
        const ctx = SCRIPT_CONTEXTS.includes(msg.ctx) ? contextTag(msg.ctx, sender.url || sender.tab?.url) : undefined;
        log(msg.msg.slice(0, 8000), { tabId: sender.tab?.id ?? -1, level, scriptId: typeof msg.scriptId === "string" ? msg.scriptId : null, ctx, tags: senderTags(sender) });
        sendResponse({});
        return false;
    }
    if (msg && msg.type === "scriptRan" && typeof msg.scriptId === "string") {
        // onPage/onOverlay ran here, or the overlay fetched as the page: the Network row says which script
        noteRan(sender.tab?.id ?? -1, msg.scriptId, String(msg.name ?? ""), msg.api, msg.url);
        sendResponse({});
        return false;
    }
    if (msg && msg.type === "debugLog" && msg.entry) {
        pushEntry(receivedEntry(msg.entry, sender)); // also mirrors to the UI via the sink
        sendResponse({});
        return false;
    }
    if (msg && msg.type === "openInstallUrl" && typeof msg.url === "string") {
        const target = installTargetUrl(msg.url);
        if (target) {
            const tab = sender.tab;
            chrome.tabs.create(
                {
                    url: chrome.runtime.getURL(`install.html?url=${encodeURIComponent(target)}`),
                    ...(tab?.id !== undefined ? { openerTabId: tab.id } : {}),
                    ...(tab?.index !== undefined ? { index: tab.index + 1 } : {}),
                    ...(tab?.windowId !== undefined ? { windowId: tab.windowId } : {}),
                },
                () => void chrome.runtime.lastError
            );
        }
        sendResponse({});
        return false;
    }
    if (msg && msg.type === "getDebugLogs") {
        sendResponse({ entries: getDebugBuffer(), ua: navigator.userAgent, ver: chrome.runtime.getManifest().version });
        return false;
    }
    if (msg && msg.type === "scriptTypeErrors" && typeof msg.scriptId === "string") {
        void setScriptTypeErrors(msg.scriptId, String(msg.name || msg.scriptId), Array.isArray(msg.errors) ? msg.errors.map(String) : []).then(() => sendResponse({}));
        return true;
    }
    if (msg && msg.type === "clearScriptError") {
        void clearScriptErrors(typeof msg.scriptId === "string" ? msg.scriptId : undefined).then(() => sendResponse({}));
        return true;
    }
    if (msg && msg.type === "collectDiagnostics") {
        const t0 = Date.now();
        void collectDiagnostics({
            ...(msg.extra || {}),
            state: { process: helperStrategy.status(), folderSync: folderSync.getStatus() },
        })
            .then((report) => {
                perf.message("collectDiagnostics", Date.now() - t0);
                sendResponse({ report });
            })
            .catch((e) => sendResponse({ error: String(e?.message || e) }));
        return true;
    }
    if (msg && msg.type === "clearDebugLogs") {
        clearDebugBuffer();
        clearLogHistory();
        void clearSaved().then(() => sendResponse({}));
        return true;
    }
    if (msg && msg.type === "getStorageUsage") {
        const t0 = Date.now();
        void collectStorageUsage()
            .then((report) => {
                perf.message("getStorageUsage", Date.now() - t0);
                sendResponse({ report });
            })
            .catch((e) => sendResponse({ error: String(e?.message || e) }));
        return true;
    }
    if (msg && msg.type === "getBundleModes") {
        void getBundleModeSettings()
            .then((settings) => sendResponse({ settings, statuses: bundleStatuses() }))
            .catch((e) => sendResponse({ error: String(e?.message || e) }));
        return true;
    }
    if (msg && msg.type === "setBundleModes" && msg.settings && typeof msg.settings === "object") {
        void setBundleModeSettings(msg.settings)
            .then(() => sendResponse({}))
            .catch((e) => sendResponse({ error: String(e?.message || e) }));
        return true;
    }
    if (msg && msg.type === "getPageMetrics") {
        const t0 = Date.now();
        void collectPageMetrics(typeof msg.tabId === "number" ? { tabId: msg.tabId } : undefined)
            .then((report) => {
                perf.message("getPageMetrics", Date.now() - t0);
                sendResponse({ report });
            })
            .catch((e) => sendResponse({ error: String(e?.message || e) }));
        return true;
    }
    if (msg && msg.type === "cleanupStorage" && (msg.action === "logs" || msg.action === "network" || msg.action === "caches")) {
        const t0 = Date.now();
        void cleanupStorage(msg.action as CleanupAction)
            .then((report) => {
                perf.message(`cleanupStorage:${msg.action}`, Date.now() - t0);
                sendResponse({ report });
            })
            .catch((e) => sendResponse({ error: String(e?.message || e) }));
        return true;
    }
    return false;
});

// debug seam: raw buffer access for e2e/diagnostics
(globalThis as any).__resDebugBuffer = getDebugBuffer;

// ---- CDP debugger events (debugger strategy) ----
if (!__FIREFOX__ && chrome.debugger) {
    chrome.debugger.onEvent.addListener((source, method, params) => {
        if (method === "Fetch.requestPaused" && source.tabId !== undefined) {
            const pp = params as any;
            logger("debugger", { tabId: source.tabId, requestId: pp?.networkId, url: pp?.request?.url }).debug("requestPaused", { status: pp?.responseStatusCode });
            void debuggerStrategy.handlePaused(`tab:${source.tabId}`, params);
        }
    });
    chrome.debugger.onDetach.addListener((source) => {
        if (source.tabId !== undefined) {
            logger("debugger", { tabId: source.tabId }).debug("detached");
            void debuggerStrategy.handleDetach(`tab:${source.tabId}`);
        } else if (source.targetId) {
            logger("debugger").debug("detached", { targetId: source.targetId });
            void debuggerStrategy.handleDetach(`tgt:${source.targetId}`);
        }
    });
    chrome.tabs.onRemoved.addListener((tabId) => {
        void debuggerStrategy.detach(tabId);
    });
}

// ---- tab lifecycle logging ----
chrome.tabs.onRemoved.addListener((tabId) => {
    clearTab(tabId);
    badge.forget(tabId);
    tabNotices.delete(tabId);
    icon.forget(tabId);
    attemptedBootstrap.delete(tabId);
    bootstrapping.delete(tabId);
    saveBadge();
});

// ---- reopen the manager after an extension reload (Chrome kills the
// old page's renderer; the fresh instance restores it) ----
chrome.runtime.onInstalled.addListener((details) => {
    dlogLevel("bg", "info", `installed event: ${details.reason}${details.previousVersion ? ` (was ${details.previousVersion})` : ""}`);
    chrome.storage.local.get("resManagerOpen", (d) => {
        if (!d || !d.resManagerOpen) return;
        chrome.tabs.query({}, (tabs) => {
            if (tabs.some((t) => t.url && t.url.includes("editor.html"))) return;
            dlogLevel("bg", "info", "extension reloaded with the Editor open — reopening it as a tab");
            // reopen in a tab of the last focused window — not a new window
            chrome.windows.getLastFocused((win) => {
                if (win && win.id !== undefined) {
                    chrome.tabs.create({ windowId: win.id, url: chrome.runtime.getURL("editor.html") });
                } else {
                    chrome.windows.create({ url: chrome.runtime.getURL("editor.html"), width: 1100, height: 750 });
                }
            });
        });
    });
});

// ---- badge: per-tab count of enabled scripts active on the tab (a
// network route matched one of its requests, or its onPage code ran
// there); its color says whether any of them has a problem ----
let cachedScripts: import("./engine/scriptStore").Script[] = [];
const badge = createBadgeCounter(() => cachedScripts);
const BADGE_KEY = "badgeTabs";
// MV3: the service worker stops when idle; the counts outlive it
const badgeRestored: Promise<void> = (async () => {
    try {
        const d = await chrome.storage?.session?.get(BADGE_KEY);
        badge.restore(d?.[BADGE_KEY]);
    } catch {}
})();
let badgeSaveTimer: ReturnType<typeof setTimeout> | null = null;
function saveBadge(): void {
    if (badgeSaveTimer || !chrome.storage?.session) return;
    badgeSaveTimer = setTimeout(() => {
        badgeSaveTimer = null;
        // Firefox MV2's chrome.* returns no promise: its browser.* does
        ((globalThis as any).browser ?? chrome).storage.session.set({ [BADGE_KEY]: badge.save() }).catch(() => {});
    }, 300);
}

/** the scripts whose saved code doesn't compile (their stored `error`) */
const compileErrorIds = () => cachedScripts.filter((s) => s.error).map((s) => s.id).sort().join("\n");
async function refreshCache(): Promise<void> {
    const before = compileErrorIds();
    cachedScripts = await listScripts();
    // a compile error (or its fix) is a problem the toolbar button lists
    if (compileErrorIds() !== before) void updateAllTabs(false);
}
onScriptsChanged(() => void refreshCache());
void refreshStaleMeta().catch((e) => dlogLevel("bg", "warn", `refreshing stored script meta failed: ${e?.message || e}`));

/** Record scripts with a network route matching a request from a tab (a page load starts over; the pipeline redraws it); returns the active count. */
function noteRequestForBadge(tabId: number, url: string, newPage = false): number {
    const before = badge.count(tabId);
    const n = badge.note(tabId, url, newPage);
    if (newPage) saveBadge();
    else if (n !== before) {
        saveBadge();
        tabsGet(tabId).then((tab) => updateTabBadge(tabId, tab?.url));
    }
    return n;
}
// page code ran (or failed) on a tab
onScriptActivity((tabId, scriptId) => {
    const before = badge.count(tabId);
    if (badge.ran(tabId, scriptId) === before) return;
    saveBadge();
    tabsGet(tabId).then((tab) => updateTabBadge(tabId, tab?.url));
});
onScriptProblemsChanged(() => void updateAllTabs(false));

// toolbar icon while a script change is compiled and hot-reloaded, and its warning triangle
const icon = actionIconView();
onBusyChange(createBusyIndicator(icon));
// test/e2e seam: an icon's pixels can't be read back
(globalThis as any).__ttToolbarIcon = icon;
// tests: answers once saves, reloads and syncs have settled, so they wait on that instead of a fixed time
chrome.runtime.onMessage.addListener((msg: any, _s, sendResponse) => {
    if (msg?.type !== "whenIdle") return false;
    void whenIdle(typeof msg.quietMs === "number" ? msg.quietMs : undefined).then(() => sendResponse(true));
    return true;
});

// the popup asks which scripts make up the badge number on its tab
chrome.runtime.onMessage.addListener((msg: any, _s, sendResponse) => {
    if (msg?.type !== "activeScripts" || typeof msg.tabId !== "number") return false;
    badgeRestored.then(() => sendResponse(badge.ids(msg.tabId)));
    return true;
});

// tabs TangiTweak isn't running in (see tabStatus.ts): a "!" badge, explained in the popup
const tabNotices = new Map<number, Exclude<TabStatus, "ok">>();
/** tabs we already tried attaching to for their current document (cleared on load/close/permission grant) */
const attemptedBootstrap = new Set<number>();
const bootstrapping = new Set<number>();
async function bootstrapTab(tabId: number): Promise<boolean> {
    if (attemptedBootstrap.has(tabId) || bootstrapping.has(tabId)) return false;
    const sc = (chrome as any).scripting;
    if (typeof sc?.executeScript !== "function") return false;
    attemptedBootstrap.add(tabId);
    bootstrapping.add(tabId);
    try {
        // hook first in MAIN world (a tab from before an extension reload keeps its hook and revives on status)
        await sc.executeScript({ target: { tabId, allFrames: true }, files: ["hook.js"], world: "MAIN" }).catch(() => {});
        await sc.executeScript({ target: { tabId, allFrames: true }, files: ["bridge.js"] });
        // isolated onPage runtimes didn't run at document_start either: inject once initial registrations finish
        void pipeline.ready.then(() => runIsoScriptsInTab(tabId)).catch(() => {});
        return true;
    } catch (e: any) {
        logger("bg", { tabId }).debug("bootstrapping tab failed", { error: e });
        return false;
    } finally {
        bootstrapping.delete(tabId);
    }
}
const hasSiteAccess = (origin: string) =>
    new Promise<boolean>((resolve) => {
        if (!chrome.permissions?.contains) return resolve(true);
        chrome.permissions.contains({ origins: [origin + "/*"] }, (ok) => resolve(!chrome.runtime.lastError && ok !== false));
    });
const tabLoadFailed = (tabId: number) =>
    new Promise<boolean>((resolve) => {
        if (!chrome.webNavigation?.getFrame) return resolve(false);
        try {
            chrome.webNavigation.getFrame({ tabId, frameId: 0 }, (frame) => {
                resolve(!chrome.runtime.lastError && isErrorFrame(frame));
            });
        } catch {
            resolve(false);
        }
    });
async function checkTab(tabId: number, tab: chrome.tabs.Tab | undefined, attach = false): Promise<TabStatus> {
    const ping = () => frameHasHook(chrome.tabs, () => chrome.runtime.lastError, tabId);
    const failed = () => tabLoadFailed(tabId);
    let s = await tabStatus(tab, ping, hasSiteAccess, failed);
    if (s === "reload" && attach && !tab?.discarded && (await bootstrapTab(tabId))) {
        s = await tabStatus(tab, ping, hasSiteAccess, failed);
    }
    if (s === "ok" && pipeline.needsTabReload(tabId)) s = "reload-tweak";
    if (s === "ok") tabNotices.delete(tabId);
    else tabNotices.set(tabId, s);
    return s;
}
chrome.runtime.onMessage.addListener((msg: any, _s, sendResponse) => {
    if (msg?.type !== "tabStatus" || typeof msg.tabId !== "number") return false;
    tabsGet(msg.tabId).then(async (tab) => {
        sendResponse(await checkTab(msg.tabId, tab, true));
        void updateTabBadge(msg.tabId, tab?.url);
    });
    return true;
});

/** Redraw a tab's toolbar button (`url`: the tab's page): badge, warning triangle and the tooltip listing every issue. */
async function updateTabBadge(tabId: number, url: string | undefined): Promise<void> {
    await badgeRestored;
    const ids = url && /^https?:/i.test(url) ? badge.ids(tabId) : [];
    const problems = await getScriptProblems();
    for (const s of cachedScripts) if (s.error) problems.set(s.id, "error");
    const nameOf = (id: string) => cachedScripts.find((s) => s.id === id)?.meta.name;
    const names = ids.map((id) => nameOf(id) || id);
    // the tab's own notice first (its fix is a reload); user scripts off and folder sync hold on every tab
    const tabNotice = tabNotices.get(tabId);
    const us = await userScriptsStatus();
    const globalNotices = [us !== "ok" ? USER_SCRIPTS_NOTICE[us].lines.join(" ") : undefined, folderSyncIssue(folderSync.getStatus())].filter((n): n is string => !!n);
    const notices = [...(tabNotice ? [TAB_NOTICE[tabNotice].lines.join(" ")] : []), ...globalNotices];
    const scriptProblems = [...problems].flatMap(([id, problem]) => {
        const name = nameOf(id);
        return name ? [{ name, problem }] : [];
    });
    const waiting = [...unreadToastTabs()].filter(([id]) => id !== tabId).map(([, accent]) => accent);
    const look = toolbarLook({ names, problems: ids.map((id) => problems.get(id)), notices, scriptProblems, waiting });
    // the warning triangle is drawn on the icon; where it can't be, a "!" badge as before
    const shown = look.warn && !icon.canDraw ? { ...look, text: "!", color: BADGE_WARN } : look;
    icon.setWarn(undefined, globalNotices.length > 0);
    icon.setWarn(tabId, !!tabNotice);
    await Promise.all([badgeSetColor(shown.color, tabId), badgeSetText(shown.text, tabId), actionSetTitle(shown.title, tabId)]);
}

/** `check`: ping every tab too (at startup: tabs open before TangiTweak started have no bridge) */
async function updateAllTabs(reread = true, check = false): Promise<void> {
    if (reread) await refreshCache();
    const tabs = (await tabsQueryAll()).filter((t): t is chrome.tabs.Tab & { id: number } => t.id !== undefined);
    if (!check) {
        for (const tab of tabs) void updateTabBadge(tab.id, tab.url);
        return;
    }
    // active tabs first so the visible page gets its bridge and scripts immediately;
    // remaining tabs attach in small batches to avoid saturating Chrome on startup
    const active = tabs.filter((t) => t.active);
    const background = tabs.filter((t) => !t.active);
    const attachOne = (tab: chrome.tabs.Tab & { id: number }) => checkTab(tab.id, tab, true).then(() => updateTabBadge(tab.id, tab.url));
    await Promise.all(active.map(attachOne));
    const BOOTSTRAP_CONCURRENCY = 2;
    let next = 0;
    const worker = async () => {
        while (next < background.length) {
            const tab = background[next++];
            await attachOne(tab).catch(() => {});
        }
    };
    await Promise.all(Array.from({ length: Math.min(BOOTSTRAP_CONCURRENCY, background.length) }, worker));
}

chrome.tabs.onActivated.addListener(({ tabId }) => {
    tabsGet(tabId).then(async (tab) => {
        await checkTab(tabId, tab, true);
        await updateTabBadge(tabId, tab?.url);
    });
});
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
    if (info.status === "loading") {
        tabNotices.delete(tabId);
        attemptedBootstrap.delete(tabId);
    }
    if (info.status === "complete") void checkTab(tabId, tab, true).then(() => updateTabBadge(tabId, tab.url));
    else if (info.url !== undefined) void updateTabBadge(tabId, tab.url);
});
chrome.permissions?.onAdded?.addListener(() => {
    attemptedBootstrap.clear();
    void updateAllTabs(false, true);
});
onScriptsChanged(() => void updateAllTabs());
onUnreadToastsChanged(() => void updateAllTabs(false));
let folderWarning = false;
folderSync.onStatusChange(({ paused }) => {
    if (paused === folderWarning) return; // sending/receiving/idle don't redraw every tab's badge
    folderWarning = paused;
    void updateAllTabs(false);
});
// granted, allowed or taken back: noticed on permission changes and on tab events (the status is re-checked every 2 s at most)
onUserScriptsStatus(() => void updateAllTabs(false));
// wait for initial script analysis & snapshot before bootstrapping already-open tabs
// so they don't race reloadNow() or trigger a second bundle wave
void pipeline.ready.then(() => updateAllTabs(true, true));

// opening a *.tangitweak.ts URL or any package URL marked with
// #tangitweak:install offers to install it, like a userscript manager
chrome.tabs.onUpdated.addListener((tabId, info) => {
    const target = info.url ? installTargetUrl(info.url) : null;
    if (!target) return;
    chrome.tabs.update(tabId, { url: chrome.runtime.getURL(`install.html?url=${encodeURIComponent(target)}`) }, () => void chrome.runtime.lastError);
});
startPackageUpdates();

console.log(`[TangiTweak] background ready (${__FIREFOX__ ? "firefox mv3/webRequest+filterResponseData" : "mv3/sandbox"})`);

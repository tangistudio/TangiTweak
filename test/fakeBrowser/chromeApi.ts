/**
 * The `chrome` object each context of the fake browser sees (./browser.ts).
 * What a context gets depends on its kind, as in Chrome: the worker and
 * extension pages the whole API, content scripts runtime/storage/dom/i18n,
 * user script worlds and the offscreen document runtime messaging only.
 *
 * Calls take a callback (`lastError` set while it runs) or return a promise;
 * either way the answer comes on a later task.
 */
import { PropertySymbol } from "happy-dom";
import type { Context, FakeBrowser, UserScriptReg } from "./browser";
import type { StorageData } from "./events";
import { jsonCopy, later } from "./ports";
import { matchesPattern } from "./match";
import { RE2JS } from "re2js";
import { regexCost } from "../../src/shared/dnrRules";

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function makeChrome(b: FakeBrowser, ctx: Context): any {
    /** a callback (with lastError) or a promise, answered a task later */
    const call = (cb: unknown, work: () => unknown): any => {
        const p = new Promise((res, rej) => {
            try {
                res(work());
            } catch (e) {
                rej(e);
            }
        });
        if (typeof cb === "function") {
            p.then(
                (v) => later(() => ctx.withLastError(undefined, () => cb(ctx.own(v)))),
                (e) => later(() => ctx.withLastError(errText(e), () => cb(undefined)))
            );
            return undefined;
        }
        return p.then(
            (v) => new Promise((r) => later(() => r(ctx.own(v)))),
            (e) => new Promise((_r, rej) => later(() => rej(e instanceof Error ? e : new Error(String(e)))))
        );
    };
    const ev = (name: string) => ctx.event(name);
    const lastArgFn = (args: unknown[]) => (typeof args[args.length - 1] === "function" ? (args.pop() as (...a: any[]) => void) : undefined);
    const kind = ctx.kind;
    const extension = kind === "background" || kind === "extension";

    // ---- runtime ----
    const sendMessage = (...args: any[]) => {
        const cb = lastArgFn(args);
        // (extensionId?, message, options?)
        const message = args.length >= 2 && typeof args[0] === "string" && args[1] !== undefined && typeof args[1] !== "function" ? args[1] : args[0];
        const sent = b.sendRuntimeMessage(ctx, message);
        if (cb) {
            void sent.then((r) => ctx.withLastError(r.error, () => cb(ctx.own(r.response))));
            return undefined;
        }
        return sent.then((r) => {
            if (r.error === "Could not establish connection. Receiving end does not exist.") throw new Error(r.error);
            return ctx.own(r.response);
        });
    };
    const runtime: any = {
        id: b.extId,
        getURL: (p: string) => `${b.origin}/${String(p).replace(/^\//, "")}`,
        getManifest: () => jsonCopy(b.manifest),
        get lastError() {
            ctx.lastErrorChecked = true;
            return ctx.lastError;
        },
        sendMessage,
        connect: (...args: any[]) => {
            const info = args.find((a) => a && typeof a === "object") ?? {};
            return b.connect(ctx, info.name ?? "").api;
        },
        onMessage: ev("runtime.onMessage"),
    };
    if (kind !== "userScript") runtime.onConnect = ev("runtime.onConnect");
    if (extension) {
        Object.assign(runtime, {
            onInstalled: ev("runtime.onInstalled"),
            onStartup: ev("runtime.onStartup"),
            onSuspend: ev("runtime.onSuspend"),
            onUpdateAvailable: ev("runtime.onUpdateAvailable"),
            onUserScriptConnect: ev("runtime.onUserScriptConnect"),
            onUserScriptMessage: ev("runtime.onUserScriptMessage"),
            onMessageExternal: ev("runtime.onMessageExternal"),
            onConnectExternal: ev("runtime.onConnectExternal"),
            getContexts: (filter: any, cb?: unknown) => call(cb, () => contextsMatching(b, filter ?? {})),
            getPlatformInfo: (cb?: unknown) => call(cb, () => ({ os: "mac", arch: "arm", nacl_arch: "arm" })),
            setUninstallURL: (_u: string, cb?: unknown) => call(cb, () => undefined),
            openOptionsPage: (cb?: unknown) => call(cb, async () => void (await b.openTab(`${b.origin}/${b.manifest.options_ui?.page ?? "editor.html"}`))),
            reload: () => later(() => void b.reloadExtension()),
            requestUpdateCheck: (cb?: unknown) => call(cb, () => ({ status: "no_update" })),
            connectNative: (app: string) => b.deadPort(ctx, app, "Specified native messaging host not found.").api,
            sendNativeMessage: (_app: string, _m: unknown, cb?: unknown) => call(cb, () => Promise.reject(new Error("Specified native messaging host not found."))),
        });
    }
    const chrome: any = { runtime };
    if (kind === "userScript" || kind === "offscreen") return chrome;

    // ---- storage ----
    const area = (d: StorageData) => ({
        get: (keys?: unknown, cb?: unknown) => call(typeof keys === "function" ? keys : cb, () => d.get(typeof keys === "function" ? undefined : keys)),
        set: (items: Record<string, unknown>, cb?: unknown) => call(cb, () => d.set(items)),
        remove: (keys: string | string[], cb?: unknown) => call(cb, () => d.remove(keys)),
        clear: (cb?: unknown) => call(cb, () => d.clear()),
        getBytesInUse: (keys?: unknown, cb?: unknown) => call(typeof keys === "function" ? keys : cb, () => d.bytesInUse(typeof keys === "function" ? undefined : (keys as any))),
        getKeys: (cb?: unknown) => call(cb, () => [...d.data.keys()]),
        setAccessLevel: (_o: unknown, cb?: unknown) => call(cb, () => undefined),
        onChanged: ev(`storage.${d.name}.onChanged`),
        QUOTA_BYTES: d.name === "session" ? 10485760 : d.name === "sync" ? 102400 : 10485760,
    });
    chrome.storage = { local: area(b.storage.local), session: area(b.storage.session), sync: area(b.storage.sync), managed: area(b.storage.sync), onChanged: ev("storage.onChanged") };
    chrome.i18n = { getMessage: () => "", getUILanguage: () => "en-US", getAcceptLanguages: (cb?: unknown) => call(cb, () => ["en-US"]) };
    if (kind === "content") {
        chrome.dom = { openOrClosedShadowRoot: (el: any) => el?.shadowRoot ?? el?.[PropertySymbol.shadowRoot] ?? null };
        return chrome;
    }

    // ---- the extension's own contexts (worker, pages) ----
    const tabOf = (id: number) => {
        const t = b.tabs.get(id);
        if (!t) throw new Error(`No tab with id: ${id}.`);
        return t;
    };
    chrome.tabs = {
        TAB_ID_NONE: -1,
        query: (q: any, cb?: unknown) =>
            call(cb, () =>
                [...b.tabs.values()]
                    .filter((t) => (q.active === undefined || t.active === q.active) && (q.status === undefined || t.status === q.status))
                    .filter((t) => !q.url || [q.url].flat().some((p: string) => matchesPattern(p, t.url)))
                    .filter((t) => q.windowId === undefined || q.windowId < 0 || t.windowId === q.windowId)
                    .filter((t) => !(q.currentWindow || q.lastFocusedWindow || q.windowId === -2) || t.windowId === b.focusedWindow)
                    .map((t) => t.info())
            ),
        get: (id: number, cb?: unknown) => call(cb, () => tabOf(id).info()),
        getCurrent: (cb?: unknown) => call(cb, () => ctx.tab?.info()),
        create: (props: any, cb?: unknown) =>
            call(cb, () => {
                const tab = b.createTab(props.active ?? true);
                b.track(tab.page.goto(new URL(props.url ?? "about:blank", b.origin + "/").href));
                return { ...tab.info(), pendingUrl: props.url };
            }),
        update: (...args: any[]) => {
            const cb = lastArgFn(args);
            const [id, props] = typeof args[0] === "number" ? args : [ctx.tab?.id, args[0]];
            return call(cb, () => {
                const tab = tabOf(id);
                if (props.active) b.activate(id);
                // (tracked: the load, not a settle, which waits for what's tracked)
                if (props.url) b.track(tab.page.goto(new URL(props.url, tab.url).href));
                return tab.info();
            });
        },
        reload: (...args: any[]) => {
            const cb = lastArgFn(args);
            const id: number = typeof args[0] === "number" ? args[0] : (ctx.tab?.id ?? -1);
            return call(cb, () => void b.track(tabOf(id).page.goto(tabOf(id).url)));
        },
        remove: (ids: number | number[], cb?: unknown) => call(cb, async () => void (await Promise.all([ids].flat().map((id) => b.closeTab(id))))),
        sendMessage: (tabId: number, message: unknown, ...rest: any[]) => {
            const cb = lastArgFn(rest);
            const sent = b.sendTabMessage(ctx, tabId, message, rest[0] ?? {});
            if (cb) {
                void sent.then((r) => ctx.withLastError(r.error, () => cb(ctx.own(r.response))));
                return undefined;
            }
            return sent.then((r) => {
                if (r.error === "Could not establish connection. Receiving end does not exist.") throw new Error(r.error);
                return ctx.own(r.response);
            });
        },
        onCreated: ev("tabs.onCreated"),
        onUpdated: ev("tabs.onUpdated"),
        onRemoved: ev("tabs.onRemoved"),
        onActivated: ev("tabs.onActivated"),
        onReplaced: ev("tabs.onReplaced"),
        onHighlighted: ev("tabs.onHighlighted"),
        onAttached: ev("tabs.onAttached"),
        onDetached: ev("tabs.onDetached"),
        onMoved: ev("tabs.onMoved"),
    };
    const win = (populate?: boolean, id = b.focusedWindow) => ({ id, focused: id === b.focusedWindow, type: "normal", state: "normal", incognito: false, alwaysOnTop: false, ...(populate ? { tabs: [...b.tabs.values()].filter((t) => t.windowId === id).map((t) => t.info()) } : {}) });
    chrome.windows = {
        WINDOW_ID_NONE: -1,
        WINDOW_ID_CURRENT: -2,
        get: (id: number, opts?: any, cb?: unknown) =>
            call(typeof opts === "function" ? opts : cb, () => {
                if (!b.windows.has(id)) throw new Error(`No window with id: ${id}.`);
                return win(opts?.populate, id);
            }),
        getCurrent: (opts?: any, cb?: unknown) => call(typeof opts === "function" ? opts : cb, () => win(opts?.populate)),
        getLastFocused: (opts?: any, cb?: unknown) => call(typeof opts === "function" ? opts : cb, () => win(opts?.populate)),
        getAll: (opts?: any, cb?: unknown) => call(typeof opts === "function" ? opts : cb, () => [...b.windows].map((id) => win(opts?.populate, id))),
        create: (props: any, cb?: unknown) =>
            call(cb, () => {
                const id = b.createWindow(props?.focused !== false);
                const tab = b.createTab(true, id);
                const url = [props?.url ?? "about:blank"].flat()[0];
                b.track(tab.page.goto(new URL(url, b.origin + "/").href));
                return { ...win(false, id), tabs: [tab.info()] };
            }),
        update: (id: number, p: any, cb?: unknown) =>
            call(cb, () => {
                if (p?.focused) b.focusedWindow = id;
                return win(false, id);
            }),
        remove: (_id: number, cb?: unknown) => call(cb, () => undefined),
        onFocusChanged: ev("windows.onFocusChanged"),
        onCreated: ev("windows.onCreated"),
        onRemoved: ev("windows.onRemoved"),
    };

    const badgeOf = (tabId?: number) => {
        const key = tabId ?? "all";
        let s = b.badge.get(key);
        if (!s) b.badge.set(key, (s = { text: "" }));
        return s;
    };
    chrome.action = {
        setBadgeText: (d: any, cb?: unknown) => call(cb, () => void (badgeOf(d.tabId).text = d.text ?? "")),
        getBadgeText: (d: any, cb?: unknown) => call(cb, () => (b.badge.get(d?.tabId ?? "all") ?? b.badge.get("all"))?.text ?? ""),
        setBadgeBackgroundColor: (d: any, cb?: unknown) => call(cb, () => void (badgeOf(d.tabId).color = String(d.color))),
        getBadgeBackgroundColor: (d: any, cb?: unknown) => call(cb, () => badgeOf(d?.tabId).color ?? "#000"),
        setBadgeTextColor: (_d: any, cb?: unknown) => call(cb, () => undefined),
        setTitle: (d: any, cb?: unknown) => call(cb, () => void (badgeOf(d.tabId).title = d.title)),
        getTitle: (d: any, cb?: unknown) => call(cb, () => badgeOf(d?.tabId).title ?? b.manifest.action?.default_title ?? ""),
        setIcon: (_d: any, cb?: unknown) => call(cb, () => undefined),
        setPopup: (_d: any, cb?: unknown) => call(cb, () => undefined),
        getUserSettings: (cb?: unknown) => call(cb, () => ({ isOnToolbar: true })),
        openPopup: (_o?: any, cb?: unknown) => call(cb, () => undefined),
        enable: (_t?: any, cb?: unknown) => call(cb, () => undefined),
        disable: (_t?: any, cb?: unknown) => call(cb, () => undefined),
        onClicked: ev("action.onClicked"),
    };

    chrome.alarms = {
        create: (...args: any[]) => {
            const cb = lastArgFn(args);
            const [name, info] = typeof args[0] === "string" ? args : ["", args[0]];
            return call(cb, () => b.createAlarm(name, info ?? {}));
        },
        get: (...args: any[]) => {
            const cb = lastArgFn(args);
            return call(cb, () => b.alarmInfo(args[0] ?? ""));
        },
        getAll: (cb?: unknown) => call(cb, () => [...b.alarms.keys()].map((n) => b.alarmInfo(n))),
        clear: (...args: any[]) => {
            const cb = lastArgFn(args);
            return call(cb, () => b.clearAlarm(args[0] ?? ""));
        },
        clearAll: (cb?: unknown) => call(cb, () => [...b.alarms.keys()].every((n) => b.clearAlarm(n))),
        onAlarm: ev("alarms.onAlarm"),
    };

    const hasPerms = (p: any) => (p?.permissions ?? []).every((x: string) => b.granted.has(x));
    chrome.permissions = {
        contains: (p: any, cb?: unknown) => call(cb, () => hasPerms(p)),
        getAll: (cb?: unknown) => call(cb, () => ({ permissions: [...b.granted], origins: b.manifest.host_permissions ?? [] })),
        request: (p: any, cb?: unknown) =>
            call(cb, () => {
                const added = (p?.permissions ?? []).filter((x: string) => !b.granted.has(x));
                if (!b.acceptPermissionRequests) return hasPerms(p);
                for (const x of added) b.granted.add(x);
                if (added.length) later(() => b.emitAll((c) => c.kind === "background" || c.kind === "extension", ["permissions.onAdded", { permissions: added, origins: [] }]));
                return true;
            }),
        remove: (p: any, cb?: unknown) =>
            call(cb, () => {
                const gone = (p?.permissions ?? []).filter((x: string) => b.granted.delete(x));
                if (gone.length) later(() => b.emitAll((c) => c.kind === "background" || c.kind === "extension", ["permissions.onRemoved", { permissions: gone, origins: [] }]));
                return gone.length > 0;
            }),
        onAdded: ev("permissions.onAdded"),
        onRemoved: ev("permissions.onRemoved"),
    };

    // chrome.userScripts: there with the permission; with the extension's toggle off, every call fails
    Object.defineProperty(chrome, "userScripts", { enumerable: true, configurable: true, get: () => (b.granted.has("userScripts") ? userScripts : undefined) });
    const usOn = () => {
        if (!b.userScriptsToggle) throw new Error("The 'userScripts' API is only available for users when the 'Allow User Scripts' toggle is enabled.");
    };
    const userScripts = {
        register: (list: UserScriptReg[], cb?: unknown) =>
            call(cb, () => {
                usOn();
                for (const s of list) if (b.userScripts.has(s.id)) throw new Error(`Duplicate script ID '${s.id}'`);
                for (const s of list) b.userScripts.set(s.id, jsonCopy(s));
            }),
        update: (list: UserScriptReg[], cb?: unknown) =>
            call(cb, () => {
                usOn();
                for (const s of list) if (!b.userScripts.has(s.id)) throw new Error(`Script with ID '${s.id}' does not exist.`);
                for (const s of list) b.userScripts.set(s.id, { ...b.userScripts.get(s.id)!, ...jsonCopy(s) });
            }),
        unregister: (filter?: any, cb?: unknown) =>
            call(typeof filter === "function" ? filter : cb, () => {
                usOn();
                const ids: string[] | undefined = typeof filter === "object" ? filter?.ids : undefined;
                for (const id of ids ?? [...b.userScripts.keys()]) b.userScripts.delete(id);
            }),
        getScripts: (filter?: any, cb?: unknown) =>
            call(typeof filter === "function" ? filter : cb, () => {
                usOn();
                const ids: string[] | undefined = typeof filter === "object" ? filter?.ids : undefined;
                return [...b.userScripts.values()].filter((s) => !ids || ids.includes(s.id)).map((s) => jsonCopy(s));
            }),
        configureWorld: (cfg: any, cb?: unknown) =>
            call(cb, () => {
                usOn();
                b.worldConfigs.set(cfg?.worldId ?? "", jsonCopy(cfg));
            }),
        getWorldConfigurations: (cb?: unknown) => call(cb, () => (usOn(), [...b.worldConfigs.values()].map((c) => jsonCopy(c)))),
        resetWorldConfiguration: (worldId?: any, cb?: unknown) =>
            call(typeof worldId === "function" ? worldId : cb, () => {
                usOn();
                b.worldConfigs.delete(typeof worldId === "string" ? worldId : "");
            }),
        execute: (inj: any, cb?: unknown) =>
            call(cb, async () => {
                usOn();
                const docs = b.targetDocs(inj.target);
                return Promise.all(docs.map(async (d) => ({ frameId: d.frameId, documentId: d.documentId, result: await b.runUserScript(d, inj.world ?? "USER_SCRIPT", inj.js ?? [], inj.worldId ?? "", "execute") })));
            }),
    };

    chrome.scripting = {
        executeScript: (inj: any, cb?: unknown) =>
            call(cb, async () => {
                const docs = b.targetDocs(inj.target);
                const world = inj.world === "MAIN" ? "MAIN" : "ISOLATED";
                return Promise.all(
                    docs.map(async (d) => {
                        let result: unknown;
                        if (inj.func) result = b.runInWorld(d, world, `(${inj.func})(...${JSON.stringify(inj.args ?? [])})`, "scripting:func");
                        for (const f of inj.files ?? []) result = b.runInWorld(d, world, b.file(f)?.toString("utf8") ?? "", `${b.origin}/${f}`);
                        return { frameId: d.frameId, documentId: d.documentId, result: await result };
                    })
                );
            }),
        insertCSS: (_i: any, cb?: unknown) => call(cb, () => undefined),
        removeCSS: (_i: any, cb?: unknown) => call(cb, () => undefined),
    };

    chrome.offscreen = {
        Reason: new Proxy({}, { get: (_t, k) => k }),
        createDocument: (p: any, cb?: unknown) => call(cb, () => b.openOffscreen(p.url)),
        closeDocument: (cb?: unknown) => call(cb, () => b.closeOffscreen()),
        hasDocument: (cb?: unknown) => call(cb, () => !!b.offscreen),
    };

    const rules = (list: any[]) => ({
        get: (filter?: any, cb?: unknown) => call(typeof filter === "function" ? filter : cb, () => list.filter((r) => !filter?.ruleIds || filter.ruleIds.includes(r.id)).map((r) => jsonCopy(r))),
        update: (o: any, cb?: unknown) =>
            call(cb, () => {
                const remove = new Set<number>(o?.removeRuleIds ?? []);
                const kept = list.filter((r) => !remove.has(r.id));
                for (const r of o?.addRules ?? []) if (kept.some((k) => k.id === r.id)) throw new Error(`Rule with id ${r.id} does not have a unique ID.`);
                list.splice(0, list.length, ...kept, ...jsonCopy(o?.addRules ?? []));
            }),
    });
    const session = rules(b.sessionRules);
    const dynamic = rules(b.dynamicRules);
    chrome.declarativeNetRequest = {
        MAX_NUMBER_OF_SESSION_RULES: 5000,
        MAX_NUMBER_OF_DYNAMIC_RULES: 30000,
        MAX_NUMBER_OF_REGEX_RULES: 1000,
        GUARANTEED_MINIMUM_STATIC_RULES: 30000,
        getSessionRules: session.get,
        updateSessionRules: session.update,
        getDynamicRules: dynamic.get,
        updateDynamicRules: dynamic.update,
        isRegexSupported: (r: any, cb?: unknown) => call(cb, () => regexSupport(r?.regex ?? "", !!r?.requireCapturing)),
        getAvailableStaticRuleCount: (cb?: unknown) => call(cb, () => 30000),
        getEnabledRulesets: (cb?: unknown) => call(cb, () => []),
        updateEnabledRulesets: (_o: any, cb?: unknown) => call(cb, () => undefined),
        getMatchedRules: (_f: any, cb?: unknown) => call(typeof _f === "function" ? _f : cb, () => ({ rulesMatchedInfo: [] })),
        setExtensionActionOptions: (_o: any, cb?: unknown) => call(cb, () => undefined),
        onRuleMatchedDebug: ev("declarativeNetRequest.onRuleMatchedDebug"),
    };

    // listeners keep their filter (urls, types, tabId) and extra info options (requestHeaders…)
    const webRequestEvent = (name: string) => {
        const list = () => {
            let l = ctx.webRequestListeners.get(name);
            if (!l) ctx.webRequestListeners.set(name, (l = []));
            return l;
        };
        return {
            addListener: (fn: (d: any) => void, filter?: any, extra?: string[]) => {
                if (list().some((l) => l.fn === fn)) return;
                list().push({ fn, filter, extra: extra ?? [] });
                if (ctx.kind === "background") b.workerHadWebRequest = true;
            },
            removeListener: (fn: (d: any) => void) => {
                const l = list();
                const i = l.findIndex((x) => x.fn === fn);
                if (i >= 0) l.splice(i, 1);
            },
            hasListener: (fn: (d: any) => void) => list().some((l) => l.fn === fn),
            hasListeners: () => list().length > 0,
        };
    };
    chrome.webRequest = Object.fromEntries(
        ["onBeforeRequest", "onBeforeSendHeaders", "onSendHeaders", "onHeadersReceived", "onAuthRequired", "onResponseStarted", "onBeforeRedirect", "onCompleted", "onErrorOccurred", "onActionIgnored"].map((n) => [n, webRequestEvent(n)])
    );
    chrome.webRequest.handlerBehaviorChanged = (cb?: unknown) => call(cb, () => undefined);

    chrome.webNavigation = {
        getFrame: (d: any, cb?: unknown) =>
            call(cb, () => {
                const doc = b.targetDocs({ tabId: d.tabId, ...(d.documentId ? { documentIds: [d.documentId] } : { frameIds: [d.frameId ?? 0] }) })[0];
                return doc ? { url: doc.url, parentFrameId: doc.parentFrameId, documentId: doc.documentId, errorOccurred: false, frameId: doc.frameId, documentLifecycle: "active", frameType: doc.frameId ? "sub_frame" : "outermost_frame" } : null;
            }),
        getAllFrames: (d: any, cb?: unknown) =>
            call(cb, () => b.targetDocs({ tabId: d.tabId, allFrames: true }).map((doc) => ({ url: doc.url, frameId: doc.frameId, parentFrameId: doc.parentFrameId, documentId: doc.documentId, errorOccurred: false, processId: 1 }))),
        ...Object.fromEntries(["onBeforeNavigate", "onCommitted", "onDOMContentLoaded", "onCompleted", "onErrorOccurred", "onCreatedNavigationTarget", "onReferenceFragmentUpdated", "onHistoryStateUpdated", "onTabReplaced"].map((n) => [n, ev(`webNavigation.${n}`)])),
    };

    const noDebugger = () => Promise.reject(new Error("The fake browser has no debugger (strategy cdp stays in the browser e2e suites)"));
    chrome.debugger = {
        attach: (_t: any, _v: string, cb?: unknown) => call(cb, noDebugger),
        detach: (_t: any, cb?: unknown) => call(cb, noDebugger),
        sendCommand: (_t: any, _m: string, _p?: any, cb?: unknown) => call(typeof _p === "function" ? _p : cb, noDebugger),
        getTargets: (cb?: unknown) => call(cb, () => []),
        onEvent: ev("debugger.onEvent"),
        onDetach: ev("debugger.onDetach"),
    };

    chrome.proxy = {
        settings: {
            get: (_d: any, cb?: unknown) => call(cb, () => ({ levelOfControl: "controllable_by_this_extension", value: jsonCopy(b.proxy) })),
            set: (d: any, cb?: unknown) =>
                call(cb, () => {
                    b.proxy = jsonCopy(d?.value ?? { mode: "system" });
                    later(() => b.emitAll((c) => c.kind === "background", ["proxy.settings.onChange", { levelOfControl: "controlled_by_this_extension", value: jsonCopy(b.proxy) }]));
                }),
            clear: (_d: any, cb?: unknown) => call(cb, () => void (b.proxy = { mode: "system" })),
            onChange: ev("proxy.settings.onChange"),
        },
        onProxyError: ev("proxy.onProxyError"),
    };
    return chrome;
}

/** chrome.runtime.getContexts */
function contextsMatching(b: FakeBrowser, filter: { contextTypes?: string[]; documentUrls?: string[] }): any[] {
    const out: any[] = [];
    for (const c of b.extensionContexts()) {
        const contextType = c.kind === "background" ? "BACKGROUND" : c.kind === "offscreen" ? "OFFSCREEN_DOCUMENT" : c.tab ? "TAB" : "POPUP";
        if (filter.contextTypes && !filter.contextTypes.includes(contextType)) continue;
        if (filter.documentUrls && !filter.documentUrls.includes(c.url)) continue;
        out.push({ contextType, contextId: String(c.id), tabId: c.tab?.id ?? -1, windowId: c.tab ? 1 : -1, frameId: c.tab ? 0 : -1, documentUrl: c.kind === "background" ? undefined : c.url, documentOrigin: c.kind === "background" ? undefined : b.origin, incognito: false });
    }
    return out;
}

/**
 * chrome.declarativeNetRequest.isRegexSupported: RE2's syntax (re2js, a port
 * of the engine Chrome uses), then Chrome's 2 KB compiled-size limit as the
 * testing package estimates it (character classes, plus captures when the
 * rule needs them: src/shared/dnrRules.ts regexCost). The limit sits where
 * Chrome draws it for the rules suite's routes: 12 fits, 19 doesn't.
 */
export const REGEX_COST_LIMIT = 15;
function regexSupport(regex: string, requireCapturing: boolean): { isSupported: boolean; reason?: string } {
    try {
        RE2JS.compile(regex);
    } catch {
        return { isSupported: false, reason: "syntaxError" };
    }
    const { classes, captures } = regexCost(regex);
    const cost = classes + (requireCapturing ? captures : 0);
    if (process.env.FAKE_BROWSER_TRACE) console.log(`[trace regex] cost ${cost} (${classes} classes, ${captures} captures${requireCapturing ? ", capturing" : ""}) ${regex.slice(0, 80)}`);
    return cost > REGEX_COST_LIMIT ? { isSupported: false, reason: "memoryLimitExceeded" } : { isSupported: true };
}

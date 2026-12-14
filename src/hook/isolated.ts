/**
 * Chrome MV3: the runtime for one script's `tweak.onPage` code,
 * in a `chrome.userScripts` USER_SCRIPT world (background/userScripts.ts
 * registers it after a one-line prelude naming the script). The world
 * shares the page's DOM, not its JavaScript, and the page can't reach it.
 *
 * Where one of the script's isolated routes matches the frame, it opens the
 * L6 port (`tt-user-script`) to the owner and asks for the code
 * (`iso.load`), then compiles it the way the bridge does in MV2
 * (`runPageScripts`) and runs the handlers at their `when`. Over L6 go the
 * script's Log lines and `tweak.storage`, and — in the top frame — the calls
 * between this code and the script's overlay, which the owner relays
 * through the page's bridge (L2) to the overlay frame (L3). Calls into its
 * onSite handles go to the hook over window messages; into its own onPage
 * handles, straight to this world's handlers. Its stores
 * (`tweak.globalStore`, this page's `tweak.pageStore` copies) are replicas
 * primed by `iso.load` and synced over L6; its `tweak.siteStore`s are
 * mirrors of the hook's, over window messages. A save arrives as
 * `iso.update`: load again, re-run if the code changed. Without a link (the
 * service worker restarted, the page was in the back/forward cache) the
 * bridge's `iso.wake` window message or the page's `pageshow` opens one,
 * which loads again.
 */
import { formatScriptError, reportUncaught } from "../shared/scriptError";
import { makeScriptConsole, formatLogArgs, scriptLogLine, type ScriptLogLevel } from "../shared/scriptLog";
import { scriptFunction } from "../shared/scriptFn";
import { makeLibRequire } from "../shared/scriptImports";
import { ScriptModuleRuntime } from "../shared/moduleRuntime";
import { builtinsReady, scriptBuiltin, ensureBuiltins, setBuiltinLoader, shippedSources, sourceLoader } from "../shared/builtins";
import { makePageShim, domHandlersFor, scheduleDocument, fireRun, pageCtxBase, type PageDocumentHandler } from "../shared/pageShim";
import { reactOf, ScriptLife, type Generation, type ReactDomClient } from "../shared/runLifecycle";
import { hotRegistry } from "../shared/hotRefresh";
import { portEndpoint, type Endpoint, type IsoInit } from "../shared/wire";
import { Exposer, RpcClient, isRpcCall, TOP_FRAME_ONLY, type RpcResult } from "../shared/rpc";
import { inertRemote } from "../shared/remote";
import { followsNav, isDebuggerSafeOverlay, isTopFrame, routeMayMatch, runsInFrame, type PlaceApi, type RouteMeta } from "../shared/route";
import { NavRoutes, watchUrl } from "../shared/navRoutes";
import { ReplicaHub } from "../shared/storeReplica";
import { tabScopeOfPage } from "../shared/storeOps";
import { SiteMirrors } from "../shared/siteStoreMirror";
import { SITE_DOWN_KINDS } from "../shared/siteStoreHost";
import { FrameShortcuts, withIframes } from "../shared/shortcut";
import { FrameKeyOffers } from "../shared/frameKeys";
import { instrumentIsolatedWorld, PageMetricsTracker, type RawTimers } from "../shared/pageMetrics";

(() => {
    const me = ((globalThis as any).__ttIsoQ as { s: string; routes: RouteMeta[] }[] | undefined)?.shift();
    // (a runtime injected into an iframe that none of its handlers runs in, e.g. into an open tab's every frame, does nothing)
    if (!me || !me.routes.some((r) => routeMayMatch(r, location.href) && runsInFrame(r, isTopFrame()))) return;
    const s = me.s;
    // One launcher per script in this document, even if document_start and a hot bootstrap race.
    const launchers: Map<string, () => void> = ((globalThis as any).__ttIsoLaunchers ??= new Map());
    const existing = launchers.get(s);
    if (existing) return existing();
    const metrics = new PageMetricsTracker();
    // Instrument timers and MutationObserver in this script's dedicated USER_SCRIPT world.
    // Internal runtime timers use rawTimers so extension bookkeeping isn't billed to the tweak.
    const rawTimers = instrumentIsolatedWorld(metrics);
    let active = false;
    const start = () => {
        if (active || !chrome.runtime?.id) return;
        active = true;
        startRun(s, metrics, rawTimers, () => { active = false; });
    };
    launchers.set(s, start);
    window.addEventListener("message", (e) => {
        // Only a hint; iso.load still checks the enabled script and the sender's frame.
        if (!active && e.source === window && e.data?.source === "res-override-bridge" && e.data.kind === "iso.wake" && e.data.scriptIds?.includes(s)) start();
    });
    start();
})();

function startRun(s: string, metrics: PageMetricsTracker, rawTimers: RawTimers, stoppedRun: () => void): void {
    const top = window === window.top;
    const listeners = new AbortController();
    /** the script's name (from iso.load), for errors raised before or outside a run */
    let scriptName = s;
    /** the files its current code ran (its entry and the modules it imported): their errors are its own */
    let files = new Set<string>();
    reportUncaught(window, (file) => (files.has(file) ? (e, context) => log("error", formatScriptError(scriptName, e, context)) : undefined), listeners.signal);

    let current: Endpoint | null = null;
    let link: Promise<Endpoint> | null = null;
    /** the port under the link */
    let linkPort: chrome.runtime.Port | null = null;
    /** the owner refused this frame: nothing more to do */
    const runtime = new ScriptModuleRuntime({
        onError: (e, ctx) => log("error", formatScriptError(scriptName, e, ctx)),
    });
    let stopped = false;
    /** keep the link up (top frame with an overlay: its calls must find us) */
    let eager = false;
    let backoff = 50;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let codeHash: string | null = null;
    let tries = 0;

    /** the script's store replicas (made when its code first uses one) */
    let hub: ReplicaHub | null = null;
    let page = "";

    const exposer = new Exposer();
    const client = new RpcClient((call) => {
        linkUp().then(
            (ep) => ep.push("rpc.call", call, s),
            () => client.receive({ cid: call.cid, ok: false, error: { name: "DisconnectedError", message: `${call.fn}(): no link to the extension` } })
        );
    });

    // calls into the script's onSite handlers: straight to the hook (main
    // world) over window messages. The page sees and can forge both ways, so
    // the answers are page data. A handle whose route matches the page tags
    // its calls with this version of the onSite code: the hook waits for it
    // when a save reached this world first (hook.ts answerCall).
    let siteV = "";
    let siteHere = new Set<string>();
    const pageClient = new RpcClient((call) =>
        window.postMessage({ source: "res-override-bridge", kind: "rpc.call", s, call, v: siteHere.has(call.h) ? siteV : undefined }, "/")
    );
    // calls into its own onPage handlers: answered here (JSON copies, like any handle's)
    const local: RpcClient = new RpcClient((call) => exposer.answer(call, (r) => local.receive(r)));
    // a compile's handles call with its signal: they abort once a reload replaced it and its runs ended
    const handle = (gen: Generation) => (api: PlaceApi, key: string, route: RouteMeta) => {
        const sig = () => gen.signal;
        if (api === "onSite" && routeMayMatch(route, location.href) && runsInFrame(route, top)) siteHere.add(key);
        return api === "onSite"
            ? pageClient.remote(key, sig)
            : api === "onPage" || (api === "onOverlay" && isDebuggerSafeOverlay(route))
              ? local.remote(key, sig)
              : top
                ? client.remote(key, sig)
                : inertRemote(TOP_FRAME_ONLY);
    };
    let reactDom: () => ReactDomClient = () => {
        throw new Error("no React");
    };
    /** debugger-safe overlay handlers: their floating ctx.mount UI goes in the top layer */
    let overlayKeys = new Set<string>();
    let modalWarned = false;
    const life = new ScriptLife({
        doc: document,
        react: () => reactDom(),
        topLayer: (h) => overlayKeys.has(h),
        log: (level, msg) => log(level, msg),
        onError: (e) => log("error", formatScriptError(scriptName, e, "onPage")),
        // f.shortcut: keys pressed in that iframe
        frameCtx: (doc, signal) => ({ shortcut: (combo: string, fn: () => unknown, opts?: any) => keys.add(s, combo, fn, opts, signal, doc.defaultView!) }),
        metrics,
    });
    /** handlers with `navigation`, and ctx.onNavigate: in-place URL changes */
    const navs: NavRoutes<PageDocumentHandler> = new NavRoutes(() => listeners.signal.addEventListener("abort", watchUrl((url) => navs.nav(url)), { once: true }));
    /** ctx.shortcut in cross-origin iframes: keep the link up while there are any */
    let keyHold = false;
    let linked = 0;
    const offers = new FrameKeyOffers(linkUp, undefined, (on) => (keyHold = on));
    /** ctx.shortcut: keys pressed in this frame (listening from the start, before the page) */
    const keys = new FrameShortcuts(window, {
        name: () => scriptName,
        error: (_s, e) => log("error", formatScriptError(scriptName, e, "ctx.shortcut")),
        warn: (_s, msg) => log("warn", msg),
        offers,
    });
    const CONTEXT_DEAD = /context invalidated/i;
    function stopAll(): void {
        if (stopped) return;
        stopped = true;
        listeners.abort();
        if (timer) {
            rawTimers.clearTimeout(timer);
            timer = null;
        }
        try {
            linkPort?.disconnect();
        } catch {}
        current?.close("the script stopped");
        exposer.close();
        life.stop();
        runtime.dispose();
        keys.stop();
        hub?.retain([]);
        site?.dispose();
        for (const c of [client, local, pageClient]) c.abort("the script stopped");
        stoppedRun();
    }

    window.addEventListener("message", (e: MessageEvent) => {
        const d = e.data;
        if (e.source !== window || !d) return;
        // a fresh bridge attached after an extension reload: if our extension context died, tear down cleanly
        if (d.source === "res-override-bridge" && d.kind === "bridgeHello") {
            try {
                if (!chrome.runtime?.id) stopAll();
            } catch {
                stopAll();
            }
            return;
        }
        // the bridge, after a save: it reaches this world over its link, so without one (the service worker
        // restarted) it loads again. The page can post this too: that only loads the script's own code again
        if (d.source === "res-override-bridge" && d.kind === "iso.wake") {
            if (!stopped && !link && d.scriptIds?.includes(s)) linkUp().catch(() => {});
            return;
        }
        if (d.source === "res-override-bridge" && d.kind === "perf.req" && typeof d.reqId === "string") {
            if (!stopped && codeHash !== null) {
                window.postMessage({ source: "res-override-iso", kind: "perf.res", reqId: d.reqId, entry: { scriptId: s, world: "isolated", ...life.metricsSnapshot() } }, "/");
            }
            return;
        }
        if (d.source !== "res-override-hook") return;
        if (d.kind === "rpc.result" && d.s === s) pageClient.receive(d.result);
        else if (SITE_DOWN_KINDS.has(d.kind)) site?.receive(d);
    }, { signal: listeners.signal });
    // back from the back/forward cache: the browser closed the link when the page went in and this world isn't told.
    // A new one loads the code again and runs it when it changed meanwhile
    window.addEventListener("pageshow", (e) => {
        if (!e.persisted || stopped) return;
        try {
            linkPort?.disconnect();
        } catch {}
        current?.close("the page was in the back/forward cache");
        link = null;
        linkUp().catch(() => {});
    }, { signal: listeners.signal });

    /** the bound link (opened and loaded on demand); rejects when the owner is unreachable or refused */
    function linkUp(): Promise<Endpoint> {
        if (stopped) return Promise.reject(new Error("stopped"));
        if (link) return link;
        const p = (async () => {
            let port: chrome.runtime.Port;
            try {
                port = chrome.runtime.connect({ name: "tt-user-script" });
            } catch (e: any) {
                if (CONTEXT_DEAD.test(e?.message || "")) stopAll();
                throw e;
            }
            linkPort = port;
            const ep = portEndpoint(port);
            ep.on("rpc.call", (c) => isRpcCall(c) && exposer.answer(c, (r: RpcResult) => ep.push("rpc.result", r, s)));
            ep.on("rpc.result", (r) => client.receive(r));
            ep.on("overlay.closed", () => client.disconnect("the overlay closed"));
            ep.on("iso.update", () => void load(ep).catch(() => {}));
            ep.on("frameKeys.hit", (a) => offers.hit(a?.token));
            ep.onClose(() => {
                if (current === ep) current = null;
                if (link === p) link = null;
                client.disconnect("the link to the extension closed");
                try {
                    if (!chrome.runtime?.id) {
                        stopAll();
                        return;
                    }
                } catch {
                    stopAll();
                    return;
                }
                // reconnect while the first load is pending, while an overlay may call, and while stores are in use
                if ((eager || hub || keyHold || (codeHash === null && ++tries < 10)) && !stopped && !timer)
                    timer = rawTimers.setTimeout(() => {
                        timer = null;
                        linkUp().catch(() => {});
                    }, backoff);
                backoff = Math.min(backoff * 2, 2000);
            });
            await load(ep);
            current = ep;
            // a new link: the old one's offers went with it
            if (linked++) offers.relink();
            // after load: ops need the link bound to the script
            hub?.attach(ep);
            rawTimers.setTimeout(() => {
                if (current === ep) backoff = 50;
            }, 2000);
            return ep;
        })();
        link = p;
        p.catch(() => {
            if (link === p) link = null;
        });
        return p;
    }

    /** ask for the code; run it when it changed */
    async function load(ep: Endpoint): Promise<void> {
        let init: IsoInit;
        try {
            init = await ep.call("iso.load", { url: location.href }, s);
        } catch (e: any) {
            if (!ep.closed && e?.name !== "DisconnectedError" && e?.name !== "TimeoutError") {
                // disabled, deleted or no longer isolated here
                stopAll();
                ep.close("refused");
            }
            throw e;
        }
        if (stopped || ep.closed) return;
        eager = top && init.overlay;
        page = init.page;
        primed = { [s]: init.stores, ...init.libStores };
        hub?.prime(primed);
        if (init.codeHash !== codeHash) run(init, codeHash !== null);
    }

    /** the script's `tweak.siteStore` mirrors (made when its code first uses one) */
    let site: SiteMirrors | null = null;
    const siteStores = () =>
        (site ??= new SiteMirrors({
            ctx: "isolated",
            post: (m) => window.postMessage({ source: "res-override-bridge", ...m }, "/"),
            log: (_s, msg, level) => log(level, msg),
        }));

    let primed: Record<string, IsoInit["stores"]> = {};
    function stores(): ReplicaHub {
        if (hub) return hub;
        const h = (hub = new ReplicaHub({ ctx: "isolated", log: (_s, msg, level) => log(level, msg) }));
        h.prime(primed);
        // the first use is while the code runs (inside `load`): attach once the link is bound
        if (current) h.attach(current);
        else linkUp().catch(() => {});
        return h;
    }

    function log(level: ScriptLogLevel, msg: string): void {
        linkUp().then(
            (ep) => ep.push("log", { level, msg }, s),
            () => {}
        );
    }

    /** once per document: tags its Network row with this script */
    const ran = new Set<string>();
    function noteRan(api: "onPage" | "onOverlay", name: string): void {
        if (ran.has(api)) return;
        ran.add(api);
        linkUp().then(
            (ep) => ep.push("ran", { api, name }, s),
            () => {}
        );
    }

    // the built-in React: evaluated in this world from the owner's copy (a <script> tag would put it in the page)
    setBuiltinLoader(sourceLoader(() => linkUp().then((ep) => ep.call("builtin.react", {}, s))));

    function run(init: IsoInit, hot: boolean): void {
        if (codeHash !== null) exposer.reset();
        codeHash = init.codeHash;
        siteV = init.siteV;
        siteHere = new Set();
        scriptName = init.name;
        const { codes, packages } = shippedSources([init.src], init.libs);
        if (builtinsReady(codes, packages)) return exec(init, hot);
        ensureBuiltins(codes, packages).then(
            () => !stopped && codeHash === init.codeHash && exec(init, hot),
            (e: any) => log("error", formatScriptError(init.name, new Error(`the built-in React didn't load: ${e?.message || e}`), "onPage"))
        );
    }

    function exec(init: IsoInit, hot: boolean): void {
        const gen = life.begin();
        const allowShadowOverlay = top && !!init.shadowOverlay;
        const shadowMode = allowShadowOverlay && (init.shadowOverlay === "all" ? "all" : true);
        const makeShim = () =>
            makePageShim({
                params: init.params || {},
                world: "isolated",
                debuggerSafeOverlays: shadowMode,
                stores: { store: (n, initial, persist, sync) => stores().store(s, n, initial, persist, sync), tabStore: (n, initial) => stores().tabStore(s, n, initial, tabScopeOfPage(page)), pageStore: (n, initial) => stores().pageStore(s, n, initial, page) },
                siteStore: (n, initial) => siteStores().store(s, n, initial),
                exposer,
                call: handle(gen),
                log: (source, ...args) => log("info", scriptLogLine(init.name, source, formatLogArgs(args))),
                storage: {
                    get: (key: string) => linkUp().then((ep) => ep.call("storage.get", { key }, s)).then((r) => r.value, () => undefined),
                    set: (key: string, value: any) => linkUp().then((ep) => ep.call("storage.set", { key, value }, s)).then(() => null, () => null),
                },
                setParam: (key, value, lib) => linkUp().then((ep) => ep.call("param.set", { key, value, lib }, s)).then(() => undefined),
                fetch: (request, bypass) => linkUp().then((ep) => ep.call("fetch", { request, bypass }, s)),
                toast: (spec) => linkUp().then((ep) => ep.call("toast", { spec }, s)),
            });
        const consoleProxy = makeScriptConsole((level, source, text) => log(level, scriptLogLine(init.name, source, text)));
        let dom: PageDocumentHandler[];
        const ran = new Set([init.name]);
        runtime.begin();
        try {
            const entryFn = scriptFunction(init.src, init.name);
            const codeOf = (importer: string) => (importer === init.name ? init.src : (init.libs.find((l) => l.name === importer)?.src ?? ""));
            const shim = makeShim();
            runtime.bindHost(shim.host);
            // the tweak's modules run with its `tweak`: their handlers, params and stores are its own
            const requireFrom = makeLibRequire(
                init.libs,
                (lib, require, moduleObj) => {
                    ran.add(lib.name);
                    const libFn = scriptFunction(lib.src!, lib.name);
                    if (!lib.syntaxError) runtime.prepareModule(lib.name, moduleObj);
                    libFn(runtime.liveHost, consoleProxy, require, moduleObj, moduleObj.exports);
                },
                { builtin: scriptBuiltin(codeOf, hotRegistry(init.name).begin()), cache: runtime.cache }
            );
            const moduleObj: { exports: any; hot?: any } = { exports: {} as any };
            runtime.prepareModule(init.name, moduleObj);
            shim.top(() => entryFn(shim.host, consoleProxy, requireFrom(init.name), moduleObj, moduleObj.exports));
            for (const name of runtime.cache.usedNames()) ran.add(name);
            runtime.commit();
            dom = allowShadowOverlay ? [...shim.dom, ...shim.shadowOverlays] : shim.dom;
            overlayKeys = new Set(allowShadowOverlay ? shim.shadowOverlays.map((d) => d.h) : []);
            reactDom = () => reactOf(requireFrom(init.name));
            files = ran;
        } catch (e: any) {
            // the previous code keeps running
            runtime.rollback();
            exposer.revert();
            exposer.done();
            life.discard(gen);
            log("error", formatScriptError(init.name, e, "onPage compile"));
            return;
        }
        const matching = domHandlersFor(dom, location.href, exposer);
        exposer.done();
        const fire = (d: PageDocumentHandler, url: string) => {
            const api = isDebuggerSafeOverlay(d.route) ? "onOverlay" : "onPage";
            try {
                const report = (e: unknown) => log("error", formatScriptError(init.name, e, api));
                fireRun(
                    life,
                    gen,
                    d,
                    (signal) => ({
                        ...pageCtxBase(url),
                        // a top-frame handler (the default) isn't in the iframes: its shortcuts hear keys pressed in them by default
                        shortcut: (combo: string, fn: () => unknown, opts?: any) => keys.add(s, combo, fn, d.route.frames === "all" ? opts : withIframes(opts), signal),
                        onNavigate: navs.onNavigate(signal, report),
                        ...(api === "onOverlay" && {
                            modal: () => {
                                if (modalWarned) return;
                                modalWarned = true;
                                log("warn", scriptLogLine(init.name, "onOverlay", "ctx.modal does nothing in a debugger-safe overlay: it draws in the page, so it can't make the page inert"));
                            },
                        }),
                    }),
                    exposer,
                    report
                );
                noteRan(api, init.name);
            } catch (e: any) {
                log("error", formatScriptError(init.name, e, api));
            }
        };
        for (const d of matching) if (!followsNav(d.route)) scheduleDocument(d.when, () => fire(d, location.href), hot);
        navs.set({ dom, url: location.href, now: hot, fire, stop: (d) => life.stopRun(d.h, "the page navigated away"), exposer, schedule: scheduleDocument });
        life.commit(gen);
    }

    linkUp().catch(() => {});
}

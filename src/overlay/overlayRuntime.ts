/**
 * The overlay frame (overlay.html): one script's GUI over one tab's top
 * page. The bridge frames it (inside a closed shadow root) and hands it a
 * MessagePort (L3); everything the frame needs comes over that port —
 * the script's code comes from the background through the bridge's
 * extension port, never through the page.
 *
 * Here the script's module graph evaluates with network and onPage
 * registrations inert; its overlay handlers (`tweak.onOverlay`) run at their
 * `when`. A save recompiles here (`overlay.update`) and re-runs the
 * handlers as new runs (shared/runLifecycle.ts): the frame stays. Stores
 * are replicas (shared/storeReplica.ts), `fetch` and `tweak.fetch` fetch as
 * the page (the bridge does it, with the page's cookies), calls into
 * onPage code and back go through shared/rpc.ts, and the frame reports
 * its visible areas so the bridge lets clicks through everywhere else.
 *
 * A toast pane's frame (`init.pane`) runs the same module graph but no
 * onOverlay handlers: it draws one `tweak.toastPane` anchored to the toast's
 * rect inside a full-viewport frame, reporting both its content height and its
 * visible rects so popups can overflow the toast card.
 */
import { compileScript, runInTweak, type ResApiOverrides } from "../shared/compile";
import { messagePortEndpoint, type Endpoint, type OverlayInit } from "../shared/wire";
import { ReplicaHub } from "../shared/storeReplica";
import { tabScopeOfPage } from "../shared/storeOps";
import { SiteMirrors } from "../shared/siteStoreMirror";
import { ensureBuiltins, scriptBuiltin } from "../shared/builtins";
import { makeLibRequire } from "../shared/scriptImports";
import { ScriptModuleRuntime } from "../shared/moduleRuntime";
import type { TweakHost } from "../shared/tweakApi";
import type { PackageModules } from "../shared/packageImports";
import { Exposer, RpcClient, isRpcCall } from "../shared/rpc";
import { inertRemote } from "../shared/remote";
import { followsNav, isDebuggerSafeOverlay, isSiteRoute, routeMatches, type DocumentWhen } from "../shared/route";
import { NavRoutes } from "../shared/navRoutes";
import { fireRun, pageCtxBase, type PageDocumentHandler } from "../shared/pageShim";
import { reactOf, ScriptLife, type Generation, type ReactDomClient } from "../shared/runLifecycle";
import type { PaneRect, PaneToast } from "../shared/wire";
import type { ToastPaneEntry } from "../shared/compile";
import { hotRegistry } from "../shared/hotRefresh";
import { fromWireResponse, toWireRequest } from "../shared/ttFetch";
import { formatScriptError } from "../shared/scriptError";
import { formatLogArgs, scriptLogLine, type ScriptLogLevel } from "../shared/scriptLog";
import { collectRects, normalizeRects, watchRects } from "../shared/overlayRects";
import { ShortcutRegistry, watchShortcuts, shortcutPriority, shortcutFrames, runShortcut, type ShortcutOptions } from "../shared/shortcut";

const PHASES: DocumentWhen[] = ["document_start", "document_end", "document_idle"];
const rank = (p: DocumentWhen | undefined) => PHASES.indexOf(p ?? "document_end");

const LIB_REMOTE = "handles from an imported library don't connect; register the handler in the script itself";

export interface OverlayRuntime {
    client: RpcClient;
    exposer: Exposer;
    /** the handlers that ran so far (their route indexes) */
    ran: Set<number>;
    /** measure the visible areas now and report them when they changed */
    measure(): void;
    stop(): void;
}

export interface OverlayEnv {
    win: Window & typeof globalThis;
    doc: Document;
    /** replace the frame's global `fetch` (default true) */
    patchFetch?: boolean;
    /** watch the DOM and report rects (default true) */
    watchRects?: boolean;
    /** which key events count as the user's (default: `isTrusted`) */
    trustedKey?: (e: KeyboardEvent) => boolean;
    /** the Fast Refresh registry's key (default: the script's name; the test loader keeps each page's apart) */
    hotKey?: string;
    /**
     * A toast pane drawn in the page (the "Debugger-friendly overlays" setting,
     * src/overlay/paneWorld.ts): draw into this closed shadow root and leave the
     * window alone (no fetch patch, key, error or pointer listeners: they're the page's).
     */
    paneRoot?: ShadowRoot;
}

/** run `init`'s script in this frame, talking to the bridge over `ep` */
export async function startOverlay(ep: Endpoint, init: OverlayInit, env: OverlayEnv = { win: window as any, doc: document }): Promise<OverlayRuntime> {
    const { win, doc } = env;
    const s = init.s;
    const paneMode = !!init.pane;
    const inPage = !!env.paneRoot;
    const log = (level: ScriptLogLevel, msg: string) => ep.push("log", { level, msg });
    const errorLine = (e: any, context: string) => formatScriptError(init.name, e, context);

    const hub = new ReplicaHub({ ctx: "overlay", log: (_s, msg, level) => log(level, msg) });
    hub.prime({ [s]: init.stores, ...init.libStores });
    hub.attach(ep);
    ep.on("store.resync", () => hub.reconnect());
    // `tweak.siteStore`: the page's (the bridge relays, for this script's own)
    const site = new SiteMirrors({ ctx: "overlay", post: (m) => !ep.closed && ep.push("site.up", m), log: (_s, msg, level) => log(level, msg) });
    ep.on("site.down", (m) => site.receive(m));
    ep.onClose(() => site.dispose());

    const client = new RpcClient((call) => {
        if (ep.closed) throw new Error("the overlay was closed");
        ep.push("rpc.call", call);
    });
    const exposer = new Exposer();
    ep.on("rpc.result", (r) => void client.receive(r));
    ep.on("rpc.call", (c) => {
        if (isRpcCall(c)) exposer.answer(c, (r) => ep.push("rpc.result", r));
    });
    ep.onClose((why) => client.disconnect(`the overlay was closed (${why})`));
    // the overlay's own onOverlay handles, answered here
    const local: RpcClient = new RpcClient((call) => exposer.answer(call, (r) => local.receive(r)));
    ep.onClose((why) => local.disconnect(`the overlay was closed (${why})`));

    // the bridge's `when` and `nav` can come while React loads: keep the latest
    const ran = new Set<number>();
    /** handlers with `navigation`, and ctx.onNavigate (the bridge watches the URL and says `nav`) */
    const navs = new NavRoutes<PageDocumentHandler>(() => {});
    /** their runs waiting for a later `when` */
    let waiting: { when: DocumentWhen; run: () => void }[] = [];
    let phase = init.phase ?? "document_start";
    /** a save's handlers run at once, whatever their `when` */
    let hotNow = false;
    let runDue = () => {};
    const page = { url: init.url, fetch: (request: any, bypass: boolean) => ep.call("pagefetch", { request, bypass }) };
    const fullPage = !!init.fullPage;
    if (fullPage) {
        try {
            doc.documentElement.style.background = "#ffffff";
            if (doc.body) {
                doc.body.style.margin = "0";
                doc.body.style.minHeight = "100vh";
            }
        } catch {}
    }

    // `tweak.site` navigation state + React Router-compatible navigator + page-origin bridge
    let navState: unknown = null;
    let navKey = "default";
    const parseLocation = (href: string) => {
        try {
            const u = new URL(href);
            return { href: u.href, origin: u.origin, hostname: u.hostname, pathname: u.pathname, search: u.search, hash: u.hash, state: navState, key: navKey };
        } catch {
            return { href, origin: "", hostname: "", pathname: "/", search: "", hash: "", state: navState, key: navKey };
        }
    };
    const resolveTo = (to: string | { pathname?: string; search?: string; hash?: string }): string => {
        if (typeof to === "string") return new URL(to, page.url).href;
        const base = new URL(page.url);
        if (to.pathname !== undefined) base.pathname = to.pathname;
        if (to.search !== undefined) base.search = to.search;
        if (to.hash !== undefined) base.hash = to.hash;
        return base.href;
    };
    const siteNavigator = {
        createHref(to: string | { pathname?: string; search?: string; hash?: string }): string {
            const target = new URL(resolveTo(to));
            const cur = new URL(page.url);
            return target.origin === cur.origin ? target.pathname + target.search + target.hash : target.href;
        },
        push(to: string | { pathname?: string; search?: string; hash?: string }, state?: unknown): void {
            const href = resolveTo(to);
            navState = state ?? null;
            navKey = Math.random().toString(36).slice(2, 10);
            ep.push("site.navigate", { to: href, replace: false });
        },
        replace(to: string | { pathname?: string; search?: string; hash?: string }, state?: unknown): void {
            const href = resolveTo(to);
            navState = state ?? null;
            navKey = Math.random().toString(36).slice(2, 10);
            ep.push("site.navigate", { to: href, replace: true });
        },
        go(delta: number): void {
            ep.push("site.go", { delta });
        },
    };
    const base64ToBytes = (b64: string): Uint8Array => {
        const bin = atob(b64);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
    };
    const makeOriginStorage = (area: "local" | "session") => ({
        get: async (key: string) => (await ep.call("origin.storage", { area, op: "get", key })).value ?? null,
        set: async (key: string, value: string) => void (await ep.call("origin.storage", { area, op: "set", key, value })),
        remove: async (key: string) => void (await ep.call("origin.storage", { area, op: "remove", key })),
        clear: async () => void (await ep.call("origin.storage", { area, op: "clear" })),
        keys: async () => (await ep.call("origin.storage", { area, op: "keys" })).keys ?? [],
    });
    const siteOrigin = () => ({
        origin: (() => {
            try {
                return new URL(page.url).origin;
            } catch {
                return "";
            }
        })(),
        localStorage: makeOriginStorage("local"),
        sessionStorage: makeOriginStorage("session"),
        cookies: {
            all: async () => (await ep.call("origin.cookie", { op: "all" })).all ?? {},
            get: async (key: string) => (await ep.call("origin.cookie", { op: "get", key })).value ?? null,
            set: async (key: string, value: string, opts?: any) => void (await ep.call("origin.cookie", { op: "set", key, value, opts })),
            remove: async (key: string, opts?: any) => void (await ep.call("origin.cookie", { op: "remove", key, opts })),
        },
        indexedDB: {
            databases: async () => (await ep.call("origin.idb", { op: "databases" })).databases ?? [],
            stores: async (db: string) => (await ep.call("origin.idb", { op: "stores", db })).stores ?? [],
            get: async <T = unknown>(db: string, store: string, key: IDBValidKey) => (await ep.call("origin.idb", { op: "get", db, store, key })).value as T | undefined,
            getAll: async <T = unknown>(db: string, store: string, limit?: number) => ((await ep.call("origin.idb", { op: "getAll", db, store, limit })).value ?? []) as T[],
            put: async (db: string, store: string, value: unknown, key?: IDBValidKey) => void (await ep.call("origin.idb", { op: "put", db, store, value, key })),
            delete: async (db: string, store: string, key: IDBValidKey) => void (await ep.call("origin.idb", { op: "delete", db, store, key })),
            clear: async (db: string, store: string) => void (await ep.call("origin.idb", { op: "clear", db, store })),
        },
        readBlob: async (url: string) => {
            const res = await ep.call("origin.blob", { url });
            return new Blob([base64ToBytes(res.base64) as BlobPart], { type: res.mime });
        },
        fetch: (input: RequestInfo | URL, rinit?: RequestInit) => win.fetch(input, rinit),
    });

    ep.on("when", (a) => {
        if (rank(a.phase) > rank(phase)) phase = a.phase;
        runDue();
        const due = waiting.filter((w) => rank(w.when) <= rank(phase));
        waiting = waiting.filter((w) => rank(w.when) > rank(phase));
        for (const w of due) w.run();
    });
    ep.on("nav", ({ url }) => {
        page.url = url;
        navs.nav(url);
    });

    // ctx.shortcut: the bridge matches keys pressed in the page and says which
    // fired (by then the page's key is consumed: "pass" can't give it back);
    // keys pressed in this frame are matched here
    const keys = new ShortcutRegistry();
    const keyFns = new Map<string, () => unknown>();
    let keyIds = 0;
    /** false: the function returned "pass" */
    const fireKey = (id: string): boolean => {
        const fn = keyFns.get(id);
        return fn ? runShortcut(fn, (e: any) => log("error", errorLine(e, "ctx.shortcut"))) : false;
    };
    ep.on("shortcut.fire", ({ id }) => void fireKey(id));
    const stopKeys = inPage ? () => {} : watchShortcuts(win, (e) => keys.find(e), (hits) => hits.map((h) => fireKey(h.id)).includes(true), { trusted: env.trustedKey });
    const shortcut = (combo: string, fn: () => unknown, opts?: ShortcutOptions) => {
        const priority = shortcutPriority(fn, opts);
        // iframes: the bridge also listens in the page's iframes
        const iframes = shortcutFrames(opts, document);
        // a shortcut param the user cleared
        if (combo === "") return () => {};
        const id = String(++keyIds);
        keys.add(s, id, combo, priority);
        keyFns.set(id, fn);
        ep.push("shortcut.add", { id, keys: combo, priority, iframes });
        return () => {
            if (!keyFns.delete(id)) return;
            keys.remove(s, id);
            if (!ep.closed) ep.push("shortcut.remove", { id });
        };
    };

    const common: ResApiOverrides = {
        storage: {
            get: async (key) => (await ep.call("storage.get", { key })).value,
            set: async (key, value) => void (await ep.call("storage.set", { key, value })),
        },
        setParam: async (key, value) => void (await ep.call("param.set", { key, value })),
        logSink: (level, source, text) => log(level, scriptLogLine(init.name, `overlay ${source}`, text)),
        store: (name, initial, persist, sync) => hub.store(s, name, initial, persist, sync),
        tabStore: (name, initial) => hub.tabStore(s, name, initial, tabScopeOfPage(init.page)),
        // the overlay's own page's copy
        pageStore: (name, initial) => hub.pageStore(s, name, initial, init.page),
        siteStore: (name, initial) => site.store(s, name, initial),
        fetch: (request, bypass) => ep.call("fetch", { request, bypass }),
        toast: (spec) => ep.call("toast", { spec }),
        toastWhere: "this",
        pageFetch: page,
    };
    if (env.patchFetch !== false && !inPage) {
        // the GUI's own fetch is the page's: same origin, cookies and interception
        win.fetch = async (input: RequestInfo | URL, rinit?: RequestInit) => fromWireResponse(await page.fetch(await toWireRequest(input, rinit ?? {}, page.url), false));
    }

    // runs, claims and hot reload (shared/runLifecycle.ts): the frame stays, the code changes
    let reactDom: () => ReactDomClient = () => {
        throw new Error("no React");
    };
    const life = new ScriptLife({ doc, shadow: false, iframes: false, react: () => reactDom(), onError: (e) => log("error", errorLine(e, "teardown")) });
    const runtime = new ScriptModuleRuntime({
        onError: (e, ctx) => log("error", errorLine(e, ctx)),
    });
    let gen: Generation | null = null;
    let handlers: PageDocumentHandler[] = [];
    /** CSS imported by the script's libraries, added once */
    const libCss = new Set<string>();
    let loads = 0;

    /** compile `next` and run its due handlers; a failed compile keeps the running code */
    const load = async (next: OverlayInit, hot: boolean): Promise<void> => {
        const my = ++loads;
        const pkgs: PackageModules = { aliases: {}, modules: {} };
        for (const l of next.libs) {
            if (l.pkg) pkgs.modules[l.name] = l.pkg;
            else if (l.alias !== undefined) pkgs.aliases[l.name] = l.alias;
        }
        if (next.react)
            await ensureBuiltins([next.code, ...next.libs.map((l) => l.src ?? "")], pkgs).catch((e: any) => log("error", scriptLogLine(init.name, "overlay", `the built-in React failed to load: ${e?.message || e}`)));
        // a newer update came while React loaded
        if (my !== loads) return;
        if (hot) {
            hub.prime({ [s]: next.stores, ...next.libStores });
            exposer.reset();
        }
        const g = life.begin();
        runtime.begin();
        const codeOf = (importer: string) => (importer === init.name ? next.code : (next.libs.find((l) => l.name === importer)?.src ?? ""));
        const requireFrom = makeLibRequire(
            next.libs,
            (lib, require, moduleObj) => {
                if (runInTweak(lib.src!, lib.name, require, moduleObj, common.logSink, () => !lib.syntaxError && runtime.prepareModule(lib.name, moduleObj))) return;
                const libId = lib.id ?? s;
                const c = compileScript(lib.src!, {
                    ...common,
                    name: lib.name,
                    paramValues: lib.params,
                    store: (name, initial, persist, sync) => hub.store(libId, name, initial, persist, sync),
                    tabStore: (name, initial) => hub.tabStore(libId, name, initial, tabScopeOfPage(init.page)),
                    pageStore: (name, initial) => hub.pageStore(libId, name, initial, init.page),
                    siteStore: undefined,
                    setParam: async (key, value) => void (await ep.call("param.set", { key, value, lib: lib.name })),
                    importModule: require,
                    prepareModule: (m) => {
                        if (!lib.syntaxError) runtime.prepareModule(lib.name, m);
                    },
                    remote: () => inertRemote(LIB_REMOTE),
                });
                if (c.error) throw new Error(`${lib.name}: ${c.error}`);
                moduleObj.exports = c.exports;
            },
            {
                builtin: scriptBuiltin(codeOf, hotRegistry(env.hotKey ?? init.name).begin()),
                cache: runtime.cache,
                style: (css) => {
                    if (libCss.has(css)) return;
                    libCss.add(css);
                    const el = doc.createElement("style");
                    el.textContent = css;
                    (env.paneRoot ?? doc.head ?? doc.documentElement).appendChild(el);
                },
            }
        );
        const sig = () => g.signal;
        const compiled = compileScript(next.code, {
            ...common,
            name: init.name,
            paramValues: next.params,
            importModule: requireFrom(init.name),
            wrapHost: (h) => runtime.bindHost(h as TweakHost),
            prepareModule: (m) => runtime.prepareModule(init.name, m),
            remote: (r) => {
                if (r.kind === "onDocument") return client.remote(r.key!, sig);
                exposer.register(r.key!);
                return local.remote(r.key!, sig);
            },
        });
        if (compiled.error) {
            runtime.rollback();
            log("error", `[${init.name}] overlay compile: ${compiled.error}`);
            if (fullPage) ep.push("site.error", { message: compiled.error });
            // the previous code keeps running
            exposer.revert();
            exposer.done();
            life.discard(g);
            return;
        }
        runtime.commit();
        reactDom = () => reactOf(requireFrom(init.name));
        if (paneMode) {
            exposer.done();
            gen = g;
            life.commit(g);
            drawPane(compiled.handlers.toastPane);
            return;
        }
        const all: PageDocumentHandler[] = compiled.handlers.onOverlay
            .filter(({ route }) => (fullPage ? isSiteRoute(route) : !isSiteRoute(route) && !isDebuggerSafeOverlay(route)))
            .map(({ fn, route }) => ({ h: route.key!, route, when: route.when || "document_end", fn }));
        handlers = all.filter(({ route }) => {
            if (followsNav(route)) return false;
            const on = routeMatches(route, page.url);
            if (!on) exposer.fail(route.key!);
            return on;
        });
        exposer.done();
        gen = g;
        ran.clear();
        hotNow = hot;
        runDue();
        navs.set({
            dom: all,
            url: page.url,
            now: hot,
            fire: (d, url) => fire(g, d, url),
            stop: (d) => life.stopRun(d.h, "the page navigated away"),
            exposer,
            schedule: (when, run, now) => (now || rank(when) <= rank(phase) ? run() : waiting.push({ when, run })),
        });
        life.commit(g);
    };

    const report = (e: unknown) => {
        const line = errorLine(e, fullPage ? "site" : "onOverlay");
        log("error", line);
        if (fullPage) ep.push("site.error", { message: e instanceof Error ? e.message : String(e) });
    };
    /** runs that called ctx.modal(true); the frame is modal while there's one */
    const modalRuns = new Set<AbortSignal>();
    const setModal = (signal: AbortSignal, open: boolean) => {
        const was = modalRuns.size > 0;
        if (!open || signal.aborted) modalRuns.delete(signal);
        else if (!modalRuns.has(signal)) {
            modalRuns.add(signal);
            signal.addEventListener("abort", () => setModal(signal, false), { once: true });
        }
        if (was !== modalRuns.size > 0 && !ep.closed) ep.push("modal", { open: modalRuns.size > 0 });
    };
    const ctx = (url: string, siteRoute: boolean) => (signal: AbortSignal) => {
        const base: Record<string, any> = {
            ...pageCtxBase(url),
            onNavigate: navs.onNavigate(signal, (e) => log("error", errorLine(e, "ctx.onNavigate"))),
            shortcut(combo: string, fn: () => unknown, opts?: ShortcutOptions) {
                const off = shortcut(combo, fn, opts);
                signal.addEventListener("abort", off, { once: true });
                return off;
            },
        };
        base.modal = (open: boolean) => setModal(signal, open === true);
        if (siteRoute || fullPage) {
            Object.defineProperty(base, "location", { enumerable: true, get: () => parseLocation(page.url) });
            base.navigator = siteNavigator;
            base.navigate = (to: string, opts?: { replace?: boolean }) => (opts?.replace ? siteNavigator.replace(to) : siteNavigator.push(to));
            base.setTitle = (title: string) => ep.push("site.title", { title: String(title ?? "") });
            base.setFavicon = (href: string) => ep.push("site.favicon", { href: String(href ?? "") });
            base.showOriginal = () => ep.push("site.showOriginal", {});
            base.origin = siteOrigin();
        }
        return base;
    };
    runDue = () => {
        const g = gen;
        if (!g) return;
        for (const d of handlers) {
            if (ran.has(d.route.index) || (!hotNow && rank(d.route.when) > rank(phase))) continue;
            ran.add(d.route.index);
            fire(g, d, page.url);
        }
    };
    const fire = (g: Generation, d: PageDocumentHandler, url: string) => {
        try {
            fireRun(life, g, d, ctx(url, isSiteRoute(d.route)), exposer, report);
        } catch (e) {
            report(e);
        }
    };
    ep.on("overlay.update", (next) => void load(next, true));

    // ---- toast panes ----
    const PANE_MAX = 480;
    let paneToast: PaneToast | undefined = init.pane?.toast;
    let paneRect: PaneRect | undefined = init.pane?.rect;
    let paneRoot: { render(node: unknown): void; unmount(): void } | null = null;
    let paneEl: HTMLElement | null = null;
    let paneBody: HTMLElement | null = null;
    let paneRO: ResizeObserver | null = null;
    let paneFailed = false;
    const outsideClickHandlers = new Set<() => void>();
    const failPane = (why: string) => {
        if (paneFailed || ep.closed) return;
        paneFailed = true;
        ep.push("pane.failed", { why });
    };
    const ui = {
        action: (id: string, value?: unknown) => {
            if (typeof id === "string" && !ep.closed) ep.push("pane.action", { actionId: id, ...(value !== undefined ? { value } : {}) });
        },
        close: () => !ep.closed && ep.push("pane.close", {}),
        keepOpen: () => !ep.closed && ep.push("pane.keepOpen", {}),
        update: (data: unknown) => {
            if (!paneToast) return;
            paneToast = { ...paneToast, data };
            renderPane();
        },
        onOutsideClick: (fn: () => void) => {
            if (typeof fn !== "function") return () => {};
            outsideClickHandlers.add(fn);
            return () => {
                outsideClickHandlers.delete(fn);
            };
        },
    };
    let lastPaneHeight = -1;
    const applyPaneRect = () => {
        if (!paneEl || inPage || !paneRect || !paneRect.visible) return;
        if (paneEl.style.position !== "fixed") paneEl.style.position = "fixed";
        const left = `${paneRect.x}px`;
        const top = `${paneRect.y}px`;
        const width = `${paneRect.width}px`;
        if (paneEl.style.left !== left) paneEl.style.left = left;
        if (paneEl.style.top !== top) paneEl.style.top = top;
        if (paneEl.style.width !== width) paneEl.style.width = width;
        if (paneEl.style.boxSizing !== "border-box") paneEl.style.boxSizing = "border-box";
    };
    const syncPaneSize = () => {
        if (!paneEl || !paneBody || ep.closed) return;
        if (paneRect && !paneRect.visible) return;
        const h = Math.ceil(paneBody.getBoundingClientRect().height);
        const scroll = h > PANE_MAX;
        const mh = scroll ? `${PANE_MAX}px` : "";
        const oy = scroll ? "auto" : "";
        if (paneEl.style.maxHeight !== mh) paneEl.style.maxHeight = mh;
        if (paneEl.style.overflowY !== oy) paneEl.style.overflowY = oy;
        if (!inPage && h !== lastPaneHeight) {
            lastPaneHeight = h;
            ep.push("pane.size", { height: h });
        }
    };
    let paneEntry: ToastPaneEntry | undefined;
    // one component for every draw (the pane's hooks keep their state across updates and saves)
    const PaneHost = ({ t, render }: { t: PaneToast; render: (t: PaneToast, u: typeof ui) => unknown }) => {
        try {
            return render(t, ui);
        } catch (e) {
            log("error", errorLine(e, `toastPane "${init.pane!.name}"`));
            queueMicrotask(() => failPane("it threw"));
            return null;
        }
    };
    const renderPane = () => {
        if (!paneEntry || !paneToast || paneFailed) return;
        let client: ReactDomClient;
        try {
            client = reactDom();
        } catch {
            return failPane(`the pane "${init.pane!.name}" needs React: write it with JSX`);
        }
        const h = client.createElement!;
        if (!paneEl) {
            paneEl = doc.createElement("div");
            paneEl.className = "tt-pane";
            paneBody = doc.createElement("div");
            paneBody.className = "tt-pane-body";
            paneBody.style.display = "flow-root";
            paneEl.appendChild(paneBody);
            if (env.paneRoot) {
                paneEl.style.cssText = "position:relative;width:100%;box-sizing:border-box";
                env.paneRoot.appendChild(paneEl);
            } else {
                doc.documentElement.style.overflow = "hidden";
                doc.body.style.cssText = "margin:0;padding:0;overflow:visible";
                paneEl.style.cssText = "position:relative;width:100%;box-sizing:border-box";
                doc.body.appendChild(paneEl);
                applyPaneRect();
            }
            // observe the flow-root body so out-of-flow popups don't inflate the toast height
            // and scroll only engages once in-flow content exceeds PANE_MAX
            if (typeof (win as any).ResizeObserver === "function") {
                const ro: ResizeObserver = new (win as any).ResizeObserver(syncPaneSize);
                paneRO = ro;
                ro.observe(paneBody);
            } else {
                setTimeout(syncPaneSize, 50);
            }
        }
        paneRoot ??= client.createRoot(paneBody!);
        paneRoot.render(h(PaneHost, { t: paneToast, render: paneEntry.render }));
    };
    const drawPane = (entries: ToastPaneEntry[]) => {
        paneEntry = entries.find((p) => p.name === init.pane!.name);
        if (!paneEntry) return failPane(`the script has no tweak.toastPane named "${init.pane!.name}"`);
        if (init.pane!.sample && paneToast) paneToast = { ...paneToast, data: paneEntry.sample };
        renderPane();
    };
    ep.on("pane.update", ({ toast }) => {
        paneToast = toast;
        renderPane();
    });
    const onError = (ev: ErrorEvent) => log("error", ev.error ? errorLine(ev.error, "overlay") : scriptLogLine(init.name, "overlay", ev.message));
    const onRejection = (ev: PromiseRejectionEvent) => log("error", ev.reason instanceof Error ? errorLine(ev.reason, "overlay (unhandled rejection)") : scriptLogLine(init.name, "overlay (unhandled rejection)", formatLogArgs([ev.reason])));
    const onPointer = () => ep.push("focus", {});
    if (!inPage) {
        win.addEventListener("error", onError);
        win.addEventListener("unhandledrejection", onRejection);
        win.addEventListener("pointerdown", onPointer, true);
    }

    let lastRects = "";
    let ignoreMutationMeasure = false;
    const measure = () => {
        if (fullPage || inPage) return;
        const rects = normalizeRects(collectRects(doc, win) ?? [[0, 0, win.innerWidth, win.innerHeight]], win.innerWidth, win.innerHeight);
        const key = JSON.stringify(rects);
        if (key === lastRects) return;
        lastRects = key;
        ep.push("rects", { rects });
    };
    const watchMeasure = () => {
        if (!ignoreMutationMeasure) measure();
    };
    const fireOutsideClick = () => {
        if (ep.closed) return;
        // native popover="auto" light-dismiss does not cross iframe or closed-shadow boundaries
        const root: ParentNode = env.paneRoot ?? doc;
        try {
            for (const el of root.querySelectorAll<HTMLElement>("[popover]:popover-open")) {
                const attr = el.getAttribute("popover");
                if ((el as any).popover === "auto" || attr === "" || attr?.toLowerCase() === "auto") {
                    try {
                        (el as any).hidePopover?.();
                    } catch {}
                }
            }
        } catch {}
        for (const fn of [...outsideClickHandlers]) {
            try {
                fn();
            } catch (e) {
                log("error", errorLine(e, `toastPane "${init.pane?.name ?? ""}" onOutsideClick`));
            }
        }
        if (!inPage) measure();
    };
    if (paneMode) {
        ep.on("pane.rect", ({ rect }) => {
            paneRect = rect;
            applyPaneRect();
            syncPaneSize();
            lastRects = "";
            measure();
            // suppress the redundant MutationObserver re-walk caused by applyPaneRect/syncPaneSize
            ignoreMutationMeasure = true;
            queueMicrotask(() => {
                ignoreMutationMeasure = false;
            });
        });
        ep.on("pane.outsideClick", fireOutsideClick);
    }
    const seenPanePointers = new WeakSet<Event>();
    const pendingOutside = new Map<Event, ReturnType<typeof setTimeout>>();
    const finishOutsideCheck = (e: Event) => {
        if (seenPanePointers.has(e)) return;
        seenPanePointers.add(e);
        fireOutsideClick();
    };
    const clearPendingOutside = (e: Event) => {
        const timer = pendingOutside.get(e);
        if (timer !== undefined) {
            clearTimeout(timer);
            pendingOutside.delete(e);
        }
    };
    const onWinPointerDown = (e: Event) => {
        // Real browsers flush microtasks between individual listeners during native event dispatch,
        // so checking in a microtask runs before env.paneRoot's capture listener. Wait for the
        // window bubble phase (same dispatch) with a macrotask fallback if the page stops propagation.
        const timer = setTimeout(() => {
            pendingOutside.delete(e);
            finishOutsideCheck(e);
        }, 0);
        pendingOutside.set(e, timer);
    };
    const onPaneRootPointerDown = (e: Event) => {
        seenPanePointers.add(e);
        clearPendingOutside(e);
    };
    const onWinPointerDownBubble = (e: Event) => {
        clearPendingOutside(e);
        finishOutsideCheck(e);
    };
    const onWinBlur = () => {
        if (doc.activeElement?.tagName === "IFRAME") fireOutsideClick();
    };
    if (paneMode && inPage) {
        win.addEventListener("pointerdown", onWinPointerDown, true);
        win.addEventListener("pointerdown", onWinPointerDownBubble, false);
        env.paneRoot!.addEventListener("pointerdown", onPaneRootPointerDown, true);
        win.addEventListener("blur", onWinBlur);
    }
    const stopPaneListeners = () => {
        paneRO?.disconnect();
        paneRO = null;
        for (const timer of pendingOutside.values()) clearTimeout(timer);
        pendingOutside.clear();
        if (paneMode && inPage) {
            win.removeEventListener("pointerdown", onWinPointerDown, true);
            win.removeEventListener("pointerdown", onWinPointerDownBubble, false);
            env.paneRoot!.removeEventListener("pointerdown", onPaneRootPointerDown, true);
            win.removeEventListener("blur", onWinBlur);
        }
    };
    const stopRects = env.watchRects === false || inPage || fullPage ? () => {} : watchRects(doc, win, watchMeasure);

    await load(init, false);
    if (!inPage) measure();
    const stop = () => {
        life.stop();
        runtime.dispose();
        stopRects();
        stopKeys();
        stopPaneListeners();
        win.removeEventListener("error", onError);
        win.removeEventListener("unhandledrejection", onRejection);
        win.removeEventListener("pointerdown", onPointer, true);
        ep.close("stopped");
    };
    ep.onClose(() => {
        life.stop("the overlay closed");
        runtime.dispose();
    });
    ep.onClose(() => paneRoot?.unmount());
    ep.onClose(stopPaneListeners);
    ep.onClose(stopRects);
    ep.onClose(stopKeys);
    return { client, exposer, ran, measure, stop };
}

// ---- boot (overlay.html and site pages, src/overlay/overlayBoot.ts) ----

/**
 * The bridge posts `{ ttOverlay: true }` with the port; this frame proves
 * itself by saying hello with the nonce from its URL hash, which the page
 * can't read (a frame the page navigated elsewhere can't).
 */
export function boot(): void {
    const nonce = (typeof (window as any).__ttOverlayNonce === "string" && (window as any).__ttOverlayNonce) || location.hash.slice(1);
    if (!nonce) return;
    const onMessage = async (ev: MessageEvent) => {
        if (ev.source !== window.parent || ev.data?.ttOverlay !== true || !ev.ports?.[0]) return;
        window.removeEventListener("message", onMessage);
        const ep = messagePortEndpoint(ev.ports[0]);
        try {
            await startOverlay(ep, await ep.call("hello", { nonce }));
        } catch (e: any) {
            ep.push("log", { level: "error", msg: `overlay failed to start: ${e?.message || e}` });
        }
    };
    window.addEventListener("message", onMessage);
}

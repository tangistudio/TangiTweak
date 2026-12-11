/**
 * Page strategy — MAIN-world page hook. STATIC file: contains no eval and no user
 * code, so page CSP (however strict) cannot break it. onSite code arrives
 * as user scripts (shared/siteCode.ts); this build has no eval at all.
 *
 * It patches fetch/XHR and, per request, relays bodies through the
 * isolated-world bridge to the background, where user transforms run.
 * The background replies with the new body; the hook rebuilds the Response.
 */
import { formatScriptError } from "../shared/scriptError";
import { makeScriptConsole, formatLogArgs, scriptLogLine, type ScriptLogLevel } from "../shared/scriptLog";
import { withTweak, type RawScriptFn, type ScriptFn } from "../shared/scriptFn";
import { siteUnits, unitsGate, type PackageFn } from "../shared/siteCode";
import { makeLibRequire, type ShippedLib } from "../shared/scriptImports";
import { ScriptModuleRuntime } from "../shared/moduleRuntime";
import { followsNav, indexRoutes, takesBinary, type DocumentWhen, type RouteMeta, type ScriptLayers } from "../shared/route";
import { checkUrl, NavRoutes, watchUrl } from "../shared/navRoutes";
import { makePageShim, domHandlersFor, scheduleDocument, fireRun, type PageDocumentHandler, type PageShim } from "../shared/pageShim";
import { ScriptLife, type Generation } from "../shared/runLifecycle";
import { noteShadowRoot } from "../shared/domElements";
import { CANCEL_FN, Exposer, isRpcCall, NOT_RUNNING, type RpcCall, type RpcResult } from "../shared/rpc";
import { bodyKind, setTextTypes } from "../shared/bodyKind";
import { readFetchBody } from "../shared/requestBody";
import { SiteStoreHost, SITE_UP_KINDS } from "../shared/siteStoreHost";
import { siteBuiltin } from "../shared/siteBuiltin";
import { watchCall, type CallWatch } from "../shared/callWatch";

(() => {
    const w = window as any;
    // only the page's own world: as an isolated content script (a browser
    // that ignores the manifest's `world: "MAIN"`) the bridge injects us instead
    if (w.chrome?.runtime?.id || w.browser?.runtime?.id) return;
    if (w.__resOverrideHooked) return;
    w.__resOverrideHooked = true;
    // ctx.elements/mount/iframes { shadow }: closed shadow roots, kept as the page makes them (the page still sees null)
    try {
        const attach = Element.prototype.attachShadow;
        Object.defineProperty(Element.prototype, "attachShadow", {
            ...Object.getOwnPropertyDescriptor(Element.prototype, "attachShadow"),
            value: {
                attachShadow(this: Element, init: ShadowRootInit) {
                    const root = attach.call(this, init);
                    if (init?.mode === "closed") noteShadowRoot(this, root);
                    return root;
                },
            }.attachShadow,
        });
    } catch {}
    const BRIDGE_SOURCE = "res-override-bridge";
    // window messages target "/" (this window's own origin), not location.origin: that's "null" in about:blank, srcdoc, data: and sandboxed frames, where posting to it throws
    const HOOK_SOURCE = "res-override-hook";

    let active = false; // any body scripts exist (bundle metadata says so)
    /** routes of hook-owned handlers — other requests stay native */
    let routes: RouteMeta[] = [];
    const wants = (url: string, method: string): boolean => {
        try {
            return indexRoutes(routes, (r) => r).some(url, method);
        } catch {
            return false;
        }
    };
    /** does an onResponseBody route with `binary: true` match? (binary bodies go only to those) */
    const wantsBinary = (url: string, method: string): boolean => {
        try {
            return indexRoutes(routes, (r) => r).some(url, method, undefined, (r) => r.kind === "onResponseBody" && takesBinary(r));
        } catch {
            return false;
        }
    };
    let patched = false;
    /**
     * Until the first status, the hook doesn't know the page's scripts:
     * fetch/XHR are patched from the start and wait for it (at most
     * STATUS_WAIT_MS) — else a page's first requests, the ones an inline
     * script makes while the HTML parses, would go out unmodified.
     */
    let known = false;
    const STATUS_WAIT_MS = 3000;
    let release: () => void = () => {};
    const statusKnown = new Promise<void>((r) => (release = r));
    function markKnown(): void {
        if (known) return;
        known = true;
        release();
    }
    /** the bridge reported the extension context dead (extension reload) */
    let dead = false;
    /** id of the live bridge that sent our current status (a reloaded extension injects a new one and revives us) */
    let activeBridgeId: string | null = null;
    let domHandlers: { scriptId: string; name: string; src: string; params?: Record<string, any>; v?: string; fk?: string; depFks?: string[]; codeHash?: string; layers?: ScriptLayers; syntaxError?: string }[] = [];
    let libSources: ShippedLib[] = [];
    /** why onSite code doesn't run (user scripts are off), if it doesn't */
    let siteOff: string | null = null;
    /** browser lacks userScripts.execute (Chrome < 135): missing units can't be pushed into an open page */
    let siteNoExecute = false;
    /**
     * the onSite code that arrived as user scripts (shared/siteCode.ts).
     * A status naming units that aren't here (a hot update, a page back from
     * the back/forward cache) asks the extension for them, again every
     * UNITS_RETRY_MS while they're missing, and compiles once they are here,
     * or after UNITS_WAIT_MS with what is.
     */
    const UNITS_WAIT_MS = 5000;
    const UNITS_RETRY_MS = 1500;
    const reportedHave = new Set<string>();
    function reportHaveUnits(): void {
        const fresh: string[] = [];
        for (const d of domHandlers) if (d.fk && units.get(d.fk) && !reportedHave.has(d.fk)) fresh.push(d.fk);
        for (const l of libSources) if (l.fk && units.get(l.fk) && !reportedHave.has(l.fk)) fresh.push(l.fk);
        if (!fresh.length) return;
        for (const k of fresh) reportedHave.add(k);
        try {
            window.postMessage({ source: HOOK_SOURCE, kind: "unitsHave", keys: fresh }, "/");
        } catch {}
    }
    const units = siteUnits(() => {
        reportHaveUnits();
        gate.unit();
    });
    /** the bundle's units that aren't here: their keys, or the names of what they hold */
    function missingUnits(names = false): string[] {
        if (siteOff !== null) return [];
        const out: string[] = [];
        for (const d of domHandlers) if (d.fk && !units.get(d.fk)) out.push(names ? d.name : d.fk);
        for (const l of libSources) if (l.fk && !units.get(l.fk)) out.push(names ? l.name : l.fk);
        return out;
    }
    /** whether this script's own unit or any of its dependencies' units haven't arrived yet */
    function scriptHasMissingUnits(d: (typeof domHandlers)[number]): boolean {
        if (d.fk && !units.get(d.fk)) return true;
        if (d.depFks) return d.depFks.some((fk) => !units.get(fk));
        return libSources.some((l) => l.fk && !units.get(l.fk));
    }
    /** last `siteReload` script-id signature posted to the bridge (dedupes reload notices) */
    let reportedReload = "";
    function reportSiteReload(scriptIds: string[]): void {
        const sorted = [...new Set(scriptIds)].sort();
        const sig = sorted.join("\0");
        if (sig === reportedReload) return;
        reportedReload = sig;
        try {
            window.postMessage({ source: HOOK_SOURCE, kind: "siteReload", scriptIds: sorted }, "/");
        } catch {}
    }
    /** compiles the onSite code once its units are here */
    const gate = unitsGate({
        missing: () => missingUnits(),
        ask: (keys) => {
            if (siteNoExecute) return;
            try {
                window.postMessage({ source: HOOK_SOURCE, kind: "units?", keys }, "/");
            } catch {}
        },
        compile: compileNow,
        timedOut: () => logUp(`onSite code not on this page after ${UNITS_WAIT_MS} ms: ${missingUnits(true).join(", ")}`, "warn"),
        waitMs: UNITS_WAIT_MS,
        retryMs: UNITS_RETRY_MS,
    });
    /** a script's or imported module's function (`fk`: its unit) */
    function scriptFn(name: string, src: string, fk?: string): ScriptFn {
        const fn = fk ? units.get(fk) : undefined;
        if (!fn) throw new Error(`${name}'s onSite code isn't on this page: reload the page to run it`);
        return withTweak(fn as RawScriptFn, name);
    }
    /** a package module's function (its unit) */
    function packageFn(lib: ShippedLib): PackageFn {
        const fn = lib.fk ? units.get(lib.fk) : undefined;
        if (!fn) throw new Error(`${lib.name} isn't on this page: reload the page to run it`);
        return fn as PackageFn;
    }
    let domFired = false;
    /** the handlers compiled at least once (calls before that wait) */
    let compiled = false;
    /** per script: answers calls into its onSite handles (from its onPage / onOverlay code, via the bridge) */
    const exposers = new Map<string, Exposer>();
    /** per script: its onSite runs here (shared/runLifecycle.ts; no ctx.mount: React isn't in the page) */
    const lives = new Map<string, ScriptLife>();
    /** per script: the last compiled codeHash, so unrelated saves don't tear down and re-run untouched scripts */
    const ranHash = new Map<string, string>();
    /** per script: transactional module cache + delegating TweakHost across onSite hot reloads */
    const runtimes = new Map<string, ScriptModuleRuntime>();
    /** per script: its onSite handlers with `navigation`, and ctx.onNavigate */
    const navs = new Map<string, NavRoutes<PageDocumentHandler>>();
    const navsOf = (id: string): NavRoutes<PageDocumentHandler> => {
        let n = navs.get(id);
        if (!n) navs.set(id, (n = new NavRoutes(() => watchUrl((url) => n!.nav(url)))));
        return n;
    };
    /** calls into onSite handles that arrived before the handlers compiled */
    const earlyCalls: [string, RpcCall, (r: RpcResult) => void, string | undefined][] = [];
    /**
     * Calls from onPage code whose onSite code isn't here yet. A save reaches
     * that code (a user-script world) and this hook separately, so it can
     * call before the status that brings the onSite code. It tags calls to
     * handles whose route matches the page with `v`, its version of the
     * script (`domHandlers[].v`): a call for a version this hook hasn't
     * compiled waits for the status that brings it (at most CALL_WAIT_MS:
     * e.g. the page navigated in place and won't get it). Every other call
     * answers from what's here, at once.
     */
    const CALL_WAIT_MS = 5000;
    const waitingCalls = new Set<{ s: string; v: string; call: RpcCall; reply: (r: RpcResult) => void; timer: ReturnType<typeof setTimeout> }>();
    /** `s\0v` of every version compiled here */
    const versions = new Set<string>();
    const notRunning = (call: RpcCall): RpcResult => ({ cid: call.cid, ok: false, error: { name: "WtCallError", message: NOT_RUNNING } });
    function answerCall(s: string, call: RpcCall, reply: (r: RpcResult) => void, v?: string): void {
        if (call.fn === CANCEL_FN)
            for (const w of waitingCalls)
                if (w.s === s && w.call.cid === call.cid) {
                    clearTimeout(w.timer);
                    waitingCalls.delete(w);
                    return reply({ cid: call.cid, ok: false, error: { name: "AbortError", message: "the caller gave up" } });
                }
        if (siteOff !== null && !dead && call.fn !== CANCEL_FN) return reply({ cid: call.cid, ok: false, error: { name: "WtCallError", message: siteOff } });
        if (v && !dead && !versions.has(s + "\0" + v) && call.fn !== CANCEL_FN) {
            if (waitingCalls.size >= 1000) return reply(notRunning(call));
            const w = {
                s,
                v,
                call,
                reply,
                timer: setTimeout(() => {
                    waitingCalls.delete(w);
                    reply(notRunning(call));
                }, CALL_WAIT_MS),
            };
            waitingCalls.add(w);
            return;
        }
        const ex = exposers.get(s);
        if (ex) ex.answer(call, reply);
        else reply(notRunning(call));
    }
    function flushEarlyCalls(): void {
        for (const [s, call, reply, v] of earlyCalls.splice(0)) answerCall(s, call, reply, v);
        for (const w of [...waitingCalls]) {
            if (!dead && !versions.has(w.s + "\0" + w.v)) continue;
            clearTimeout(w.timer);
            waitingCalls.delete(w);
            answerCall(w.s, w.call, w.reply);
        }
    }
    let reqSeq = 0;
    const pending = new Map<number, (v: any) => void>();

    /** hook diagnostics → extension debug log (never the page console) */
    function logUp(msg: string, level: ScriptLogLevel = "info"): void {
        try {
            window.postMessage({ source: HOOK_SOURCE, kind: "log", msg, level, src: "page" }, "/");
        } catch {}
    }

    /** a user script's own output (tweak.log / console.* / errors) → extension LOG, attributed to the script */
    function scriptLogUp(scriptId: string | null, level: ScriptLogLevel, msg: string): void {
        try {
            window.postMessage({ source: HOOK_SOURCE, kind: "scriptLog", scriptId, level, msg }, "/");
        } catch {}
    }

    /** Round-trip through the bridge (→ background). */
    function viaBridge(msg: any): Promise<any> {
        return new Promise((resolve) => {
            if (dead) return resolve(null); // extension reloaded — pass through, no watchdog stall
            const reqId = ++reqSeq;
            // watchdog: never hang the page's fetch on a lost message — but
            // no time limit while the bridge says the call is still running
            const watch = watchCall({
                checkMs: 15000,
                graceMs: 5000,
                ask: () => window.postMessage({ source: HOOK_SOURCE, kind: "alive?", reqId }, "/"),
                onLost: () => settle(reqId, null),
            });
            watches.set(reqId, watch);
            pending.set(reqId, resolve);
            try {
                window.postMessage({ source: HOOK_SOURCE, kind: "call", reqId, ...msg }, "/");
            } catch {
                settle(reqId, null);
            }
        });
    }
    const watches = new Map<number, CallWatch>();
    function settle(reqId: number, result: any): void {
        watches.get(reqId)?.stop();
        watches.delete(reqId);
        const resolve = pending.get(reqId);
        pending.delete(reqId);
        resolve?.(result);
    }

    window.addEventListener("message", (event: MessageEvent) => {
        const data = event.data;
        if (!data || data.source !== BRIDGE_SOURCE) return;
        if (data.kind === "extensionDead") {
            // ignore stale extensionDead from a replaced bridge after revival
            if (typeof data.bridgeId === "string" && activeBridgeId && data.bridgeId !== activeBridgeId) return;
            // the extension was reloaded — restore the page's own fetch/XHR
            // and stop intercepting (the stale content script can't relay)
            goDormant();
            return;
        }
        if (data.kind === "rpc.call" && typeof data.s === "string" && isRpcCall(data.call)) {
            // trusted code calls this script's onSite handle; the page can post
            // this too, but only reaches what the page could call itself
            const reply = (result: RpcResult) => {
                try {
                    window.postMessage({ source: HOOK_SOURCE, kind: "rpc.result", s: data.s, result }, "/");
                } catch {}
            };
            // before the first status (isolated code at document_start): wait for the handlers
            const v = typeof data.v === "string" ? data.v : undefined;
            if (!compiled && !dead) {
                if (earlyCalls.length < 1000) earlyCalls.push([data.s, data.call, reply, v]);
                return;
            }
            answerCall(data.s, data.call, reply, v);
            return;
        }
        if (SITE_UP_KINDS.has(data.kind)) {
            siteStores.receive(data);
            return;
        }
        if (data.kind === "watchNav") {
            watchNav();
            return;
        }
        if (data.kind === "callResult" && pending.has(data.reqId)) {
            settle(data.reqId, data.result);
            return;
        }
        if (data.kind === "alive") {
            watches.get(data.reqId)?.alive();
            return;
        }
        if (data.kind === "units!" && data.reason === "reload") {
            gate.giveUp();
            return;
        }
        if (data.kind === "visible") {
            gate.retry();
            return;
        }
        if (data.kind === "perf.req" && typeof data.reqId === "string") {
            if (!dead && lives.size) {
                const entries = [];
                for (const [scriptId, life] of lives) {
                    if (life.isStopped()) continue;
                    entries.push({ scriptId, world: "main" as const, ...life.metricsSnapshot() });
                }
                if (entries.length) window.postMessage({ source: HOOK_SOURCE, kind: "perf.res", reqId: data.reqId, entries }, "/");
            }
            return;
        }
        if (data.kind === "status") {
            const wasActive = active;
            const first = !known;
            const revived = dead || (typeof data.bridgeId === "string" && !!activeBridgeId && data.bridgeId !== activeBridgeId);
            if (typeof data.bridgeId === "string") activeBridgeId = data.bridgeId;
            if (revived) {
                dead = false;
                reportedReload = "";
                reportedHave.clear();
                ranHash.clear();
                for (const r of runtimes.values()) r.dispose();
                runtimes.clear();
            }
            markKnown();
            active = !!data.active;
            routes = data.routes || [];
            setTextTypes(data.textTypes);
            domHandlers = data.domHandlers || [];
            libSources = data.libs || [];
            siteOff = typeof data.siteOff === "string" ? data.siteOff : null;
            siteNoExecute = !!data.siteNoExecute;
            const hot = !!data.hot || (revived && domFired);
            logUp(`status: ${active ? "active" : "inactive"}, dom=${domHandlers.length}${hot ? " (hot)" : ""}${revived ? " (revived)" : ""}`, "debug");
            if (active) install();
            else if (wasActive) deactivate();
            // nothing here for the hook: the page keeps its own fetch/XHR
            else if (first) unpatch();
            reportHaveUnits();
            gate.status(hot);
            if (siteNoExecute) gate.giveUp();
        }
    });

    function compileNow(hot: boolean): void {
        compileAndScheduleDocument(hot);
        flushEarlyCalls();
    }

    /** No scripts currently match this page: restore native fetch/XHR without marking the bridge dead. */
    function deactivate(): void {
        active = false;
        routes = [];
        unpatch();
    }

    /** Stop intercepting: restore the page's own fetch/XHR, drop state (can revive when a fresh bridge attaches). */
    function goDormant(): void {
        dead = true;
        // in-flight relays resolve immediately — no watchdog stalls
        for (const reqId of [...pending.keys()]) settle(reqId, null);
        flushEarlyCalls();
        markKnown();
        if (!active && !patched) return;
        active = false;
        routes = [];
        domHandlers = [];
        libSources = [];
        unpatch();
        logUp("extension reloaded — hook dormant until a new bridge attaches or the next page load");
    }

    /**
     * onSite handlers compile in THIS world (MAIN) so the handler sees the
     * page's window (window.PARAMS etc.). The FULL script source is
     * compiled with a shim, so top-level helpers/closures survive. If the
     * page CSP forbids eval, report it — the bridge then runs the whole
     * script's onSite handlers in the isolated world (shared DOM, no page window).
     */
    function compileAndScheduleDocument(hot: boolean): void {
        compiled = true;
        // a repeated status after the handlers fired recompiles but fires nothing: the exposers stay
        const refire = hot || !domFired;
        const activeIds = siteOff !== null ? new Set<string>() : new Set(domHandlers.map((d) => d.scriptId));
        if (refire) {
            for (const id of new Set([...exposers.keys(), ...lives.keys(), ...navs.keys(), ...ranHash.keys(), ...runtimes.keys()])) {
                if (activeIds.has(id)) continue;
                exposers.get(id)?.close();
                exposers.delete(id);
                lives.get(id)?.stop();
                lives.delete(id);
                navs.get(id)?.set({ dom: [], url: location.href, fire: () => {}, stop: () => {}, schedule: scheduleDocument });
                navs.delete(id);
                ranHash.delete(id);
                runtimes.get(id)?.dispose();
                runtimes.delete(id);
            }
        }
        // user scripts off: none of it is here (calls say why, answerCall)
        if (domHandlers.length === 0 || siteOff !== null) {
            reportSiteReload([]);
            return;
        }
        reportHaveUnits();
        const compiledDocument: { scriptId: string; name: string; when: DocumentWhen; d: PageDocumentHandler; exposer: Exposer; life: ScriptLife; gen: Generation }[] = [];
        /** each compiled script's handlers, for its NavRoutes */
        const navSets: { scriptId: string; name: string; dom: PageDocumentHandler[]; exposer: Exposer; life: ScriptLife; gen: Generation }[] = [];
        const gens: [ScriptLife, Generation][] = [];
        const commit = () => gens.forEach(([life, gen]) => life.commit(gen));
        const needReload: string[] = [];
        for (const [order, d] of domHandlers.entries()) {
            const place = { tweak: d.name, order, layers: d.layers };
            // unchanged onSite scripts keep their live state, handles and DOM on unrelated saves
            if (refire && d.codeHash && ranHash.get(d.scriptId) === d.codeHash) {
                lives.get(d.scriptId)?.setPlace(place);
                continue;
            }
            // a unit this script needs didn't arrive on this page: keep its previous generation
            // running and ask for a reload once (instead of crashing into a repeated runtime error)
            if (scriptHasMissingUnits(d)) {
                needReload.push(d.scriptId);
                continue;
            }
            if (d.v) versions.add(d.scriptId + "\0" + d.v);
            let exposer = exposers.get(d.scriptId);
            if (!exposer) exposers.set(d.scriptId, (exposer = new Exposer()));
            else if (refire) exposer.reset();
            const ex = refire ? exposer : undefined;
            let life = lives.get(d.scriptId);
            if (!life) {
                const { scriptId, name } = d;
                lives.set(
                    scriptId,
                    (life = new ScriptLife({
                        doc: document,
                        place,
                        onError: (e) => scriptLogUp(scriptId, "error", formatScriptError(name, e, "teardown")),
                        log: (level, msg) => scriptLogUp(scriptId, level, scriptLogLine(name, "onSite", msg)),
                    }))
                );
            } else life.setPlace(place);
            // a repeated status recompiles but fires nothing: no new generation
            const gen = refire ? life.begin() : null;
            if (gen) gens.push([life, gen]);
            let runtime = runtimes.get(d.scriptId);
            if (!runtime)
                runtimes.set(
                    d.scriptId,
                    (runtime = new ScriptModuleRuntime({
                        onError: (e, ctx) => scriptLogUp(d.scriptId, "error", formatScriptError(d.name, e, ctx)),
                    }))
                );
            runtime.begin();
            try {
                // shadow `console` inside the script so its console.* calls
                // land in the extension LOG (not the page console);
                // require resolves the shipped libs, reusing unchanged modules across hot reloads
                const fn = scriptFn(d.name, d.src, d.fk);
                const moduleObj: { exports: any; hot?: any } = { exports: {} as any };
                const shim = makeDocumentShim(d.scriptId, d.name, d.params || {}, ex);
                const requireFrom = makeLibRequire(
                    libSources,
                    (lib, require, m) => {
                        const libFn = scriptFn(lib.name, lib.src!, lib.fk);
                        if (!lib.syntaxError) runtime!.prepareModule(lib.name, m);
                        libFn(runtime!.liveHost, scriptConsole(d.scriptId, lib.name), require, m, m.exports);
                    },
                    { builtin: siteBuiltin, onSite: true, packageFn, cache: runtime.cache }
                );
                runtime.bindHost(shim.host);
                if (!d.syntaxError) runtime.prepareModule(d.name, moduleObj);
                shim.top(() => fn(shim.host, scriptConsole(d.scriptId, d.name), requireFrom(d.name), moduleObj, moduleObj.exports));
                runtime.commit(!refire);
                if (refire && d.codeHash) ranHash.set(d.scriptId, d.codeHash);
                if (gen) {
                    for (const h of domHandlersFor(shim.dom, location.href, ex))
                        if (!followsNav(h.route)) compiledDocument.push({ scriptId: d.scriptId, name: d.name, when: h.when, d: h, exposer, life, gen });
                    navSets.push({ scriptId: d.scriptId, name: d.name, dom: shim.dom, exposer, life, gen });
                }
            } catch (e: any) {
                // the previous code keeps running (none: calls get `not running`)
                runtime.rollback();
                ex?.revert();
                if (gen) {
                    life.discard(gen);
                    gens.pop();
                }
                scriptLogUp(d.scriptId, "error", formatScriptError(d.name, e, "onSite compile"));
            }
            ex?.done();
        }
        reportSiteReload(needReload);
        if (compiledDocument.length === 0 && !navSets.some((n) => n.dom.some((h) => followsNav(h.route)))) {
            for (const n of navSets) navsOf(n.scriptId).set({ dom: [], url: location.href, fire: () => {}, stop: () => {}, schedule: scheduleDocument });
            return commit();
        }

        const injected = (document.currentScript as HTMLScriptElement | null)
            ? "document.currentScript"
            : (document.querySelector("script[data-res-override-hook]") ? "script tag (already in DOM)" : "bundle message");
        const fire = ({ scriptId, name, when, d, exposer, life, gen }: (typeof compiledDocument)[number], url = location.href) => {
            try {
                scriptLogUp(scriptId, "debug", scriptLogLine(name, "onSite", `running (${when}) on ${url} [${document.readyState}], hook injected via ${injected}`));
                const report = (e: unknown) => scriptLogUp(scriptId, "error", formatScriptError(name, e, "onSite"));
                fireRun(life, gen, d, (signal) => ({ ...makeCtx(url, "GET"), onNavigate: navsOf(scriptId).onNavigate(signal, report) }), exposer, report);
                window.postMessage({ source: HOOK_SOURCE, kind: "scriptRan", scriptId, name, api: "onSite" }, "/");
            } catch (e: any) {
                scriptLogUp(scriptId, "error", formatScriptError(name, e, "onSite"));
            }
        };
        const setNavs = () => {
            for (const { scriptId, name, dom, exposer, life, gen } of navSets)
                navsOf(scriptId).set({
                    dom,
                    url: location.href,
                    now: hot,
                    fire: (d, url) => fire({ scriptId, name, when: d.when, d, exposer, life, gen }, url),
                    stop: (d) => life.stopRun(d.h, "the page navigated away"),
                    exposer,
                    schedule: scheduleDocument,
                });
        };
        if (hot) {
            compiledDocument.forEach((h) => fire(h)); // hot update: refire immediately so edits are visible live
            setNavs();
            return commit();
        }
        if (domFired) return; // initial + ready re-sends fire only once
        domFired = true;
        // each handler keeps its own { when } (same as the isolated-world fallback)
        for (const h of compiledDocument) scheduleDocument(h.when, () => fire(h));
        setNavs();
        commit();
    }

    /**
     * In-place navigations for `ctx.onNavigate` (the bridge asks once this
     * frame shows an overlay): the isolated world can't see history calls.
     * The bridge reads the URL itself — this is only a nudge.
     */
    let navWatched = false;
    function watchNav(): void {
        if (navWatched) return;
        navWatched = true;
        const nudge = () => {
            checkUrl();
            try {
                window.postMessage({ source: HOOK_SOURCE, kind: "nav" }, "/");
            } catch {}
        };
        for (const m of ["pushState", "replaceState"] as const) {
            const orig = history[m];
            history[m] = function (this: History, ...args: any[]) {
                const r = (orig as any).apply(this, args);
                nudge();
                return r;
            } as any;
        }
    }

    function requestStatus(): void {
        try {
            window.postMessage({ source: HOOK_SOURCE, kind: "status?" }, "/");
        } catch {}
    }

    /** console shadow for a dom script: routed to the extension LOG, silent on the page */
    function scriptConsole(scriptId: string | null, name: string): Console {
        return makeScriptConsole((level, source, text) => scriptLogUp(scriptId, level, scriptLogLine(name, source, text)));
    }

    /** `tweak.siteStore`s: they live here, for the document's life; onPage and onOverlay code mirror them */
    const siteStores = new SiteStoreHost({
        post: (m) => {
            try {
                window.postMessage({ source: HOOK_SOURCE, ...m }, "/");
            } catch {}
        },
        log: (s, msg, level) => scriptLogUp(s, level, msg),
    });

    /** scripts whose onSite code already reported calling a handle (once per page) */
    const siteCallers = new Set<string | null>();

    /**
     * shim for compiled dom scripts: log → extension LOG (script-tagged),
     * storage → bridge relay
     */
    function makeDocumentShim(scriptId: string | null, name: string, params: Record<string, any>, exposer?: Exposer) {
        return makePageShim({
            params,
            exposer,
            // an imported module's (scriptId null): what its functions register while a script's top level runs is the script's
            lib: scriptId ? undefined : name,
            siteStore: scriptId ? (n, initial) => siteStores.store(scriptId, n, initial) : undefined,
            // a handle call in onSite code: a runtime Problem at the call (once per script and page)
            onSiteCall: (e) => {
                if (siteCallers.has(scriptId)) return;
                siteCallers.add(scriptId);
                scriptLogUp(scriptId, "error", formatScriptError(name, e, "onSite"));
            },
            log: (source, ...args) => scriptLogUp(scriptId, "info", scriptLogLine(name, source, formatLogArgs(args))),
            storage: {
                // the background answers { value } (same as the isolated-world shim unwraps)
                get: (key: string) => viaBridge({ op: "storageGet", scriptId, key }).then((r) => r?.value),
                set: (key: string, value: any) => viaBridge({ op: "storageSet", scriptId, key, value }).then(() => null),
            },
        });
    }

    function claim(url: string): void {
        try {
            window.postMessage({ source: HOOK_SOURCE, kind: "claim", url }, "/");
        } catch {}
    }

    /** restore the page's own fetch/XHR */
    function unpatch(): void {
        if (!patched) return;
        w.fetch = w.__resOrigFetch;
        w.XMLHttpRequest.prototype.open = w.__resOrigOpen;
        w.XMLHttpRequest.prototype.send = w.__resOrigSend;
        w.XMLHttpRequest.prototype.setRequestHeader = w.__resOrigSetReqHeader;
        w.XMLHttpRequest.prototype.abort = w.__resOrigAbort;
        patched = false;
    }

    function install(): void {
        if (patched) return;
        patched = true;
        patchFetch();
        patchXHR();
        logUp("fetch/XHR patches installed", "debug");
    }

    function makeCtx(url: string, method: string): any {
        return { url, method, tabUrl: location.href, resourceType: "xmlhttprequest", requestHeaders: {} };
    }

    // ---- abort semantics ----
    function isAbort(e: any): boolean {
        return e && (e.name === "AbortError" || (typeof DOMException !== "undefined" && e instanceof DOMException && e.code === 17));
    }

    function abortError(signal: AbortSignal): Error {
        return (signal as any).reason instanceof Error
            ? (signal as any).reason
            : new DOMException("The operation was aborted.", "AbortError");
    }

    /** Rejects when the page's signal aborts; null when there's no signal. */
    function abortRace(signal: AbortSignal | undefined | null): Promise<never> | null {
        if (!signal) return null;
        if (signal.aborted) throw abortError(signal);
        return new Promise<never>((_, rej) => {
            signal.addEventListener("abort", () => rej(abortError(signal)), { once: true });
        });
    }

    // ---- fetch patch ----
    /** Wraps a passthrough fetch failure so it propagates natively (no log). */
    class PassthroughError {
        constructor(public cause: any) {}
    }

    /** a constructed Response has url "" — report the request's, like a real one */
    function withUrl(resp: Response, url: string): Response {
        try {
            Object.defineProperty(resp, "url", { value: url, configurable: true });
        } catch {
            /* non-configurable: keep "" */
        }
        return resp;
    }

    function patchFetch(): void {
        w.__resOrigFetch = w.fetch;
        const origFetch = w.fetch.bind(window);

        window.fetch = async function (input: any, init?: RequestInit): Promise<Response> {
            const rawUrl =
                typeof input === "string" ? input : input instanceof URL ? input.href : input && input.url;
            const method =
                (init && init.method) ||
                (typeof input === "object" && input && input.method) ||
                "GET";

            let url: string;
            try {
                url = new URL(rawUrl, location.href).href;
            } catch {
                url = rawUrl;
            }

            if (!known) await statusKnown;
            if (!active || !wants(url, method)) return origFetch(input, init);

            claim(url);

            // page aborts are normal (React cleanup, timeouts, cascades) —
            // race them against our round-trips and propagate silently
            const signal: AbortSignal | undefined =
                (input instanceof Request && input.signal) || (init && init.signal) || undefined;
            const abortP = abortRace(signal);

            try {
                const requestBody = await readFetchBody(input, init, url, method);
                // 1. onRequest: replaceResponse (no network; the background already ran onResponseBody on it), block, redirect or header edits
                const dec = abortP ? await Promise.race([viaBridge({ op: "respond", url, method, requestBody }), abortP]) : await viaBridge({ op: "respond", url, method, requestBody });
                if (dec && dec.content !== null && dec.content !== undefined) {
                    const hdrs = new Headers({ "content-type": dec.mime || "text/plain" });
                    for (const [k, v] of Object.entries(dec.headers || {})) hdrs.set(k, String(v));
                    return withUrl(new Response(dec.content, { status: dec.status || 200, headers: hdrs }), url);
                }
                // a blocked request fails like a network error (as the browser's own block does)
                if (dec?.kind === "cancel") throw new PassthroughError(new TypeError("Failed to fetch"));
                if (dec?.kind === "redirect" && typeof dec.url === "string") {
                    const hops: number = (init as any)?.__ttHops ?? 0;
                    if (hops >= 20) throw new PassthroughError(new TypeError("Failed to fetch"));
                    // the target goes through the hook again (its own handlers run)
                    const next = input instanceof Request ? new Request(dec.url, input) : dec.url;
                    return w.fetch(next, { ...(init || {}), __ttHops: hops + 1 });
                }
                if (dec?.kind === "headers" && dec.changes) {
                    const hdrs = new Headers(input instanceof Request ? input.headers : undefined);
                    if (init?.headers) new Headers(init.headers).forEach((v, k) => hdrs.set(k, v));
                    for (const n of dec.changes.remove || []) hdrs.delete(n);
                    for (const [k, v] of Object.entries(dec.changes.set || {})) hdrs.set(k, String(v));
                    init = { ...(init || {}), headers: hdrs };
                }

                // 2. real request (abort propagates natively). A failure here
                // is the PAGE's own request failing (network, or an invalid
                // call the unpatched fetch would reject identically) —
                // propagate natively, don't log as our pipeline error
                let response: Response;
                try {
                    response = await origFetch(input, init);
                } catch (e: any) {
                    if (isAbort(e)) throw e;
                    throw new PassthroughError(e);
                }

                // 3. transform? only for readable, non-null-body responses
                if (response.status === 204 || response.status === 304) return response;
                // text → string; binary → bytes, only when a `binary: true` route wants them
                const contentType = response.headers.get("content-type") || "";
                const binaryOk = wantsBinary(url, method);
                let kind = bodyKind(contentType, null);
                if (kind === "binary" && !binaryOk) return skipBinary(response, url, method, contentType);
                // the bytes decide too: text that isn't valid UTF-8 is binary
                const buf = new Uint8Array(await response.clone().arrayBuffer());
                kind = bodyKind(contentType, buf);
                if (kind === "binary" && !binaryOk) return skipBinary(response, url, method, contentType);
                const bodyIn: string | Uint8Array = kind === "binary" ? buf : new TextDecoder().decode(buf);

                const out = abortP
                    ? await Promise.race([viaBridge({ op: "transform", url, method, body: bodyIn, status: response.status, contentType, requestBody }), abortP])
                    : await viaBridge({ op: "transform", url, method, body: bodyIn, status: response.status, contentType, requestBody });
                if (!out || !(typeof out.body === "string" || out.body instanceof Uint8Array)) return response;

                return withUrl(new Response(out.body, {
                    status: response.status,
                    statusText: response.statusText,
                    headers: response.headers,
                }), response.url || url);
            } catch (e: any) {
                if (isAbort(e)) throw e; // normal — page owns the abort
                if (e instanceof PassthroughError) throw e.cause; // page's own failure — native behavior, no log
                logUp(`fetch pipeline error: ${e.message || e}`, "error");
                // last resort: original unpatched fetch
                return origFetch(input, init);
            }
        };
    }

    /** a binary body no route takes: pass it through, and say why (the "never ran" warning) */
    function skipBinary(response: Response, url: string, method: string, contentType: string): Response {
        try {
            window.postMessage({ source: HOOK_SOURCE, kind: "bodySkip", url, method, why: "binary", contentType }, "/");
        } catch {}
        return response;
    }

    // ---- XHR patch ----
    function patchXHR(): void {
        const OrigOpen = XMLHttpRequest.prototype.open;
        const OrigSend = XMLHttpRequest.prototype.send;
        w.__resOrigOpen = OrigOpen;
        w.__resOrigSend = OrigSend;

        (window.XMLHttpRequest.prototype as any).open = function (...args: any[]) {
            this.__resUrl = args[1];
            this.__resMethod = args[0] || "GET";
            this.__resSync = args[2] === false;
            this.__resHeaders = {};
            this.__resSendSeq = (this.__resSendSeq || 0) + 1;
            return OrigOpen.apply(this, args as any);
        };
        const OrigSetReqHeader = XMLHttpRequest.prototype.setRequestHeader;
        w.__resOrigSetReqHeader = OrigSetReqHeader;
        const OrigAbort = XMLHttpRequest.prototype.abort;
        w.__resOrigAbort = OrigAbort;
        (window.XMLHttpRequest.prototype as any).abort = function () {
            // a send still waiting for the status is dropped
            this.__resSendSeq = (this.__resSendSeq || 0) + 1;
            return OrigAbort.call(this);
        };
        (window.XMLHttpRequest.prototype as any).setRequestHeader = function (k: string, v: string) {
            (this.__resHeaders ||= {})[k] = v;
            return OrigSetReqHeader.call(this, k, v);
        };

        (window.XMLHttpRequest.prototype as any).send = function (...args: any[]) {
            const xhr = this as any;
            if (!known && xhr.__resSync !== true) {
                // sent again once the status is in (the native send, if the page has nothing for us);
                // dropped if the page aborted or reopened it meanwhile
                const seq = xhr.__resSendSeq;
                void statusKnown.then(() => {
                    try {
                        if (xhr.__resSendSeq === seq && xhr.readyState === 1) xhr.send(...args);
                    } catch {}
                });
                return;
            }
            if (!active || !xhr.__resUrl) {
                return OrigSend.apply(this, args as any);
            }
            // only text-shaped XHRs are shim-able; async only (sync XHRs
            // cannot await the transform round-trip)
            if (xhr.responseType !== "" && xhr.responseType !== "text") {
                return OrigSend.apply(this, args as any);
            }
            if (xhr.__resSync === true) {
                return OrigSend.apply(this, args as any);
            }

            let absUrl: string;
            try {
                absUrl = new URL(xhr.__resUrl, location.href).href;
            } catch {
                absUrl = xhr.__resUrl;
            }
            if (!wants(absUrl, xhr.__resMethod || "GET")) return OrigSend.apply(this, args as any);
            claim(absUrl);

            // BECOME the transport: fetch (patched → onRequest/transform
            // applies), then populate the xhr and dispatch the events
            // ourselves — onload/addEventListener consumers see the result
            const abortCtl = new AbortController();
            const origAbort = xhr.abort;
            xhr.abort = function () {
                abortCtl.abort(new DOMException("The operation was aborted.", "AbortError"));
                try {
                    if (typeof origAbort === "function") origAbort.call(xhr);
                } catch {}
                xhr.dispatchEvent(new ProgressEvent("abort"));
                xhr.dispatchEvent(new ProgressEvent("loadend"));
            };
            void (async () => {
                let wentOut = false; // the shim's fetch reached the network?
                let netFailed = false; // the page's own request failed (offline, CORS, blocked)
                try {
                    const headers: Record<string, string> = {};
                    for (const [k, v] of Object.entries(xhr.__resHeaders || {})) headers[k] = String(v);
                    const method = (xhr.__resMethod || "GET").toUpperCase();
                    const body = args[0] ?? null;
                    // Chrome's fetch rejects GET/HEAD with a body (the page's
                    // send(body) on a GET would throw natively too) — drop it
                    const safeBody = method === "GET" || method === "HEAD" ? null : body;

                    // the patched fetch runs onRequest → network → onResponseBody,
                    // exactly as for the page's own fetch (abort wired)
                    let resp: Response;
                    try {
                        resp = await w.fetch(absUrl, { method, headers, body: safeBody, signal: abortCtl.signal, credentials: xhr.withCredentials ? "include" : "same-origin" });
                    } catch (e) {
                        wentOut = true;
                        if (!isAbort(e)) netFailed = true;
                        throw e;
                    }
                    wentOut = true;
                    const status = resp.status;
                    const statusText = resp.statusText;
                    const respHeaders = resp.headers;
                    const text = await resp.text();

                    Object.defineProperty(xhr, "readyState", { get: () => 4, configurable: true });
                    Object.defineProperty(xhr, "status", { get: () => status, configurable: true });
                    Object.defineProperty(xhr, "statusText", { get: () => statusText, configurable: true });
                    Object.defineProperty(xhr, "responseURL", { get: () => resp.url || absUrl, configurable: true });
                    redefineBody(xhr, text);
                    const headerLines = [...respHeaders.entries()].map(([k, v]) => `${k}: ${v}`).join("\r\n");
                    Object.defineProperty(xhr, "getAllResponseHeaders", {
                        value: () => headerLines,
                        configurable: true,
                    });

                    if (typeof xhr.onreadystatechange === "function") xhr.onreadystatechange({ target: xhr } as any);
                    xhr.dispatchEvent(new Event("readystatechange"));
                    if (typeof xhr.onload === "function") xhr.onload({ target: xhr } as any);
                    xhr.dispatchEvent(new ProgressEvent("load"));
                    xhr.dispatchEvent(new ProgressEvent("loadend"));
                } catch (e: any) {
                    if (isAbort(e)) return; // abort events already dispatched
                    // a failed request is the page's business (a native XHR
                    // would fail the same way) — only our own bugs are errors
                    logUp(netFailed ? `xhr ${absUrl} failed: ${e.message || e}` : `xhr shim failed: ${e.message || e}`, netFailed ? "debug" : "error");
                    if (wentOut) {
                        // the request already went out — surfacing as a native
                        // XHR error (status 0); a fallback OrigSend would
                        // RESUBMIT it (double side effects on POSTs)
                        Object.defineProperty(xhr, "readyState", { get: () => 4, configurable: true });
                        Object.defineProperty(xhr, "status", { get: () => 0, configurable: true });
                        Object.defineProperty(xhr, "statusText", { get: () => "", configurable: true });
                        redefineBody(xhr, "");
                        Object.defineProperty(xhr, "getAllResponseHeaders", { value: () => "", configurable: true });
                        if (typeof xhr.onerror === "function") xhr.onerror({ target: xhr } as any);
                        xhr.dispatchEvent(new ProgressEvent("error"));
                        xhr.dispatchEvent(new ProgressEvent("loadend"));
                        return;
                    }
                    // failed before the shim's fetch was called — the
                    // native path never ran; use it
                    OrigSend.apply(xhr, args as any);
                }
            })();
        };
    }

    function redefineBody(xhr: any, newText: string): void {
        try {
            Object.defineProperty(xhr, "responseText", { get: () => newText, configurable: true });
            if (xhr.responseType === "" || xhr.responseType === "text") {
                Object.defineProperty(xhr, "response", { get: () => newText, configurable: true });
            }
        } catch {}
    }

    // debug seam: live hook state for e2e/diagnostics
    (w as any).__resHookState = () => ({ active, patched, domFired, domHandlers: domHandlers.length });
    (w as any).__resViaBridge = viaBridge;

    // patched before the page's own scripts run; the first status says whether to stay
    install();
    setTimeout(() => {
        if (known) return;
        logUp(`no status from the extension after ${STATUS_WAIT_MS / 1000}s — the page's waiting requests go out unmodified`, "warn");
        markKnown();
    }, STATUS_WAIT_MS);
    requestStatus();
    // mirrors that connected before this world was ready connect again
    siteStores.ready();
})();

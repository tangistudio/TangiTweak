/**
 * ISOLATED-world bridge content script. Runs in the extension's security
 * context (page CSP does not apply here in MV2) and is the only channel
 * between the MAIN-world hook and the background:
 *
 *   hook (MAIN, no eval) ← postMessage → bridge (isolated) ⇄ background
 *
 * Also runs tweak.onPage code in the isolated world (MV2; MV3 has no eval in
 * content scripts, so it runs in chrome.userScripts worlds —
 * src/hook/isolated.ts — and the bridge relays the overlay's calls to it
 * through the background, L2), and tweak.onSite code when the page CSP
 * blocks eval in the page. The background sends the scripts'
 * SOURCES, the bridge compiles them and runs them at the requested DOM
 * moment — the isolated world shares the page's DOM, not its JS world.
 *
 * In the top frame it also hosts the scripts' overlays (`tweak.onOverlay`): one
 * iframe per script inside a closed shadow root, linked to this bridge by
 * a MessagePort (L3). The bridge relays what each overlay may do to the
 * background over the `tt-bridge` port (L2), fetches as the page for it,
 * and routes the overlay's calls into that script's handles by their key:
 * `onPage:` (isolated world here, or through the background on MV3),
 * `onSite:` (the CSP fallback here, else the hook, L4). It also listens
 * for the overlays' `ctx.shortcut` keys in the page.
 *
 * Nothing in the page's world calls trusted code: what the page posts
 * toward it is dropped (and logged).
 */
import { formatScriptError } from "../shared/scriptError";
import { formatLogArgs, scriptLogLine, type ScriptContext, type ScriptLogLevel } from "../shared/scriptLog";
import { scheduleDocument } from "../shared/pageShim";
import { setShadowResolver } from "../shared/domElements";
import { packBytes, unpackBytes } from "../shared/bytesPack";
import { Endpoint, messagePortEndpoint, portEndpoint, type ReqOf, type ReqOps, type ResOf } from "../shared/wire";
import { sanitizeSample, type PageMetricsSample } from "../shared/pageMetrics";
import { SITE_DOWN_KINDS, SITE_UP_KINDS, type SiteDown, type SiteUp } from "../shared/siteStoreHost";
import { isRpcCall, isRpcResult, NOT_RUNNING, RPC_QUEUE_MAX, type RpcCall, type RpcResult } from "../shared/rpc";
import { routeMatches, type DocumentWhen, type RouteMeta, type ScriptLayers } from "../shared/route";
import { handleOriginBlob, handleOriginCookie, handleOriginIdb, handleOriginStorage } from "../shared/originBridge";
import { checkUrl, watchUrl } from "../shared/navRoutes";
import { clipPathFor, normalizeRects } from "../shared/overlayRects";
import { fromWireRequest, toWireResponse } from "../shared/ttFetch";
import { ShortcutRegistry, watchShortcuts, ShortcutWindows, shortcutFrames } from "../shared/shortcut";
import { FrameKeyOffers, FrameKeyWatch, claimToken } from "../shared/frameKeys";
import type { RanApi } from "../shared/netTypes";
import { createToastLayer, type ToastLayer } from "./toastLayer";
import { TOP_LAYER_CSS, keepOnTop, type TopLayer } from "../shared/topLayer";
import { createFrameSyncClient } from "./frameSyncClient";
import { createToastPaneHost, viewportSurfaceCss } from "./surfaceHost";

(() => {
    // a reloaded extension gets a fresh isolated world; guard only against duplicate injection in the same one
    if ((globalThis as any).__ttBridgeLoaded) return;
    (globalThis as any).__ttBridgeLoaded = true;
    // ctx.elements/mount/iframes { shadow }: closed shadow roots too (Chrome: chrome.dom; Firefox: the element's own method)
    const dom = (globalThis as any).chrome?.dom;
    setShadowResolver((el) => (typeof dom?.openOrClosedShadowRoot === "function" ? dom.openOrClosedShadowRoot(el) : ((el as any).openOrClosedShadowRoot?.() ?? null)) ?? null);
    // window messages target "/" (this window's own origin), not location.origin: that's "null" in about:blank, srcdoc, data: and sandboxed frames, where posting to it throws
    const MAIN_SOURCE = "res-override-bridge";
    const HOOK_SOURCE = "res-override-hook";
    const bridgeId = Math.random().toString(36).slice(2) + Date.now().toString(36);

    /** bridge diagnostics → extension debug log (never the page console) */
    function dlog(level: ScriptLogLevel, ...args: any[]): void {
        safeSend({ type: "debugLog", entry: { at: Date.now(), src: "bridge", msg: formatLogArgs(args), level } });
    }
    /** a line about one tweak's overlay or pane (the background adds this frame's tab/frame/document) */
    function tweakLog(level: ScriptLogLevel, tweak: { name: string; scriptId: string }, msg: string): void {
        safeSend({ type: "debugLog", entry: { at: Date.now(), src: "bridge", msg, level, tags: { tweak: tweak.name, tweakId: tweak.scriptId } } });
    }

    /** a user script's own output → extension LOG, attributed to the script (and tagged with where it ran) */
    function scriptLog(scriptId: string | null, level: ScriptLogLevel, msg: string, ctx?: ScriptContext): void {
        safeSend({ type: "scriptLog", scriptId, level, msg, ...(ctx ? { ctx } : {}) });
    }

    /** onPage/onOverlay ran on this document (once per script), or an overlay fetched `url`: tag that Network row */
    const ranHere = new Set<string>();
    function scriptRan(scriptId: unknown, name: unknown, api: RanApi, url = location.href): void {
        if (typeof scriptId !== "string") return;
        if (api !== "pageFetch") {
            const key = `${scriptId}|${api}`;
            if (ranHere.has(key) || ranHere.size > 200) return;
            ranHere.add(key);
        }
        safeSend({ type: "scriptRan", scriptId, name: String(name ?? ""), api, url });
    }

    // Clicking a `#tangitweak:install` link on a page (e.g. a GitHub README)
    // opens TangiTweak's install tab directly, leaving the current page untouched.
    document.addEventListener(
        "click",
        (e) => {
            if (dead || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
            const a = (e.target instanceof Element ? e.target : null)?.closest?.("a[href]") as HTMLAnchorElement | null;
            if (!a || a.hasAttribute("download") || !/#tangitweak:install$/i.test(a.href)) return;
            e.preventDefault();
            safeSend({ type: "openInstallUrl", url: a.href });
        },
        true
    );

    // ---- MAIN-world hook relaying ----

    /**
     * Extension reloads invalidate this content script's context:
     * chrome.runtime.sendMessage then THROWS synchronously. Every relay
     * must survive that — the first detection marks the bridge dead and
     * tells the hook to go dormant (restoring the page's own fetch/XHR)
     * instead of stalling every request on the 15s watchdog.
     */
    let dead = false;
    const CONTEXT_DEAD = /context invalidated/i;
    function markDead(silent = false): void {
        if (dead) return;
        dead = true;
        if (!silent) {
            try {
                window.postMessage({ source: MAIN_SOURCE, kind: "extensionDead", bridgeId }, "/");
            } catch {}
        }
        try {
            l2Port?.disconnect();
        } catch {}
        try {
            l2?.close("the extension reloaded");
        } catch {}
        try {
            for (const s of [...overlays.keys()]) removeOverlay(s, "the extension reloaded");
            paneHost.dispose();
        } catch {}
        try {
            onTop?.stop();
            layer?.remove();
            layer = null;
            host = null;
            shadow = null;
        } catch {}
    }
    function safeSend(msg: any, onResp?: (resp: any) => void): void {
        if (dead) return;
        try {
            chrome.runtime.sendMessage(msg, (resp: any) => {
                // the context can die between send and callback — nothing in
                // here may throw uncaught
                try {
                    const err = (chrome.runtime as any).lastError;
                    if (err && CONTEXT_DEAD.test(err.message || "")) return markDead();
                    onResp?.(resp);
                } catch (e: any) {
                    if (CONTEXT_DEAD.test(e?.message || "")) markDead();
                }
            });
        } catch (e: any) {
            if (CONTEXT_DEAD.test(e?.message || "")) markDead();
            else onResp?.(undefined);
        }
    }

    /** final net: a content-script event handler may never throw uncaught */
    function guard(fn: () => void): void {
        try {
            fn();
        } catch (e: any) {
            if (CONTEXT_DEAD.test(e?.message || "")) markDead();
            else dlog("error", "bridge message handler failed:", String(e?.message || e));
        }
    }

    const frameSync = createFrameSyncClient({
        bridgeId,
        mainSource: MAIN_SOURCE,
        isDead: () => dead,
        getHref: () => location.href,
        safeSend,
        guard,
        postToPage: (msg) => window.postMessage(msg, "/"),
        onBundleApplied: (resp, hot) => noteBundle(resp, hot),
    });
    /** the hook's calls still waiting on the extension (by the hook's reqId) */
    const hookCalls = new Set<number>();

    window.addEventListener("message", (event: MessageEvent) => {
        if (event.source !== window) return;
        const data = event.data;
        if (!data) return;
        if (data.source === MAIN_SOURCE && data.kind === "bridgeHello" && typeof data.bridgeId === "string" && data.bridgeId !== bridgeId) {
            // only an invalidated predecessor shuts down (a page-forged message can't kill a live bridge)
            try {
                if (!chrome.runtime?.id) markDead(true);
            } catch {
                markDead(true);
            }
            return;
        }
        if (data.source !== HOOK_SOURCE) return;
        void guard(() => {

        if (data.kind === "status?") {
            frameSync.handleStatusRequest();
            return;
        }
        if (data.kind === "alive?") {
            // the hook's watchdog: is this call still waiting on the extension?
            // (if the extension's end dies, sendMessage's callback says so)
            if (hookCalls.has(data.reqId)) window.postMessage({ source: MAIN_SOURCE, kind: "alive", reqId: data.reqId }, "/");
            return;
        }
        if (data.kind === "claim") {
            safeSend({ type: "claimRequest", url: data.url });
            return;
        }
        if (data.kind === "units?") {
            if (!Array.isArray(data.keys)) return;
            frameSync.requestMissingUnits(data.keys);
            return;
        }
        if (data.kind === "siteReload") {
            if (!Array.isArray(data.scriptIds)) return;
            const scriptIds = data.scriptIds.filter((id: unknown): id is string => typeof id === "string" && frameSync.hasPageScript(id));
            safeSend({ type: "siteReload", scriptIds });
            return;
        }
        if (data.kind === "call" && (data.op === "storageGet" || data.op === "storageSet")) {
            // the page can forge this message: only scripts whose main-world
            // onPage code was shipped to this frame may use its storage
            if (typeof data.scriptId !== "string" || !frameSync.hasPageScript(data.scriptId)) {
                dlog("warn", `refused a page storage ${data.op} for a script not running in this frame's page world`);
                window.postMessage({ source: MAIN_SOURCE, kind: "callResult", reqId: data.reqId, result: null }, "/");
                return;
            }
            const storageType = data.op === "storageGet" ? "scriptStorageGet" : "scriptStorageSet";
            hookCalls.add(data.reqId);
            safeSend(
                { type: storageType, scriptId: data.scriptId, key: data.key, value: data.value },
                (resp: any) => {
                    hookCalls.delete(data.reqId);
                    window.postMessage(
                        { source: MAIN_SOURCE, kind: "callResult", reqId: data.reqId, result: resp || null },
                        "/"
                    );
                }
            );
            return;
        }
        if (data.kind === "call") {
            const bgType = data.op === "respond" ? "runRequestDecision" : "runTransform";
            // runtime messaging is JSON: binary bodies travel as base64 both ways
            hookCalls.add(data.reqId);
            safeSend(
                packBytes({ type: bgType, url: data.url, method: data.method, body: data.body, status: data.status, contentType: data.contentType, requestBody: data.requestBody }),
                (resp: any) => {
                    hookCalls.delete(data.reqId);
                    window.postMessage(
                        { source: MAIN_SOURCE, kind: "callResult", reqId: data.reqId, result: unpackBytes(resp) || null },
                        "/"
                    );
                }
            );
            return;
        }
        if (data.kind === "bodySkip") {
            safeSend({ type: "bodySkip", url: data.url, method: typeof data.method === "string" ? data.method : "GET", why: data.why, contentType: data.contentType || "" });
            return;
        }
        if (data.kind === "log") {
            safeSend({ type: "debugLog", entry: { at: Date.now(), src: data.src || "page", msg: data.msg, level: data.level || "info" } });
        }
        if (data.kind === "scriptLog") {
            safeSend({ type: "scriptLog", scriptId: data.scriptId ?? null, level: data.level, msg: data.msg, ctx: "page" });
        }
        if (data.kind === "scriptRan" && data.api === "onSite") {
            scriptRan(data.scriptId, data.name, data.api);
        }
        // the hook's answer to an overlay's call (L4). The page can post this
        // too: only a cid we sent and are still waiting for is accepted, and
        // the value is page data either way. A call from the page never
        // reaches trusted code.
        // the site's world's `tweak.siteStore` answers: to the overlays' mirrors (page data, for their own subscriptions)
        if (SITE_DOWN_KINDS.has(data.kind)) {
            relaySiteDown(data);
            return;
        }
        if (data.kind === "rpc.result") {
            const p = typeof data.result?.cid === "string" ? l4Pending.get(data.result.cid) : undefined;
            if (!p || p.s !== data.s || !isRpcResult(data.result)) return;
            l4Pending.delete(data.result.cid);
            p.reply(data.result);
            return;
        }
        if (data.kind === "nav") checkUrl();
        if (data.kind === "wire") dropped("a page-world message to trusted code");
        });
    });

    /** page-world messages toward trusted code: dropped, logged (a few per page) */
    let droppedN = 0;
    function dropped(what: string): void {
        if (droppedN++ < 5) dlog("warn", `dropped ${what}: code in the page's world can't call trusted code`);
    }

    /** a fresh bundle: open port if needed, sync overlays/site takeover and isolated-world tracking */
    function noteBundle(resp: any, hot: boolean): void {
        if (!resp) return;
        if (resp.count > 0 || (resp.domHandlers || []).length || (resp.isoHandlers || []).length || (resp.overlays || []).length) openPort();
        if (window === top) syncSiteFouc(resp.site ?? null);
        paneHost.setShadowPanes(window === top && resp.shadowPanes === true);
        syncOverlays(window === top ? resp.overlays || [] : [], hot);
        // content scripts can't eval: isolated code runs in user-script worlds; this frame only relays the overlay's calls
        const previous = isoScripts;
        isoScripts = new Set(((resp.isoHandlers || []) as { scriptId: string }[]).map((h) => h.scriptId));
        isoOff = typeof resp.isoOff === "string" ? resp.isoOff : null;
        if (hot && !isoOff) {
            wakeIso();
            const added = [...isoScripts].filter((s) => !previous.has(s));
            if (added.length) void l2up("iso.ensure").then((ep) => ep.call("iso.ensure", { scriptIds: added, url: location.href })).catch(() => {});
        }
    }

    /** the scripts whose onPage code runs in this frame (in chrome.userScripts worlds) */
    let isoScripts = new Set<string>();
    /** why that code doesn't run (user scripts are off), if it doesn't */
    let isoOff: string | null = null;
    // shortcuts in cross-origin iframes (shared/frameKeys.ts): as the parent (overlays) and as the child
    let keyHold = false;
    const browserRuntime = (globalThis as any).browser?.runtime;
    const keyOffers = new FrameKeyOffers(
        () => l2up("ctx.shortcut"),
        // Firefox: the browser says which frame the iframe is
        typeof browserRuntime?.getFrameId === "function" ? (el) => browserRuntime.getFrameId(el) : undefined,
        (on) => (keyHold = on)
    );
    const childKeys = new FrameKeyWatch(window, (token) => l2?.push("frameKeys.hit", { token }));
    window.addEventListener(
        "message",
        (e) => {
            const token = claimToken(e);
            if (token) l2up("ctx.shortcut").then((ep) => ep.push("frameKeys.claim", { token }), () => {});
        },
        true
    );

    // ---- `tweak.siteStore`: the hook holds them; mirrors in the overlays
    // (relayed here) connect over window messages ----
    const postSite = (m: SiteUp) => window.postMessage({ source: MAIN_SOURCE, ...m }, "/");
    /** an overlay's subscriptions: sub → its script */
    const overlaySubs = new Map<string, string>();

    /** an overlay's mirror message → the hook: for its own script's stores only */
    function relaySiteUp(s: string, m: any): void {
        if (!m || !SITE_UP_KINDS.has(m.kind) || (m.kind !== "site.set" && typeof m.sub !== "string")) return;
        if (m.kind === "site.disconnect") {
            if (overlaySubs.get(m.sub) !== s) return;
            overlaySubs.delete(m.sub);
        } else {
            if (m.s !== s) return;
            if (m.kind === "site.connect") {
                const had = overlaySubs.get(m.sub);
                if (had !== undefined && had !== s) return;
                overlaySubs.set(m.sub, s);
            }
        }
        postSite(m);
    }

    function relaySiteDown(d: SiteDown): void {
        if (d.kind === "site.ready") {
            for (const o of overlays.values()) o.ep?.push("site.down", d);
            return;
        }
        const s = typeof d.sub === "string" ? overlaySubs.get(d.sub) : undefined;
        if (s !== undefined) overlays.get(s)?.ep?.push("site.down", d);
    }

    /** script `s`'s overlay went: its subscriptions end */
    function dropOverlaySubs(s: string): void {
        for (const [sub, of] of [...overlaySubs])
            if (of === s) {
                overlaySubs.delete(sub);
                postSite({ kind: "site.disconnect", sub });
            }
    }

    // ---- L2: the `tt-bridge` port to the background ----
    //
    // Opened once this frame has scripts, so bundle updates come over it;
    // frames without one keep getting the one-shot `bundleUpdate`. A drop
    // (an MV3 service worker stopping) is not redialled while nothing
    // holds the port — a reconnect would wake the worker again — the next
    // bundle reopens it. Holders (the overlay, Phase 2) get a backoff
    // reconnect, 50 ms doubling to 2 s.
    let l2: Endpoint | null = null;
    let l2Port: chrome.runtime.Port | null = null;
    let l2Holders = 0;
    // the toasts this (top) frame draws; it holds the port while any are up
    let toastLayer: ToastLayer | null = null;
    let l2Backoff = 50;
    let l2Timer: ReturnType<typeof setTimeout> | null = null;
    let l2Opened = 0;
    let perfSeq = 0;
    const l2Waiters: (() => void)[] = [];
    function collectFramePerf(): Promise<{ entries: PageMetricsSample[] }> {
        return new Promise((resolve) => {
            const reqId = "p" + (++perfSeq).toString(36) + Math.random().toString(36).slice(2, 6);
            const entries: PageMetricsSample[] = [];
            const onMsg = (e: MessageEvent) => {
                const d = e.data;
                if (e.source !== window || !d || d.kind !== "perf.res" || d.reqId !== reqId) return;
                if (d.source === HOOK_SOURCE && Array.isArray(d.entries)) {
                    for (const item of d.entries) {
                        const s = sanitizeSample(item);
                        if (s) entries.push(s);
                    }
                } else if (d.source === "res-override-iso" && d.entry) {
                    const s = sanitizeSample(d.entry);
                    if (s) entries.push(s);
                }
            };
            window.addEventListener("message", onMsg);
            window.postMessage({ source: MAIN_SOURCE, kind: "perf.req", reqId }, "/");
            setTimeout(() => {
                window.removeEventListener("message", onMsg);
                resolve({ entries });
            }, 35);
        });
    }
    function openPort(): void {
        if (dead || l2) return;
        let port: chrome.runtime.Port;
        try {
            port = chrome.runtime.connect({ name: "tt-bridge" });
        } catch (e: any) {
            if (CONTEXT_DEAD.test(e?.message || "")) markDead();
            return;
        }
        const ep = portEndpoint(port, { debug: (m) => dlog("debug", "tt-bridge:", m) });
        l2 = ep;
        l2Port = port;
        ep.on("bundle.update", () => guard(() => onBundleUpdate()));
        ep.handle("perf.collect", () => collectFramePerf());
        // an overlay's store updates (the background only sends those of scripts with an overlay here)
        for (const op of ["store.patch", "store.reject", "store.drop"] as const)
            ep.on(op, (a: any, s) => {
                if (s === undefined) return;
                const nul = s.indexOf("\u0000");
                const ovlId = nul < 0 ? s : s.slice(0, nul);
                const storeId = nul < 0 ? s : s.slice(nul + 1);
                overlays.get(ovlId)?.ep?.push(op, a, storeId);
                paneHost.forwardStoreOp(op, a, ovlId, storeId);
            });
        // the overlay ⇄ isolated-world relay (the background checks tab, frame and script)
        ep.on("iso.result", (r, s) => {
            const p = isRpcResult(r) ? isoPending.get(r.cid) : undefined;
            if (!p || p.s !== s) return;
            isoPending.delete(r.cid);
            p.reply(r);
        });
        ep.on("iso.call", (c, s) => guard(() => s !== undefined && isRpcCall(c) && callOverlayFromIso(s, c)));
        ep.on("pane.relay", (a) => guard(() => paneHost.handleRelay(a)));
        ep.on("frameKeys.hit", (a) => guard(() => keyOffers.hit(a?.token)));
        ep.on("frameKeys.watch", (a) =>
            guard(() => {
                if (typeof a?.token === "string" && typeof a.keys === "string") childKeys.add(a.token, a.keys, a.priority === "after-page" ? "after-page" : "before-page");
            })
        );
        ep.on("frameKeys.unwatch", (a) => guard(() => typeof a?.token === "string" && childKeys.remove(a.token)));
        // toasts: the top frame draws them; each new port says which it still shows
        if (window === window.top) {
            ep.on("toast.show", (a) => guard(() => a?.toast && toasts().show(a.toast)));
            ep.on("toast.dismiss", (a) => guard(() => typeof a?.key === "string" && toastLayer?.dismiss(a.key)));
            ep.push("toast.sync", { keys: toastLayer?.keys() ?? [] });
        }
        // a new link (after a drop, or a new service worker): re-grant each
        // overlay (a fresh nonce), then its replicas re-declare and re-subscribe
        if (l2Opened++)
            for (const o of overlays.values())
                if (o.ep)
                    ep.call("overlay.open", { nonce: newNonce(), url: o.url }, o.info.scriptId).then(
                        () => o.ep?.push("store.resync", {}),
                        (e: any) => tweakLog("warn", o.info, `overlay no longer granted: ${e?.message || e}`)
                    );
        // and each pane frame
        if (l2Opened > 1) paneHost.regrantAll(ep);
        for (const w of l2Waiters.splice(0)) w();
        if (l2Opened > 1) keyOffers.relink();
        ep.onClose(() => {
            if (l2 === ep) l2 = null;
            // in-page panes whose traffic went through the background lost it: they show the default toast
            paneHost.failShadowPanesOnDisconnect();
            // the background forgot what this frame watched for its parents; they offer again
            childKeys.clear();
            for (const [cid, p] of [...isoPending])
                if (p.ep === ep) {
                    isoPending.delete(cid);
                    p.reply({ cid, ok: false, error: { name: "DisconnectedError", message: "the link to the extension dropped" } });
                }
            if (dead || (!l2Holders && !keyHold && !toastLayer?.keys().length) || l2Timer) return;
            l2Timer = setTimeout(() => {
                l2Timer = null;
                openPort();
            }, l2Backoff);
            l2Backoff = Math.min(l2Backoff * 2, 2000);
        });
        // a port that lasts a moment is healthy again: reset the backoff
        setTimeout(() => {
            if (l2 === ep) l2Backoff = 50;
        }, 2000);
    }

    /** the L2 link, (re)opening the port first; it waits up to 5 s for a reconnect */
    async function l2up(op: string): Promise<Endpoint> {
        if (!l2 && !l2Timer) openPort();
        if (!l2)
            await new Promise<void>((resolve, reject) => {
                const t = setTimeout(() => reject(Object.assign(new Error(`${op}: no link to the extension`), { name: "DisconnectedError" })), 5000);
                l2Waiters.push(() => {
                    clearTimeout(t);
                    resolve();
                });
            });
        return l2!;
    }

    /** an L2 call, (re)opening the port first */
    async function l2call<K extends ReqOps>(op: K, a: ReqOf<K>, s: string): Promise<ResOf<K>> {
        return (await l2up(op)).call(op, a, s);
    }

    /** onPage code whose link to the extension closed (the service worker restarted) loads again: a save reaches it only over that link */
    function wakeIso(): void {
        try {
            window.postMessage({ source: MAIN_SOURCE, kind: "iso.wake", scriptIds: [...isoScripts] }, "/");
        } catch {}
    }

    /** scripts changed: refresh hook status (onSite refires in the MAIN world, onPage in its user-script world) */
    function onBundleUpdate(): void {
        frameSync.applyBundleUpdate();
    }

    // a page in the back/forward cache gets no updates: back from it, it takes what changed meanwhile
    // (unchanged code doesn't run again; overlays update by their own code hash)
    window.addEventListener("pageshow", (e) => {
        if (!e.persisted || dead) return;
        // the browser closed this frame's port when the page went into the cache, and the page isn't told: later updates need a new one
        try {
            l2Port?.disconnect();
        } catch {}
        l2?.close("the page was in the back/forward cache");
        frameSync.handlePageShow();
    });

    // background tabs throttle timers/execute: when the tab returns to focus, let the hook retry any still-missing units
    document.addEventListener("visibilitychange", () => {
        if (document.hidden || dead) return;
        frameSync.handleVisible();
    });

    // ---- the overlay host (top frame) ----
    //
    // One iframe per script (overlay.html, a web-accessible extension page)
    // in a closed shadow root: the page can't find the frames or read their
    // URLs. Each frame's URL hash is a one-time nonce; on load the bridge
    // posts it a MessagePort, and the frame proves itself by sending the
    // nonce back (`hello`) — a page that navigated the frame away gets a
    // port it can't use. The frame covers the viewport and is clipped to
    // what it draws, so clicks elsewhere reach the page.

    interface SiteBundleInfo {
        scriptId: string;
        name: string;
        debuggerSafe: boolean;
        cspNonce?: string;
        exclude: string[];
    }
    interface OverlayInfo {
        scriptId: string;
        name: string;
        routes: RouteMeta[];
        codeHash: string;
        fullPage?: boolean;
        debuggerSafe?: boolean;
        react?: boolean;
    }
    interface Overlay {
        info: OverlayInfo;
        /** the page it was opened for */
        url: string;
        nonce: string;
        frame: HTMLIFrameElement | null;
        /** the L3 link, once the frame proved itself */
        ep: Endpoint | null;
        /** isolated-world calls waiting for the frame */
        queue: RpcCall[];
        closed: boolean;
    }
    const overlays = new Map<string, Overlay>();
    /** active `tweak.site` takeover metadata for this top-frame document */
    let siteConfig: SiteBundleInfo | null = null;
    let siteFoucStyle: HTMLStyleElement | null = null;
    let siteRecoveryBar: HTMLElement | null = null;

    function syncSiteFouc(next: SiteBundleInfo | null): void {
        siteConfig = next;
        if (next) {
            if (!siteFoucStyle || !siteFoucStyle.isConnected) {
                siteFoucStyle = document.createElement("style");
                siteFoucStyle.id = "__tt-site-fouc";
                siteFoucStyle.textContent = "html{visibility:hidden!important;overflow:hidden!important;}";
                (document.head || document.documentElement).appendChild(siteFoucStyle);
            }
        } else {
            siteFoucStyle?.remove();
            siteFoucStyle = null;
            clearSiteRecoveryBar();
        }
    }

    function isExcludedSiteUrl(url: string): boolean {
        return !!siteConfig?.exclude?.length && routeMatches({ kind: "onOverlay", index: 0, url: siteConfig.exclude, exclude: [] }, url);
    }

    function clearSiteRecoveryBar(): void {
        siteRecoveryBar?.remove();
        siteRecoveryBar = null;
    }

    function showSiteRecoveryBar(o: Overlay, message: string): void {
        if (!o.info.fullPage || o.closed || dead) return;
        const root = ensureHost();
        clearSiteRecoveryBar();
        const bar = document.createElement("div");
        bar.setAttribute("role", "alert");
        bar.style.cssText = "all:initial;position:fixed;top:0;left:0;right:0;z-index:2147483647;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 16px;background:#1f2328;color:#ffffff;font:13px/1.4 system-ui,-apple-system,sans-serif;border-bottom:1px solid #444c56;pointer-events:auto;";
        const text = document.createElement("span");
        text.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
        text.textContent = `Custom site "${o.info.name}" failed: ${message}`;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = "Show original site";
        btn.style.cssText = "all:initial;cursor:pointer;padding:6px 12px;border-radius:6px;background:#ffffff;color:#1f2328;font:600 12px/1.2 system-ui,-apple-system,sans-serif;flex-shrink:0;";
        btn.addEventListener("click", () => l2?.push("site.showOriginal", {}, o.info.scriptId));
        bar.appendChild(text);
        bar.appendChild(btn);
        root.appendChild(bar);
        siteRecoveryBar = bar;
    }
    /** overlay → isolated-world calls waiting for the background's answer (L2), by cid */
    const isoPending = new Map<string, { s: string; reply: (r: RpcResult) => void; ep?: Endpoint }>();
    /** MV3: isolated-world → overlay calls the overlay hasn't answered yet, by cid */
    const isoRelayed = new Map<string, { s: string }>();
    /** overlay → main-world calls waiting for the hook (L4), by cid */
    const l4Pending = new Map<string, { s: string; reply: (r: RpcResult) => void }>();
    /** the top-layer box `host` sits in: a <dialog>, so ctx.modal can make it modal */
    let layer: HTMLDialogElement | null = null;
    let onTop: TopLayer | null = null;
    /** scripts whose overlay called ctx.modal(true) */
    const modals = new Set<string>();
    let host: HTMLElement | null = null;
    let shadow: ShadowRoot | null = null;
    let zTop = 0;
    let lastOverlays: OverlayInfo[] = [];
    /**
     * Overlays whose frame something else removed (another extension: a page
     * can't reach the closed shadow root), by script → code hash. Chrome won't
     * let an extension attach its debugger (Playwriter, ...) to a tab with
     * another extension's frame, so it removes ours; putting it back would
     * only start a tug-of-war. They start again when their code changes or
     * the page reloads.
     */
    const evicted = new Map<string, string>();

    const newNonce = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
    const PHASES: DocumentWhen[] = ["document_start", "document_end", "document_idle"];
    const phaseNow = (): DocumentWhen => (document.readyState === "complete" ? "document_idle" : document.readyState === "interactive" ? "document_end" : "document_start");
    const callError = (cid: string, message: string): RpcResult => ({ cid, ok: false, error: { name: "WtCallError", message } });

    // ctx.shortcut: keys pressed in the page. Listening from the start puts
    // the capture listener ahead of the page's own; only trusted events count,
    // and the page sees nothing but the default prevented on a match.
    const shortcuts = new ShortcutRegistry(undefined, (s) => {
        const i = lastOverlays.findIndex((o) => o.scriptId === s);
        return i < 0 ? Infinity : i;
    });
    const fireOverlayKeys = (hits: ReturnType<ShortcutRegistry["find"]>) =>
        guard(() => {
            const o = overlays.get(hits[0].s);
            if (!o?.ep) return;
            if (o.frame && o.frame.style.zIndex !== String(zTop)) o.frame.style.zIndex = String(++zTop);
            for (const h of hits) o.ep.push("shortcut.fire", { id: h.id });
        });
    if (window === top) watchShortcuts(window, (e) => (shortcuts.size ? shortcuts.find(e) : []), fireOverlayKeys);
    /** overlay shortcuts with `iframes`: keys pressed in the page's iframes too */
    const overlayKeyFrames = new ShortcutWindows((e, only) => shortcuts.find(e, only), fireOverlayKeys);
    const overlayKeyUnfollow = new Map<string, () => void>();
    const unfollowOverlayKey = (s: string, id: string) => {
        overlayKeyUnfollow.get(s + "\n" + id)?.();
        overlayKeyUnfollow.delete(s + "\n" + id);
    };

    /** the bundle's overlays for this page: start new ones, update changed ones in place (code hash), drop the rest */
    function syncOverlays(list: OverlayInfo[], hot: boolean): void {
        if (dead) return;
        lastOverlays = list;
        const want = new Map(list.map((o) => [o.scriptId, o]));
        for (const s of [...overlays.keys()]) if (!want.has(s)) removeOverlay(s, "was disabled or no longer matches this page");
        for (const [s, hash] of [...evicted]) if (want.get(s)?.codeHash !== hash) evicted.delete(s);
        for (const info of list) {
            if (evicted.has(info.scriptId)) continue;
            const old = overlays.get(info.scriptId);
            const sameHost = !!old && !!old.info.fullPage === !!info.fullPage && !!old.info.debuggerSafe === !!info.debuggerSafe;
            if (sameHost && old.info.codeHash === info.codeHash) {
                old.info = info;
                continue;
            }
            // a running frame recompiles in place (its runs reconcile); one still starting starts over
            if (sameHost && old.ep && !old.closed) {
                old.info = info;
                updateOverlay(old);
                continue;
            }
            if (old) removeOverlay(info.scriptId, "reloaded");
            createOverlay(info, hot || !!old);
        }
        l2Holders = overlays.size;
        if (overlays.size) watchNavigation();
    }

    function createOverlay(info: OverlayInfo, now: boolean): void {
        const o: Overlay = { info, url: location.href, nonce: newNonce(), frame: null, ep: null, queue: [], closed: false };
        overlays.set(info.scriptId, o);
        // the frame boots right away, so it's warm by the handlers' `when` (they wait for it inside, see "when" below);
        // a full-page site's opaque frame waits, as it hides the page
        const first = info.fullPage ? PHASES[Math.min(...info.routes.map((r) => PHASES.indexOf(r.when || "document_end")))] || "document_end" : "document_start";
        scheduleDocument(first, () => guard(() => void mountOverlay(o)), now);
    }

    function updateOverlay(o: Overlay): void {
        const s = o.info.scriptId;
        l2call("overlay.init", {}, s).then(
            (init) => {
                if (!o.closed && o.ep && overlays.get(s) === o) o.ep.push("overlay.update", { ...init, phase: phaseNow() });
            },
            (e: any) => scriptLog(s, "error", scriptLogLine(o.info.name, "overlay", `couldn't update: ${e?.message || e}`))
        );
    }

    const paneHost = createToastPaneHost({
        isDead: () => dead,
        ensureHost,
        nextZTop: () => ++zTop,
        getZTop: () => zTop,
        getToastLayer: () => toastLayer,
        getL2: () => l2,
        l2call,
        pageFetch,
        safeSend,
        guard,
        tweakLog,
        scriptLog,
        newNonce,
        phaseNow,
    });

    function toasts(): ToastLayer {
        return (toastLayer ??= createToastLayer({
            root: ensureHost,
            // a click after the service worker stopped reopens the port
            send: (op: any, a: any) => void l2up(op).then((ep) => ep.push(op, a), () => {}),
            pane: (view, slot) => {
                let el: HTMLElement | null = null;
                guard(() => void (el = paneHost.newPane(view, slot)));
                return el;
            },
            paneUpdate: (view) => paneHost.updatePane(view),
            paneRemoved: (key) => paneHost.closePane(key),
            onLayout: () => guard(() => paneHost.syncAllPaneRects()),
            onDrag: (d) => guard(() => paneHost.dragPanes(d)),
            onSlide: (deltas) => guard(() => paneHost.slidePanes(deltas)),
            onMotion: (ms) => guard(() => paneHost.schedulePaneMotion(ms)),
        }));
    }

    function ensureHost(): ShadowRoot {
        if (layer && shadow && layer.isConnected) return shadow;
        if (!layer || !shadow) {
            // in the top layer: above the page's z-indexes, popovers, modal dialogs and fullscreen element
            layer = document.createElement("dialog");
            layer.setAttribute("data-tangitweak", "");
            layer.style.cssText = TOP_LAYER_CSS;
            host = document.createElement("tangitweak-ui");
            shadow = host.attachShadow({ mode: "closed" });
            host.style.cssText = "all:initial!important;display:block!important;position:fixed!important;inset:0!important;width:auto!important;height:auto!important;z-index:2147483647!important;pointer-events:none!important;visibility:visible!important;opacity:1!important;transform:none!important;contain:strict!important";
            layer.appendChild(host);
            // a page that rewrites its <html> drops the host: put it back (its frames reload)
            const back = () => {
                document.documentElement.appendChild(layer!);
                onTop?.raise();
                paneHost.syncAllPaneRects();
            };
            new MutationObserver(() => {
                if (layer && !layer.isConnected && !overlays.size && toastLayer?.keys().length && !dead) back();
                if (layer && !layer.isConnected && overlays.size && !dead) {
                    back();
                    for (const s of [...overlays.keys()]) removeOverlay(s, "reloaded");
                    syncOverlays(lastOverlays, true);
                }
            }).observe(document, { childList: true, subtree: true });
            new MutationObserver((records) => guard(() => noteRemovedFrames(records))).observe(shadow, { childList: true });
        }
        document.documentElement.appendChild(layer);
        if (onTop) onTop.raise();
        else onTop = keepOnTop(layer, () => modals.size > 0);
        return shadow;
    }

    /** ctx.modal: while any overlay wants it, ours is a modal dialog and the page is inert */
    function setModal(s: string, open: boolean): void {
        const was = modals.size > 0;
        if (open) modals.add(s);
        else modals.delete(s);
        if (was !== modals.size > 0) onTop?.raise();
    }

    async function mountOverlay(o: Overlay): Promise<void> {
        if (o.closed || dead || o.frame) return;
        const s = o.info.scriptId;
        try {
            await l2call("overlay.open", { nonce: o.nonce, url: o.url }, s);
        } catch (e: any) {
            const msg = `couldn't start: ${e?.message || e}`;
            scriptLog(s, "error", scriptLogLine(o.info.name, "overlay", msg));
            if (o.info.fullPage) showSiteRecoveryBar(o, msg);
            return;
        }
        if (o.closed || dead) return;
        const frame = document.createElement("iframe");
        o.frame = frame;
        frame.setAttribute("aria-label", `${o.info.name} (TangiTweak)`);
        if (o.info.fullPage) {
            frame.style.cssText = `all:initial;position:fixed;inset:0;width:100%;height:100%;border:0;margin:0;padding:0;background:#ffffff;color-scheme:normal;pointer-events:auto;z-index:${++zTop}`;
            if (o.info.debuggerSafe) {
                try {
                    const hostCode = await l2call("builtin.siteHost", { react: true }, s);
                    if (o.closed || dead) return;
                    const cspNonce = siteConfig?.cspNonce || "";
                    const safeScript = (js: string) => js.replace(/<\/(script)/gi, "<\\/$1");
                    frame.srcdoc =
                        `<!DOCTYPE html><html data-tt-overlay="1" data-tt-site="1"><head><meta charset="utf-8">` +
                        `<style>html,body{margin:0;padding:0;width:100%;height:100%;background:#fff;color-scheme:normal;}</style></head><body>` +
                        `<script nonce="${cspNonce}">window.__ttOverlayNonce=${JSON.stringify(o.nonce)};</script>` +
                        (hostCode.reactJs ? `<script nonce="${cspNonce}">${safeScript(hostCode.reactJs)}</script>` : "") +
                        `<script nonce="${cspNonce}">${safeScript(hostCode.overlayJs)}</script></body></html>`;
                } catch (e: any) {
                    const msg = `couldn't load debugger-safe host: ${e?.message || e}`;
                    scriptLog(s, "error", scriptLogLine(o.info.name, "site", msg));
                    showSiteRecoveryBar(o, msg);
                    return;
                }
            } else {
                frame.src = chrome.runtime.getURL("overlay.html") + "#" + o.nonce;
            }
        } else {
            frame.src = chrome.runtime.getURL("overlay.html") + "#" + o.nonce;
            frame.setAttribute("allowtransparency", "true");
            // same color-scheme inside and out, or Chromium paints the frame opaque
            frame.style.cssText = viewportSurfaceCss(++zTop, "auto", false);
        }
        frame.addEventListener("load", () => guard(() => connectOverlay(o)), { once: true });
        ensureHost().appendChild(frame);
    }

    function connectOverlay(o: Overlay): void {
        if (o.closed || !o.frame?.contentWindow) return;
        const s = o.info.scriptId;
        const { port1, port2 } = new MessageChannel();
        const ep = messagePortEndpoint(port1, { debug: (m) => tweakLog("debug", o.info, `overlay: ${m}`) });
        let proven = false;
        const log = (level: ScriptLogLevel, msg: string) => scriptLog(s, level, msg);
        ep.handle("hello", async ({ nonce }) => {
            if (proven || nonce !== o.nonce) {
                ep.close("refused");
                throw new Error("refused");
            }
            proven = true;
            o.ep = ep;
            if (o.info.fullPage) clearSiteRecoveryBar();
            scriptRan(s, o.info.name, "onOverlay");
            const init = await l2call("overlay.init", {}, s);
            queueMicrotask(() => {
                for (const call of o.queue.splice(0)) ep.push("rpc.call", call);
            });
            return { ...init, phase: phaseNow() };
        });
        const mine = <T>(fn: (a: T, targetS?: string) => any) => (a: T, targetS?: string) => {
            if (proven && !o.closed) return fn(a, targetS);
            throw new Error("refused");
        };
        const ovlTag = (targetS?: string) => (targetS && targetS !== s ? `${s}\u0000${targetS}` : s);
        // the frame's script: its stores (and its imported libraries'), fetches and storage
        ep.on("store.declare", (a, targetS) => proven && l2?.push("store.declare", a, ovlTag(targetS)));
        ep.on("store.set", (a, targetS) => proven && l2?.push("store.set", a, ovlTag(targetS)));
        ep.handle("store.sub", mine((a: ReqOf<"store.sub">, targetS) => l2call("store.sub", a, ovlTag(targetS))));
        ep.handle("fetch", mine((a: ReqOf<"fetch">) => l2call("fetch", { request: a.request, bypass: !!a.bypass }, s)));
        ep.handle("pagefetch", mine((a: ReqOf<"pagefetch">) => pageFetch(s, a.request, !!a.bypass)));
        ep.handle("storage.get", mine((a: ReqOf<"storage.get">) => new Promise((r) => safeSend({ type: "scriptStorageGet", scriptId: s, key: a.key }, (x: any) => r({ value: x?.value })))));
        ep.handle("storage.set", mine((a: ReqOf<"storage.set">) => new Promise((r) => safeSend({ type: "scriptStorageSet", scriptId: s, key: a.key, value: a.value }, () => r({})))));
        ep.handle("param.set", mine((a: ReqOf<"param.set">) => new Promise((r) => safeSend({ type: "scriptParamSet", scriptId: s, key: a.key, value: a.value, lib: a.lib }, () => r({})))));
        ep.on("log", (a) => proven && scriptLog(s, ["debug", "info", "warn", "error"].includes(a?.level) ? a.level : "info", String(a?.msg ?? ""), "overlay"));
        ep.on("rects", (a) => {
            if (proven && !o.info.fullPage && o.frame && Array.isArray(a?.rects)) o.frame.style.clipPath = clipPathFor(normalizeRects(a.rects, window.innerWidth, window.innerHeight));
        });
        if (o.info.fullPage) {
            ep.on("site.title", (a) => {
                if (proven && typeof a?.title === "string") document.title = a.title;
            });
            ep.on("site.favicon", (a) => {
                if (!proven || typeof a?.href !== "string") return;
                let link = document.querySelector<HTMLLinkElement>('link[rel~="icon"]');
                if (!link) {
                    link = document.createElement("link");
                    link.rel = "icon";
                    (document.head || document.documentElement).appendChild(link);
                }
                link.href = a.href;
            });
            ep.on("site.navigate", (a) => {
                if (!proven || typeof a?.to !== "string") return;
                try {
                    const target = new URL(a.to, location.href);
                    const excluded = isExcludedSiteUrl(target.href);
                    if (target.origin !== location.origin || excluded) {
                        if (a.replace) location.replace(target.href);
                        else location.assign(target.href);
                        return;
                    }
                    const rel = target.pathname + target.search + target.hash;
                    if (a.replace) history.replaceState(null, "", rel);
                    else history.pushState(null, "", rel);
                    o.url = location.href;
                    ep.push("nav", { url: location.href });
                } catch {}
            });
            ep.on("site.go", (a) => {
                if (proven && typeof a?.delta === "number" && Number.isFinite(a.delta)) history.go(a.delta);
            });
            ep.on("site.showOriginal", () => {
                if (proven) l2?.push("site.showOriginal", {}, s);
            });
            ep.on("site.error", (a) => {
                if (proven) showSiteRecoveryBar(o, String(a?.message || "startup error"));
            });
            ep.handle("origin.storage", mine((a: ReqOf<"origin.storage">) => handleOriginStorage(a)));
            ep.handle("origin.cookie", mine((a: ReqOf<"origin.cookie">) => handleOriginCookie(a)));
            ep.handle("origin.idb", mine((a: ReqOf<"origin.idb">) => handleOriginIdb(a)));
            ep.handle("origin.blob", mine((a: ReqOf<"origin.blob">) => handleOriginBlob(a)));
        }
        ep.on("focus", () => {
            if (proven && o.frame && o.frame.style.zIndex !== String(zTop)) o.frame.style.zIndex = String(++zTop);
            if (proven && paneHost.hasOpenPanes()) paneHost.notifyPaneOutsideClick(undefined, true);
        });
        ep.on("modal", (a) => {
            if (!proven || o.closed || !o.frame) return;
            setModal(s, a?.open === true);
            if (a?.open !== true) return;
            if (o.frame.style.zIndex !== String(zTop)) o.frame.style.zIndex = String(++zTop);
            o.frame.focus();
        });
        ep.on("shortcut.add", (a) => {
            if (!proven || o.closed || typeof a?.id !== "string" || typeof a.keys !== "string" || a.id.length > 32 || a.keys.length > 64) return;
            let r: ReturnType<ShortcutRegistry["add"]>;
            let frames: ReturnType<typeof shortcutFrames>;
            try {
                frames = shortcutFrames({ iframes: a.iframes ?? undefined }, document);
                r = shortcuts.add(s, a.id, a.keys, a.priority === "after-page" ? "after-page" : "before-page");
            } catch {
                return;
            }
            unfollowOverlayKey(s, a.id);
            const entry = r.entry;
            const remote = (el: HTMLIFrameElement) => keyOffers.watch(el, entry.keys, entry.priority, () => fireOverlayKeys([entry]));
            if (frames && window === top)
                overlayKeyUnfollow.set(
                    s + "\n" + a.id,
                    overlayKeyFrames.follow(document, s, a.id, frames, (e) => scriptLog(s, "error", formatScriptError(o.info.name, e, "ctx.shortcut"), "isolated"), remote)
                );
            // the warning goes to the script that lost the keys
            const nameOf = (x: string) => overlays.get(x)?.info.name ?? x;
            if (r.taken) log("warn", scriptLogLine(o.info.name, "overlay", `shortcut ${a.keys}: "${nameOf(r.taken)}" (earlier in the list) uses these keys too and keeps them`));
            if (r.displaced) scriptLog(r.displaced, "warn", scriptLogLine(nameOf(r.displaced), "overlay", `shortcut ${a.keys}: "${o.info.name}" (earlier in the list) uses these keys too and keeps them`));
        });
        ep.on("shortcut.remove", (a) => {
            if (!proven || typeof a?.id !== "string") return;
            shortcuts.remove(s, a.id);
            unfollowOverlayKey(s, a.id);
        });
        ep.on("rpc.call", (c) => proven && isRpcCall(c) && routeOverlayCall(s, c, (r) => ep.push("rpc.result", r)));
        ep.on("site.up", (m) => proven && !o.closed && relaySiteUp(s, m));
        ep.on("rpc.result", (r) => {
            if (!proven) return;
            const rel = isRpcResult(r) ? isoRelayed.get(r.cid) : undefined;
            if (!rel || rel.s !== s) return;
            isoRelayed.delete(r.cid);
            l2?.push("iso.result", r, s);
        });
        ep.onClose(() => {
            if (o.ep === ep) removeOverlay(s, "closed");
        });
        // not the nonce: the frame has to know it
        o.frame.contentWindow.postMessage({ ttOverlay: true }, "*", [port2]);
        // a frame that never says hello (navigated away, blocked) is dropped
        setTimeout(() => {
            if (!proven && !o.closed) {
                ep.close("no hello");
                const msg = o.info.fullPage ? "the custom site frame didn't start" : "the overlay frame didn't start";
                log("warn", scriptLogLine(o.info.name, o.info.fullPage ? "site" : "overlay", msg));
                if (o.info.fullPage) showSiteRecoveryBar(o, msg);
            }
        }, 15000);
    }

    /** frames we didn't remove ourselves (removeOverlay / closePane marks closed first) */
    function noteRemovedFrames(records: MutationRecord[]): void {
        for (const r of records)
            for (const node of r.removedNodes) {
                for (const [s, o] of overlays)
                    if (o.frame === node && !o.closed) {
                        evicted.set(s, o.info.codeHash);
                        scriptLog(s, "warn", scriptLogLine(o.info.name, "overlay", "the overlay frame was removed by another extension (e.g. a debugger such as Playwriter attaching to this tab): its GUI and shortcuts stopped. Reload the page or change the script to start it again."));
                        removeOverlay(s, "was removed by another extension");
                    }
                paneHost.noteRemovedNode(node);
            }
    }

    function removeOverlay(s: string, why: string): void {
        const o = overlays.get(s);
        if (!o) return;
        overlays.delete(s);
        o.closed = true;
        setModal(s, false);
        shortcuts.removeScript(s);
        for (const k of [...overlayKeyUnfollow.keys()]) if (k.startsWith(s + "\n")) unfollowOverlayKey(s, k.slice(s.length + 1));
        dropOverlaySubs(s);
        o.frame?.remove();
        o.ep?.close(why);
        // the isolated side's queued calls end with the `overlay.closed` below
        o.queue.length = 0;
        for (const [cid, r] of [...isoRelayed])
            if (r.s === s) isoRelayed.delete(cid);
        l2?.push("overlay.closed", {}, s);
        l2Holders = overlays.size;
        if (o.info.fullPage && ![...overlays.values()].some((x) => x.info.fullPage)) {
            syncSiteFouc(null);
        }
    }

    /** isolated code calls script `s`'s overlay (relayed by the background) */
    function callOverlayFromIso(s: string, call: RpcCall): void {
        const o = window === top ? overlays.get(s) : undefined;
        const fail = (message: string) => l2?.push("iso.result", callError(call.cid, message), s);
        if (!o || o.closed) return void fail(NOT_RUNNING);
        if (!o.ep && o.queue.length >= RPC_QUEUE_MAX) return void fail(`${call.fn}(): too many calls waiting for the overlay`);
        isoRelayed.set(call.cid, { s });
        if (o.ep) o.ep.push("rpc.call", call);
        else o.queue.push(call);
    }

    /** the overlay calls isolated code, in a user-script world (through the background) */
    function callIso(s: string, call: RpcCall, reply: (r: RpcResult) => void): void {
        if (isoOff) return reply(callError(call.cid, isoOff));
        const p: { s: string; reply: (r: RpcResult) => void; ep?: Endpoint } = { s, reply };
        isoPending.set(call.cid, p);
        l2up("iso.call").then(
            (ep) => {
                if (isoPending.get(call.cid) !== p) return;
                p.ep = ep;
                ep.push("iso.call", call, s);
            },
            (e: any) => {
                if (isoPending.get(call.cid) !== p) return;
                isoPending.delete(call.cid);
                reply({ cid: call.cid, ok: false, error: { name: "DisconnectedError", message: String(e?.message || e) } });
            }
        );
    }

    /** an overlay's call into one of its script's handles, by the handle's key: onPage (a user-script world), onSite (the hook) */
    function routeOverlayCall(s: string, call: RpcCall, reply: (r: RpcResult) => void): void {
        if (call.h.startsWith("onPage:")) return isoScripts.has(s) ? callIso(s, call, reply) : reply(callError(call.cid, NOT_RUNNING));
        if (call.h.startsWith("onSite:")) return callSite(s, call, reply);
        reply(callError(call.cid, NOT_RUNNING));
    }

    /** a call into the script's onSite code (the hook, L4) */
    function callSite(s: string, call: RpcCall, reply: (r: RpcResult) => void): void {
        if (frameSync.hasPageScript(s)) return callHook(s, call, reply);
        reply(callError(call.cid, NOT_RUNNING));
    }

    /** a call into the script's main-world onPage code (L4) */
    function callHook(s: string, call: RpcCall, reply: (r: RpcResult) => void): void {
        l4Pending.set(call.cid, { s, reply });
        window.postMessage({ source: MAIN_SOURCE, kind: "rpc.call", s, call }, "/");
    }

    /** `tweak.fetch(…, { from: "page" })` and the overlay's `fetch`: this frame fetches, as the page (Firefox: the page's own fetch) */
    async function pageFetch(s: string, request: ReqOf<"pagefetch">["request"], bypass: boolean): Promise<ResOf<"pagefetch">> {
        const [url, init] = fromWireRequest(request, { credentials: "include" });
        const abs = new URL(url, location.href).href;
        if (bypass) await l2call("bypass.add", { tabId: -1, method: (init.method || "GET").toUpperCase(), url: abs }, s);
        const content = (globalThis as any).content;
        const f: typeof fetch = typeof content?.fetch === "function" ? (u, i) => content.fetch(u, i) : fetch;
        const res = await f(abs, init);
        const o = overlays.get(s);
        if (o) scriptRan(s, o.info.name, "pageFetch", abs);
        return toWireResponse(res);
    }

    // ---- in-place navigation (the overlays' ctx.onNavigate and `navigation` routes) ----
    let navWatching = false;
    function watchNavigation(): void {
        if (navWatching) return;
        navWatching = true;
        // without the Navigation API this world can't see history.pushState: the hook nudges (`nav`)
        window.postMessage({ source: MAIN_SOURCE, kind: "watchNav" }, "/");
        watchUrl((url) => {
            if (isExcludedSiteUrl(url)) {
                location.reload();
                return;
            }
            for (const o of overlays.values()) o.ep?.push("nav", { url });
        });
    }

    // the overlays' `when`
    document.addEventListener("DOMContentLoaded", () => {
        for (const o of overlays.values()) o.ep?.push("when", { phase: "document_end" });
    });
    window.addEventListener("load", () => {
        for (const o of overlays.values()) o.ep?.push("when", { phase: "document_idle" });
    });

    chrome.runtime.onMessage.addListener((msg: any, _sender: any, sendResponse: (r: any) => void) => {
        // the background asks whether this frame has a live hook (see pipeline.ts checkMissed)
        if (msg && msg.type === "hookPing") {
            sendResponse({ ok: true });
            return false;
        }
        guard(() => {
            // with an open port the same update arrives as `bundle.update`
            if (msg && msg.type === "bundleUpdate" && !l2) onBundleUpdate();
            // the toast center has a toast for this tab: open the port (it flushes on connect)
            if (msg && msg.type === "toastWake" && window === window.top && !l2 && !dead) openPort();
        });
        return false;
    });

    // initial: inject the hook + register dom handlers
    function injectHook(): void {
        if (document.querySelector("script[data-res-override-hook]")) return;
        // the hook runs as a MAIN-world content script already; this src copy
        // covers a browser that ignores `world: "MAIN"` (it stops when hooked)
        const script = document.createElement("script");
        script.src = chrome.runtime.getURL("hook.js");
        script.setAttribute("data-res-override-hook", "1");
        (document.head || document.documentElement).appendChild(script);
        script.addEventListener("load", () => script.remove());
    }

    async function init(): Promise<void> {
        dlog("debug", "bridge ready", { href: location.href, readyState: document.readyState });
        // tell any invalidated bridge/isolated runtime from before an extension reload to stand down cleanly
        try {
            window.postMessage({ source: MAIN_SOURCE, kind: "bridgeHello", bridgeId }, "/");
        } catch {}
        // let the hook check which onSite units it actually lacks and ask via `units?`
        // (avoids blindly re-pushing all units to revived tabs that already hold them)
        frameSync.primeEarlyBundle(injectHook);
    }

    void init();
})();

/**
 * Shared viewport surface host primitives and toast-pane lifecycle controller.
 *
 * Unifies full-viewport clipped iframe presentation (used by both `onOverlay`
 * frames and `tweak.toastPane` frames) and isolates toast-pane DOM/shadow/RPC
 * management out of `bridge.ts`.
 */
import type { ScriptContext, ScriptLogLevel } from "../shared/scriptLog";
import { scriptLogLine } from "../shared/scriptLog";
import type { ToastLayer } from "./toastLayer";
import type { ToastView } from "../shared/toast";
import { clipPathFor, normalizeRects, type Rect } from "../shared/overlayRects";
import { Endpoint, messagePortEndpoint, type PaneRect, type PaneToast, type ReqOf, type ReqOps, type ResOf } from "../shared/wire";
import type { DocumentWhen } from "../shared/route";

const PANE_MAX = 480;

/** Shared CSS for a full-viewport, transparent, clip-path-masked surface iframe. */
export function viewportSurfaceCss(zIndex: number, pointerEvents: "auto" | "none", hidden = false): string {
    return `all:initial;position:fixed;inset:0;width:100%;height:100%;border:0;margin:0;padding:0;background:transparent;color-scheme:normal;pointer-events:${pointerEvents};${hidden ? "visibility:hidden;" : ""}z-index:${zIndex};clip-path:${clipPathFor([])}`;
}

export interface PaneFrame {
    key: string;
    s: string;
    view: ToastView;
    slot: HTMLElement;
    el: HTMLElement;
    frame: HTMLIFrameElement | null;
    host: HTMLElement | null;
    rects: Rect[];
    lastRect: string;
    lastOrigin: string;
    lastClip: string;
    dragging: boolean;
    nonce: string;
    ep: Endpoint | null;
    granted: boolean;
    expect: boolean;
    loads: number;
    reloads: number;
    closed: boolean;
}

export interface ToastPaneHostDeps {
    isDead: () => boolean;
    ensureHost: () => ShadowRoot;
    nextZTop: () => number;
    getZTop: () => number;
    getToastLayer: () => ToastLayer | null;
    getL2: () => Endpoint | null;
    l2call: <K extends ReqOps>(op: K, a: ReqOf<K>, s: string) => Promise<ResOf<K>>;
    pageFetch: (s: string, request: any, bypass: boolean) => Promise<any>;
    safeSend: (msg: any, onResp?: (resp: any) => void) => void;
    guard: (fn: () => void) => void;
    tweakLog: (level: ScriptLogLevel, tweak: { name: string; scriptId: string }, msg: string) => void;
    scriptLog: (scriptId: string | null, level: ScriptLogLevel, msg: string, ctx?: ScriptContext) => void;
    newNonce: () => string;
    phaseNow: () => DocumentWhen;
}

export interface ToastPaneHost {
    setShadowPanes: (enabled: boolean) => void;
    newPane: (view: ToastView, slot: HTMLElement) => HTMLElement | null;
    updatePane: (view: ToastView) => void;
    closePane: (key: string) => void;
    syncAllPaneRects: () => void;
    dragPanes: (drag: { keys: string[]; dx: number; dy: number } | null) => void;
    slidePanes: (deltas: Record<string, { dx: number; dy: number }>) => void;
    schedulePaneMotion: (ms?: number) => void;
    notifyPaneOutsideClick: (exceptKey?: string, includeShadow?: boolean) => void;
    forwardStoreOp: (op: "store.patch" | "store.reject" | "store.drop", a: any, ovlId: string, storeId: string) => void;
    handleRelay: (a: any) => void;
    regrantAll: (ep: Endpoint) => void;
    failShadowPanesOnDisconnect: () => void;
    noteRemovedNode: (node: Node) => void;
    hasOpenPanes: () => boolean;
    dispose: () => void;
}

const paneToastOf = (v: ToastView): PaneToast => ({
    id: v.id,
    data: v.data,
    ...(v.title !== undefined ? { title: v.title } : {}),
    ...(v.message !== undefined ? { message: v.message } : {}),
    kind: v.kind,
});

export function createToastPaneHost(deps: ToastPaneHostDeps): ToastPaneHost {
    const {
        isDead, ensureHost, nextZTop, getZTop, getToastLayer, getL2, l2call, pageFetch,
        safeSend, guard, tweakLog, scriptLog, newNonce, phaseNow,
    } = deps;

    const paneFrames = new Map<string, PaneFrame>();
    const paneRelays = new Map<string, Endpoint>();
    let paneMotionUntil = 0;
    let paneMotionRaf = 0;
    let paneRO: ResizeObserver | null = null;
    let paneBeat: ReturnType<typeof setInterval> | null = null;
    let shadowSlotZ = 0;
    let shadowPanes = false;

    const hasIframePane = (): boolean => {
        for (const p of paneFrames.values()) if (p.frame && !p.closed) return true;
        return false;
    };

    function paneAnchorOf(p: PaneFrame): { rect: PaneRect; clip: Rect | null; opacity: string } {
        const layerEl = p.slot.closest<HTMLElement>(".layer");
        const stackEl = p.slot.parentElement;
        if (!p.el.isConnected || !p.slot.isConnected || layerEl?.hidden) {
            return { rect: { x: 0, y: 0, width: 0, height: 0, visible: false }, clip: null, opacity: "1" };
        }
        const r = p.el.getBoundingClientRect();
        if (r.width <= 0) {
            return { rect: { x: 0, y: 0, width: 0, height: 0, visible: false }, clip: null, opacity: "1" };
        }
        let clip: Rect | null = r.height > 0 ? [r.left, r.top, r.width, r.height] : null;
        if (stackEl?.classList.contains("open")) {
            const sr = stackEl.getBoundingClientRect();
            const base = clip ?? [r.left, r.top, r.width, Math.max(1, r.height)];
            const x0 = Math.max(base[0], sr.left);
            const y0 = Math.max(base[1], sr.top);
            const x1 = Math.min(base[0] + base[2], sr.right);
            const y1 = Math.min(base[1] + base[3], sr.bottom);
            if (x1 <= x0 || y1 <= y0) {
                return { rect: { x: r.left, y: r.top, width: r.width, height: r.height, visible: false }, clip: null, opacity: "1" };
            }
            clip = r.height > 0 ? [x0, y0, x1 - x0, y1 - y0] : null;
        }
        const opacity = stackEl?.classList.contains("dragging") ? "0.6" : getComputedStyle(p.slot).opacity || "1";
        return { rect: { x: r.left, y: r.top, width: r.width, height: r.height, visible: true }, clip, opacity };
    }

    function applyPaneClip(p: PaneFrame, visible: boolean, clip: Rect | null, opacity: string): void {
        if (!p.frame) return;
        if (!visible || !p.ep) {
            p.frame.style.visibility = "hidden";
            p.frame.style.pointerEvents = "none";
            const empty = clipPathFor([]);
            if (p.lastClip !== empty) {
                p.lastClip = empty;
                p.frame.style.clipPath = empty;
            }
            if (!visible) getToastLayer()?.paneHover(p.key, false);
            return;
        }
        p.frame.style.visibility = "visible";
        p.frame.style.pointerEvents = p.dragging ? "none" : "auto";
        p.frame.style.opacity = p.dragging ? "0.6" : opacity;
        const all = clip ? (p.rects.length ? [clip, ...p.rects] : [clip]) : p.rects;
        const nextClip = clipPathFor(normalizeRects(all, window.innerWidth, window.innerHeight));
        if (p.lastClip !== nextClip) {
            p.lastClip = nextClip;
            p.frame.style.clipPath = nextClip;
        }
    }

    function syncPaneRect(p: PaneFrame): void {
        if (!p.frame || p.closed || p.dragging) return;
        const { rect, clip, opacity } = paneAnchorOf(p);
        const origin = `${rect.x},${rect.y}`;
        if (origin !== p.lastOrigin) {
            p.lastOrigin = origin;
            p.rects = [];
        }
        applyPaneClip(p, rect.visible, clip, opacity);
        if (!p.ep) return;
        const key = JSON.stringify(rect);
        if (key === p.lastRect) return;
        p.lastRect = key;
        p.ep.push("pane.rect", { rect });
    }

    function syncAllPaneRects(): void {
        for (const p of paneFrames.values()) if (p.frame && !p.closed && !p.dragging) syncPaneRect(p);
    }

    function dragPanes(drag: { keys: string[]; dx: number; dy: number } | null): void {
        if (!drag) {
            for (const p of paneFrames.values()) {
                if (!p.dragging) continue;
                p.dragging = false;
                if (!p.frame || p.closed) continue;
                p.frame.style.transition = "";
                p.frame.style.translate = "";
                if (p.frame.style.visibility === "visible") {
                    p.frame.style.opacity = "1";
                    p.frame.style.pointerEvents = "auto";
                }
            }
            return;
        }
        const set = new Set(drag.keys);
        const t = `${drag.dx}px ${drag.dy}px`;
        for (const p of paneFrames.values()) {
            if (!p.frame || p.closed || !set.has(p.key)) continue;
            if (!p.dragging) {
                p.dragging = true;
                p.frame.style.transition = "none";
                p.frame.style.pointerEvents = "none";
                p.frame.style.opacity = "0.6";
                getToastLayer()?.paneHover(p.key, false);
            }
            p.frame.style.translate = t;
        }
    }

    function slidePanes(deltas: Record<string, { dx: number; dy: number }>): void {
        const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
        for (const [key, { dx, dy }] of Object.entries(deltas)) {
            const p = paneFrames.get(key);
            if (!p?.frame || p.closed || p.dragging) continue;
            if (reduced) {
                p.frame.style.transition = "";
                p.frame.style.translate = "";
                continue;
            }
            p.frame.style.transition = "none";
            p.frame.style.translate = `${dx}px ${dy}px`;
            void p.frame.offsetWidth;
            p.frame.style.transition = "translate .2s ease-out";
            p.frame.style.translate = "";
        }
    }

    function schedulePaneMotion(ms = 260): void {
        if (isDead() || !hasIframePane()) return;
        paneMotionUntil = Math.max(paneMotionUntil, performance.now() + ms);
        if (paneMotionRaf) return;
        const step = () => {
            paneMotionRaf = 0;
            if (isDead() || !hasIframePane()) return;
            syncAllPaneRects();
            if (performance.now() < paneMotionUntil) paneMotionRaf = requestAnimationFrame(step);
        };
        paneMotionRaf = requestAnimationFrame(step);
    }

    function notifyPaneOutsideClick(exceptKey?: string, includeShadow = false): void {
        for (const p of paneFrames.values()) {
            if (p.closed || (!includeShadow && !p.frame) || !p.ep || p.key === exceptKey) continue;
            p.ep.push("pane.outsideClick", {});
        }
    }

    if (window === top) {
        window.addEventListener(
            "pointerdown",
            () => {
                if (!isDead() && paneFrames.size) notifyPaneOutsideClick();
            },
            true
        );
        window.addEventListener("blur", () => {
            if (!isDead() && paneFrames.size && document.activeElement?.tagName === "IFRAME") notifyPaneOutsideClick();
        });
    }

    function failPane(p: PaneFrame, why: string, hint = ""): void {
        if (p.closed) return;
        scriptLog(p.s, "warn", scriptLogLine(p.view.source, "toast pane", `"${p.view.pane}" ${why}; showing the default toast.${hint ? " " + hint : ""}`));
        const toastLayer = getToastLayer();
        if (toastLayer) toastLayer.paneFailed(p.key);
        else closePane(p.key);
    }

    function closePane(key: string): void {
        const p = paneFrames.get(key);
        if (!p) return;
        paneFrames.delete(key);
        p.closed = true;
        paneRO?.unobserve(p.el);
        if (p.host) p.ep?.push("pane.stop", {});
        p.ep?.close("the toast closed");
        p.ep = null;
        paneRelays.get(p.nonce)?.close("the toast closed");
        p.frame?.remove();
        p.host?.remove();
        if (p.granted) getL2()?.push("pane.closed", {}, p.s);
        p.granted = false;
    }

    function wirePane(p: PaneFrame, ep: Endpoint, nonce: string): void {
        const s = p.s;
        let proven = false;
        const live = () => proven && !p.closed && p.ep === ep;
        ep.handle("hello", async (a) => {
            if (proven || a?.nonce !== nonce || p.closed || p.host?.hasAttribute("data-tt-pane")) {
                ep.close("refused");
                throw new Error("refused");
            }
            proven = true;
            p.ep = ep;
            p.reloads = 0;
            if (p.host) {
                p.el.appendChild(p.host);
                p.host.style.display = "block";
            }
            const init = await l2call("pane.init", {}, s);
            if (p.closed || p.ep !== ep) throw new Error("closed");
            const anchor = p.frame ? paneAnchorOf(p) : null;
            if (anchor) {
                p.lastRect = JSON.stringify(anchor.rect);
                p.lastOrigin = `${anchor.rect.x},${anchor.rect.y}`;
                applyPaneClip(p, anchor.rect.visible, anchor.clip, anchor.opacity);
                queueMicrotask(() => guard(() => syncPaneRect(p)));
            }
            return { ...init, phase: phaseNow(), pane: { name: p.view.pane!, toast: paneToastOf(p.view), ...(anchor ? { rect: anchor.rect } : {}) } };
        });
        const mine = <T>(fn: (a: T, targetS?: string) => any) => (a: T, targetS?: string) => {
            if (live()) return fn(a, targetS);
            throw new Error("refused");
        };
        const tag = (targetS?: string) => (targetS && targetS !== s ? `${s}\u0000${targetS}` : s);
        ep.on("store.declare", (a, targetS) => live() && getL2()?.push("store.declare", a, tag(targetS)));
        ep.on("store.set", (a, targetS) => live() && getL2()?.push("store.set", a, tag(targetS)));
        ep.handle("store.sub", mine((a: ReqOf<"store.sub">, targetS) => l2call("store.sub", a, tag(targetS))));
        ep.handle("fetch", mine((a: ReqOf<"fetch">) => l2call("fetch", { request: a.request, bypass: !!a.bypass }, s)));
        ep.handle("pagefetch", mine((a: ReqOf<"pagefetch">) => pageFetch(s, a.request, !!a.bypass)));
        ep.handle("storage.get", mine((a: ReqOf<"storage.get">) => new Promise((r) => safeSend({ type: "scriptStorageGet", scriptId: s, key: a.key }, (x: any) => r({ value: x?.value })))));
        ep.handle("storage.set", mine((a: ReqOf<"storage.set">) => new Promise((r) => safeSend({ type: "scriptStorageSet", scriptId: s, key: a.key, value: a.value }, () => r({})))));
        ep.handle("param.set", mine((a: ReqOf<"param.set">) => new Promise((r) => safeSend({ type: "scriptParamSet", scriptId: s, key: a.key, value: a.value, lib: a.lib }, () => r({})))));
        ep.handle("toast", mine((a: ReqOf<"toast">) => l2call("toast", a, s)));
        if (p.host) ep.handle("builtin.react", mine(() => new Promise<string>((resolve, reject) => safeSend({ type: "getBuiltinReact" }, (r: any) => (typeof r?.src === "string" ? resolve(r.src) : reject(new Error(r?.error || "no answer from the extension")))))));
        ep.on("log", (a) => live() && scriptLog(s, ["debug", "info", "warn", "error"].includes(a?.level) ? a.level : "info", String(a?.msg ?? ""), "overlay"));
        ep.on("pane.action", (a) => live() && typeof a?.actionId === "string" && a.actionId.length <= 64 && getToastLayer()?.paneAction(p.key, a.actionId, a.value));
        ep.on("pane.close", () => live() && getToastLayer()?.paneClose(p.key));
        ep.on("pane.keepOpen", () => live() && getToastLayer()?.paneKeepOpen(p.key));
        ep.on("pane.size", (a) => {
            if (live() && p.frame && typeof a?.height === "number" && isFinite(a.height)) {
                const next = `${Math.min(PANE_MAX, Math.max(0, Math.ceil(a.height)))}px`;
                if (p.el.style.height !== next) {
                    p.el.style.height = next;
                    syncAllPaneRects();
                }
            }
        });
        if (p.frame) {
            ep.on("rects", (a) => {
                if (!live() || !Array.isArray(a?.rects)) return;
                p.rects = a.rects;
                if (p.dragging) return;
                const { rect, clip, opacity } = paneAnchorOf(p);
                applyPaneClip(p, rect.visible, clip, opacity);
            });
            ep.on("focus", () => {
                if (!live() || !p.frame) return;
                if (p.frame.style.zIndex !== String(getZTop())) p.frame.style.zIndex = String(nextZTop());
                notifyPaneOutsideClick(p.key, true);
            });
        }
        ep.on("pane.failed", (a) => live() && failPane(p, String(a?.why ?? "it failed").slice(0, 300)));
        ep.onClose(() => {
            if (p.ep === ep) p.ep = null;
            if (p.host && proven && !p.closed) failPane(p, "stopped");
        });
        setTimeout(() => {
            if (!proven && !p.closed && p.nonce === nonce) {
                ep.close("no hello");
                failPane(p, p.frame ? "its frame didn't start" : "didn't start");
            }
        }, 15000);
    }

    async function startShadowPane(p: PaneFrame): Promise<void> {
        const host = p.host!;
        const nonce = p.nonce;
        const debug = (m: string) => tweakLog("debug", { name: p.view.source, scriptId: p.s }, `toast pane: ${m}`);
        host.setAttribute("data-tt-pane", newNonce());
        document.documentElement.appendChild(host);
        const relay = new Endpoint((msg) => getL2()?.push("pane.relay", { nonce, msg }, p.s), { debug });
        paneRelays.set(nonce, relay);
        relay.onClose(() => {
            if (paneRelays.get(nonce) !== relay) return;
            paneRelays.delete(nonce);
            getL2()?.push("pane.relay", { nonce, closed: true }, p.s);
        });
        wirePane(p, relay, nonce);
        paneBeat ??= setInterval(() => {
            const r = [...paneFrames.values()].filter((x) => x.host && paneRelays.has(x.nonce));
            if (!r.length) {
                clearInterval(paneBeat!);
                paneBeat = null;
            }
            for (const x of r) getL2()?.push("pane.relay", { nonce: x.nonce }, x.s);
        }, 20000);
        await l2call("pane.shadow", { nonce, token: host.getAttribute("data-tt-pane")! }, p.s);
    }

    function openPane(p: PaneFrame): void {
        p.nonce = newNonce();
        l2call("pane.open", { nonce: p.nonce, url: location.href }, p.s).then(
            () => {
                if (p.closed) return void getL2()?.push("pane.closed", {}, p.s);
                p.granted = true;
                if (p.host) return void startShadowPane(p).catch((e: any) => failPane(p, `couldn't start: ${e?.message || e}`));
                p.expect = true;
                p.frame!.src = chrome.runtime.getURL("overlay.html") + (p.loads ? `?${p.loads}` : "") + "#" + p.nonce;
                p.loads++;
            },
            (e: any) => failPane(p, `couldn't start: ${e?.message || e}`)
        );
    }

    function connectPane(p: PaneFrame): void {
        const win = p.frame?.contentWindow;
        if (p.closed || !win) return;
        const { port1, port2 } = new MessageChannel();
        const ep = messagePortEndpoint(port1, { debug: (m) => tweakLog("debug", { name: p.view.source, scriptId: p.s }, `toast pane: ${m}`) });
        wirePane(p, ep, p.nonce);
        win.postMessage({ ttOverlay: true }, "*", [port2]);
    }

    function paneLoaded(p: PaneFrame): void {
        if (p.closed || !p.frame?.getAttribute("src")) return;
        if (!p.expect) {
            if (++p.reloads > 3) return failPane(p, "its frame kept reloading");
            p.ep?.close("reloaded");
            p.ep = null;
            if (p.granted) getL2()?.push("pane.closed", {}, p.s);
            p.granted = false;
            return openPane(p);
        }
        p.expect = false;
        connectPane(p);
    }

    function newPane(view: ToastView, slot: HTMLElement): HTMLElement | null {
        const cut = view.key.indexOf(":");
        if (cut <= 0 || !view.pane) return null;
        closePane(view.key);
        const label = `${view.title ?? view.pane} (from ${view.source})`;
        const base = {
            key: view.key,
            s: view.key.slice(0, cut),
            view,
            slot,
            rects: [] as Rect[],
            lastRect: "",
            lastOrigin: "",
            lastClip: clipPathFor([]),
            dragging: false,
            nonce: "",
            ep: null,
            granted: false,
            expect: false,
            loads: 0,
            reloads: 0,
            closed: false,
        };
        if (shadowPanes) {
            slot.classList.add("shadow-pane");
            const box = document.createElement("div");
            box.setAttribute("role", "group");
            box.setAttribute("aria-label", label);
            box.dataset.ttShadowPane = "1";
            box.style.cssText = "display:block;width:100%;margin:0;padding:0";
            box.addEventListener("pointerdown", () => { slot.style.zIndex = String(++shadowSlotZ); }, true);
            const host = document.createElement("tangitweak-pane");
            host.style.cssText = "all:initial;display:none";
            const p: PaneFrame = { ...base, el: box, frame: null, host };
            paneFrames.set(view.key, p);
            openPane(p);
            return box;
        }
        const spacer = document.createElement("div");
        spacer.setAttribute("role", "group");
        spacer.setAttribute("aria-label", label);
        spacer.style.cssText = "display:block;width:100%;height:48px;margin:0;padding:0";
        const frame = document.createElement("iframe");
        frame.setAttribute("allowtransparency", "true");
        frame.setAttribute("aria-label", label);
        frame.style.cssText = viewportSurfaceCss(nextZTop(), "none", true);
        ensureHost().appendChild(frame);
        const p: PaneFrame = { ...base, el: spacer, frame, host: null };
        paneFrames.set(view.key, p);
        frame.addEventListener("load", () => guard(() => paneLoaded(p)));
        frame.addEventListener("pointerenter", () => guard(() => !p.closed && getToastLayer()?.paneHover(p.key, true)));
        frame.addEventListener("pointerleave", () => guard(() => !p.closed && getToastLayer()?.paneHover(p.key, false)));
        if (typeof ResizeObserver === "function") {
            paneRO ??= new ResizeObserver(() => guard(() => syncAllPaneRects()));
            paneRO.observe(spacer);
        }
        openPane(p);
        return spacer;
    }

    return {
        setShadowPanes(enabled: boolean) {
            shadowPanes = enabled;
        },
        newPane,
        updatePane(view: ToastView) {
            const p = paneFrames.get(view.key);
            if (!p) return;
            p.view = view;
            p.ep?.push("pane.update", { toast: paneToastOf(view) });
        },
        closePane,
        syncAllPaneRects,
        dragPanes,
        slidePanes,
        schedulePaneMotion,
        notifyPaneOutsideClick,
        forwardStoreOp(op, a, ovlId, storeId) {
            for (const p of paneFrames.values()) if (p.s === ovlId) p.ep?.push(op, a, storeId);
        },
        handleRelay(a: any) {
            const r = typeof a?.nonce === "string" ? paneRelays.get(a.nonce) : undefined;
            if (!r) return;
            if (a.closed) r.close("the pane's world went");
            else if (a.msg) r.receive(a.msg);
        },
        regrantAll(ep: Endpoint) {
            for (const p of paneFrames.values())
                if (p.ep)
                    ep.call("pane.open", { nonce: newNonce(), url: location.href }, p.s).then(
                        () => p.ep?.push("store.resync", {}),
                        (e: any) => tweakLog("warn", { name: p.view.source, scriptId: p.s }, `toast pane no longer granted: ${e?.message || e}`)
                    );
        },
        failShadowPanesOnDisconnect() {
            for (const p of [...paneFrames.values()]) if (p.host) failPane(p, "lost its link to the extension");
        },
        noteRemovedNode(node: Node) {
            for (const p of [...paneFrames.values()])
                if (p.frame === node && !p.closed)
                    failPane(p, "its frame was removed by another extension (a debugger such as Playwriter does this when it attaches to the tab)", 'Turn on "Debugger-friendly overlays" in Settings to draw panes in the page.');
        },
        hasOpenPanes() {
            return paneFrames.size > 0;
        },
        dispose() {
            for (const k of [...paneFrames.keys()]) closePane(k);
            if (paneMotionRaf) cancelAnimationFrame(paneMotionRaf);
            paneMotionRaf = 0;
            if (paneBeat) {
                clearInterval(paneBeat);
                paneBeat = null;
            }
        },
    };
}

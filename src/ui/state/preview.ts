/**
 * The Editor's Preview tab: one script's overlay (tweak.onOverlay) in an
 * `overlay.html` frame over a checkerboard "page", as if on a URL the
 * user picks. This module is the frame's host — what a page's bridge is
 * to a page's overlay (hook/bridge.ts) — over L5: a `tt-preview` port to
 * the background (overlayLinks.ts), the same grant as a page's overlay,
 * so its stores are real replicas and a switch in the preview changes
 * live interception. There's no page: page fetches run from the
 * background (counted for the toolbar's badge) and calls to onPage code
 * fail. It reloads when the script (or what it imports) changes.
 *
 * Preview › Toasts shows one of the script's `tweak.toastPane` panes the
 * same way, in a full-page frame anchored to the toast card with `clip-path`,
 * drawn with the pane's `sample` data so popups can overflow the card.
 */
import { SiteStoreHost, SITE_UP_KINDS } from "../../shared/siteStoreHost";
import { shippedLibIds } from "../../shared/scriptImports";
import { proxy } from "valtio";
import { messagePortEndpoint, portEndpoint, type Endpoint, type PaneRect, type ReqOf } from "../../shared/wire";
import { clipPathFor, normalizeRects, type Rect } from "../../shared/overlayRects";
import { isRpcCall, NO_PAGE_IN_PREVIEW } from "../../shared/rpc";
import { dlogLevel } from "../../shared/debugLog";
import { persistedProxy } from "./persist";

export const PREVIEW_PORT = "tt-preview";

/** the "page" sizes: fit = the panel's */
export const VIEWPORTS = ["fit", "1280×800", "1024×768", "390×844"] as const;

export type PreviewMode = "overlay" | "toasts";

/** the URL and pane per script, the viewport and the mode (localStorage) */
export const previewPrefs = persistedProxy<{ urls?: Record<string, string>; viewport?: string; mode?: PreviewMode; panes?: Record<string, string> }>("resPreview");

/** the tallest a pane gets, as in a page's toasts */
const PANE_MAX_HEIGHT = 480;

export type PreviewStatus = "idle" | "loading" | "ready" | "error";

export const preview = proxy({
    /** the previewed script (null: none — the open file isn't a script) */
    scriptId: null as string | null,
    status: "idle" as PreviewStatus,
    /** why there's no preview (status "error") */
    message: "",
    name: "",
    /** what `ctx.url` is in the preview */
    url: "",
    /** the script's overlay handlers, and how many match `url` */
    handlers: 0,
    matching: 0,
    /** page fetches the overlay made, which ran from the background instead */
    bgFetches: 0,
    /** the frame's one-time nonce ("": no frame) */
    nonce: "",
    /** bumped to make a new frame */
    frameKey: 0,
    /** Toasts mode: the script's panes, the one shown and its height */
    panes: [] as string[],
    pane: "",
    paneHeight: 0,
    /** Toasts mode: CSS clip-path for the full-page pane iframe */
    paneClip: "",
    /** Toasts mode: why the pane can't draw ("" while it can) */
    paneFailed: "",
});

const modeOf = (): PreviewMode => previewPrefs.mode ?? "overlay";

const RETRY_MIN_MS = 500;
const RETRY_MAX_MS = 5000;

let connect: () => Endpoint = () => portEndpoint(chrome.runtime.connect({ name: PREVIEW_PORT }), { batchMs: 16, debug: (m) => dlogLevel("wire", "debug", `preview: ${m}`) });
let l5: Endpoint | null = null;
let frame: Endpoint | null = null;
let frameProven = false;
let codeHash = "";
/** Toasts mode: pane runs have no code hash, so the code itself */
let paneCode = "";
let paneRect: PaneRect | null = null;
let panePage = { w: 0, h: 0 };
let paneRects: Rect[] = [];
let lastPaneRect = "";
let lastPaneOrigin = "";
let previewLibs = new Set<string>();
/** the latest `reloadPreview` (an older one's answer is dropped) */
let gen = 0;
let retryMs = RETRY_MIN_MS;
let retryTimer: ReturnType<typeof setTimeout> | undefined;

const newNonce = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

/** how the host reaches the background (tests: one side of an endpointPair) */
export function setPreviewConnect(fn: () => Endpoint): void {
    connect = fn;
}

function link(): Endpoint {
    if (l5 && !l5.closed) return l5;
    const ep = connect();
    l5 = ep;
    const ownStore = (id: string | undefined): id is string => !!id && (id === preview.scriptId || previewLibs.has(id));
    ep.on("store.patch", (a, s) => ownStore(s) && frame?.push("store.patch", a, s));
    ep.on("store.reject", (a, s) => ownStore(s) && frame?.push("store.reject", a, s));
    ep.on("store.drop", (a, s) => ownStore(s) && frame?.push("store.drop", a, s));
    ep.on("bundle.update", () => void scriptsChanged());
    ep.onClose(() => {
        if (l5 !== ep) return;
        l5 = null;
        closeFrame("the Editor's link went away");
        if (!preview.scriptId) return;
        // the background restarted (MV3 service worker): open again
        preview.status = "loading";
        clearTimeout(retryTimer);
        retryTimer = setTimeout(() => void reloadPreview(), retryMs);
        retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
    });
    return ep;
}

function updatePaneClip(): void {
    if (modeOf() !== "toasts" || !paneRect || panePage.w <= 0 || panePage.h <= 0) {
        preview.paneClip = "";
        return;
    }
    if (!paneRect.visible || preview.paneFailed) {
        preview.paneClip = clipPathFor([]);
        return;
    }
    const base: Rect[] = paneRect.height > 0 ? [[paneRect.x, paneRect.y, paneRect.width, paneRect.height]] : [];
    const all = paneRects.length ? [...base, ...paneRects] : base;
    preview.paneClip = clipPathFor(normalizeRects(all, panePage.w, panePage.h));
}

/** Toasts mode: sync the toast spacer's box relative to `.preview-page`. */
export function setPreviewPaneRect(rect: PaneRect, pageWidth: number, pageHeight: number): void {
    paneRect = rect;
    panePage = { w: pageWidth, h: pageHeight };
    const origin = `${rect.x},${rect.y}`;
    if (origin !== lastPaneOrigin) {
        lastPaneOrigin = origin;
        paneRects = [];
    }
    updatePaneClip();
    if (!frame || frame.closed || !frameProven || modeOf() !== "toasts") return;
    const key = JSON.stringify(rect);
    if (key === lastPaneRect) return;
    lastPaneRect = key;
    frame.push("pane.rect", { rect });
}

/** Toasts mode: pointerdown on `.preview-page` outside the pane iframe. */
export function notifyPreviewOutsideClick(): void {
    if (modeOf() === "toasts" && frame && !frame.closed && frameProven) frame.push("pane.outsideClick", {});
}

function closeFrame(why: string): void {
    frame?.close(why);
    frame = null;
    frameProven = false;
    paneRects = [];
    lastPaneRect = "";
    lastPaneOrigin = "";
    previewLibs = new Set();
    preview.nonce = "";
    preview.paneClip = "";
}

/** preview this script (null: none) */
export function showPreview(s: string | null): void {
    if (s === preview.scriptId && preview.status !== "idle") return;
    preview.scriptId = s;
    if (s) void reloadPreview();
    else stopPreview();
}

/** the tab closed: drop the frame and the link */
export function stopPreview(): void {
    gen++;
    clearTimeout(retryTimer);
    closeFrame("the preview closed");
    const ep = l5;
    l5 = null;
    ep?.close("the preview closed");
    Object.assign(preview, { scriptId: null, status: "idle", message: "", bgFetches: 0 });
}

/** a new frame for the previewed script (at its URL) */
export async function reloadPreview(): Promise<void> {
    const s = preview.scriptId;
    if (!s) return;
    const my = ++gen;
    clearTimeout(retryTimer);
    closeFrame("reloaded");
    Object.assign(preview, { status: "loading", message: "", bgFetches: 0, paneHeight: 0, paneFailed: "" });
    const nonce = newNonce();
    let ep: Endpoint | undefined;
    try {
        ep = link();
        let pane: string | undefined;
        if (modeOf() === "toasts") {
            const { panes } = await ep.call("preview.panes", {}, s);
            if (my !== gen) return;
            const want = previewPrefs.panes?.[s];
            pane = want && panes.includes(want) ? want : panes[0];
            Object.assign(preview, { panes, pane: pane ?? "" });
            if (pane === undefined) throw new Error("This script has no tweak.toastPane. Add one to draw its toasts yourself.");
        }
        const r = await ep.call("preview.open", { nonce, url: pane === undefined ? (previewPrefs.urls?.[s] ?? "") : "", ...(pane !== undefined ? { pane } : {}) }, s);
        if (my !== gen) return;
        retryMs = RETRY_MIN_MS;
        Object.assign(preview, { name: r.name, url: r.url, handlers: r.handlers, matching: r.matching, nonce, frameKey: preview.frameKey + 1 });
    } catch (e: any) {
        // a link that closed tries again by itself
        if (my !== gen || ep?.closed) return;
        Object.assign(preview, { status: "error", message: String(e?.message ?? e).replace(/^preview\.(open|panes): /, "") });
    }
}

/** Overlay or Toasts */
export function setPreviewMode(mode: PreviewMode): void {
    if (mode === modeOf()) return;
    previewPrefs.mode = mode;
    Object.assign(preview, { panes: [], pane: "" });
    void reloadPreview();
}

/** Toasts mode: show this pane */
export function setPreviewPane(name: string): void {
    const s = preview.scriptId;
    if (!s || name === preview.pane) return;
    previewPrefs.panes = { ...(previewPrefs.panes ?? {}), [s]: name };
    void reloadPreview();
}

/** the URL the overlay sees ("": its routes' first) */
export function setPreviewUrl(url: string): void {
    const s = preview.scriptId;
    if (!s) return;
    url = url.trim();
    if (url === preview.url || (!url && !previewPrefs.urls?.[s])) return;
    const urls = { ...(previewPrefs.urls ?? {}) };
    if (url) urls[s] = url;
    else delete urls[s];
    previewPrefs.urls = urls;
    void reloadPreview();
}

/** scripts changed: reload when this one's overlay did (code, params, imports) or it couldn't run */
async function scriptsChanged(): Promise<void> {
    const s = preview.scriptId;
    if (!s || !l5) return;
    if (preview.status !== "ready") return void reloadPreview();
    const my = gen;
    if (modeOf() === "toasts") {
        // a pane frame starts over (its sample, its size)
        const init = await l5.call("overlay.init", {}, s).catch(() => null);
        if (my === gen && init?.code !== paneCode) void reloadPreview();
        return;
    }
    const init = await l5.call("overlay.init", {}, s).catch(() => null);
    if (my !== gen || init?.codeHash === codeHash) return;
    // a running frame recompiles in place
    if (!init || !frame || frame.closed) return void reloadPreview();
    codeHash = init.codeHash;
    previewLibs = new Set(shippedLibIds(init.libs ?? []));
    frame.push("overlay.update", { ...init, phase: "document_idle" });
}

/** the frame loaded: hand it a port; it proves itself with the nonce */
export function attachFrame(win: Window | null | undefined): void {
    const s = preview.scriptId;
    const nonce = preview.nonce;
    const up = l5;
    if (!win || !s || !nonce || !up || up.closed) return;
    frame?.close("reloaded");
    const { port1, port2 } = new MessageChannel();
    const ep = messagePortEndpoint(port1, { debug: (m) => dlogLevel("wire", "debug", `preview frame: ${m}`) });
    frame = ep;
    let proven = false;
    const mine =
        <A, R>(fn: (a: A, targetS?: string) => R) =>
        (a: A, targetS?: string): R => {
            if (proven && frame === ep) return fn(a, targetS);
            throw new Error("refused");
        };
    ep.handle("hello", async (a) => {
        if (proven || a?.nonce !== nonce) {
            ep.close("refused");
            throw new Error("refused");
        }
        proven = true;
        if (frame === ep) frameProven = true;
        const init = await up.call("overlay.init", {}, s);
        codeHash = init.codeHash;
        paneCode = init.code;
        previewLibs = new Set(shippedLibIds(init.libs ?? []));
        if (frame === ep) preview.status = "ready";
        const pane = init.pane && paneRect ? { ...init.pane, rect: paneRect } : init.pane;
        if (pane && paneRect) lastPaneRect = JSON.stringify(paneRect);
        updatePaneClip();
        // there's no page to wait for
        return { ...init, ...(pane ? { pane } : {}), phase: "document_idle" as const };
    });
    ep.on("store.declare", (a, targetS) => proven && up.push("store.declare", a, targetS ?? s));
    ep.on("store.set", (a, targetS) => proven && up.push("store.set", a, targetS ?? s));
    ep.handle("store.sub", mine((a: ReqOf<"store.sub">, targetS) => up.call("store.sub", a, targetS ?? s)));
    ep.handle("fetch", mine((a: ReqOf<"fetch">) => up.call("fetch", { request: a.request, bypass: !!a.bypass }, s)));
    ep.handle("toast", mine((a: ReqOf<"toast">) => up.call("toast", { spec: a.spec }, s)));
    ep.handle(
        "pagefetch",
        mine((a: ReqOf<"pagefetch">) => {
            preview.bgFetches++;
            return up.call("fetch", { request: a.request, bypass: !!a.bypass }, s);
        })
    );
    ep.handle("storage.get", mine((a: ReqOf<"storage.get">) => up.call("storage.get", a, s)));
    ep.handle("storage.set", mine((a: ReqOf<"storage.set">) => up.call("storage.set", a, s)));
    ep.handle("param.set", mine((a: ReqOf<"param.set">) => up.call("param.set", a, s)));
    ep.on("log", (a) => proven && up.push("log", a, s));
    ep.on("rpc.call", (c) => proven && isRpcCall(c) && ep.push("rpc.result", { cid: c.cid, ok: false, error: { name: "WtCallError", message: NO_PAGE_IN_PREVIEW } }));
    // the checkerboard "page" holds the overlay's `tweak.siteStore`s, for the frame's life
    const site = new SiteStoreHost({ post: (m) => !ep.closed && ep.push("site.down", m), log: (_s, msg, level) => up.push("log", { level, msg }, s) });
    ep.on("site.up", (m) => proven && SITE_UP_KINDS.has(m?.kind) && (m.kind === "site.disconnect" || m.s === s) && site.receive(m));
    ep.on("rects", (a) => {
        if (!proven || frame !== ep || modeOf() !== "toasts" || !Array.isArray(a?.rects)) return;
        paneRects = a.rects;
        updatePaneClip();
    });
    // the frame fills the "page"; keys pressed in it are matched in it
    for (const op of ["focus", "shortcut.add", "shortcut.remove", "rpc.result"] as const) ep.on(op, () => {});
    // a pane: what the bridge would do to its toast, told in the Log
    const said = (msg: string) => up.push("log", { level: "info", msg: `[preview] toastPane "${preview.pane}": ${msg}` }, s);
    ep.on("pane.size", ({ height }) => proven && frame === ep && (preview.paneHeight = Math.max(0, Math.min(PANE_MAX_HEIGHT, Math.ceil(Number(height) || 0)))));
    ep.on("pane.failed", ({ why }) => {
        if (!proven || frame !== ep) return;
        preview.paneFailed = String(why);
        updatePaneClip();
    });
    ep.on("pane.action", ({ actionId, value }) => proven && said(`ui.action("${actionId}"${value === undefined ? "" : `, ${JSON.stringify(value)}`}): the toast's onAction gets it`));
    ep.on("pane.close", () => proven && said("ui.close(): the toast closes"));
    ep.on("pane.keepOpen", () => proven && said("ui.keepOpen(): the toast's timer stops"));
    ep.onClose(() => {
        if (frame === ep) {
            frame = null;
            frameProven = false;
        }
    });
    // not the nonce: the frame has to know it
    win.postMessage({ ttOverlay: true }, "*", [port2]);
}

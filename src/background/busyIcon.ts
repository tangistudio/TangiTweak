/** Toolbar icon: faded with a spinning arc in the corner while scripts are compiled / hot-reloaded; a warning triangle while something needs the user. */

export interface BusyView {
    show(frame: number): void;
    hide(): void;
}

/**
 * Busy on/off → view. Work shorter than `showAfter` shows nothing; once shown
 * it stays at least `minShown` (back-to-back save → reload don't flicker).
 */
export function createBusyIndicator(view: BusyView, t = { showAfter: 150, minShown: 600, frameMs: 100 }) {
    let showTimer: ReturnType<typeof setTimeout> | undefined;
    let hideTimer: ReturnType<typeof setTimeout> | undefined;
    let anim: ReturnType<typeof setInterval> | undefined;
    let shownAt = 0;
    const start = () => {
        showTimer = undefined;
        shownAt = Date.now();
        let frame = 0;
        view.show(frame);
        anim = setInterval(() => view.show(++frame), t.frameMs);
    };
    const stop = () => {
        hideTimer = undefined;
        clearInterval(anim);
        anim = undefined;
        view.hide();
    };
    return (busy: boolean): void => {
        if (busy) {
            clearTimeout(hideTimer);
            hideTimer = undefined;
            if (!anim && !showTimer) showTimer = setTimeout(start, t.showAfter);
        } else {
            clearTimeout(showTimer);
            showTimer = undefined;
            if (anim && !hideTimer) hideTimer = setTimeout(stop, Math.max(100, shownAt + t.minShown - Date.now()));
        }
    };
}

const IDLE_TITLE = "TangiTweak";
const BUSY_TITLE = "TangiTweak — applying script changes…";

export interface ActionIconView extends BusyView {
    /** the icon can be drawn on (OffscreenCanvas): without it, warnings stay a "!" badge */
    readonly canDraw: boolean;
    /** the warning triangle on every tab (`tabId` undefined: global notices, e.g. folder sync paused) or on one tab */
    setWarn(tabId: number | undefined, on: boolean): void;
    /** a tab closed: forget its icon */
    forget(tabId: number): void;
    /** the triangle shows on this tab (tests) */
    warned(tabId: number): boolean;
}

/**
 * Draws on the browser action (Chrome MV3 `action`, MV2/Firefox `browserAction`):
 * the busy spinner (top-right) and the warning triangle (top-left; the badge
 * sits at the bottom). Global notices go on the global icon, a tab's own on
 * its icon — which hides the global one, so it keeps following the spinner.
 */
export function actionIconView(): ActionIconView {
    const action = (chrome as any).browserAction ?? chrome.action;
    const manifest = chrome.runtime.getManifest() as any;
    const paths: Record<string, string> = (manifest.action ?? manifest.browser_action)?.default_icon ?? {};
    const sizes = Object.keys(paths).map(Number);
    const canDraw = typeof OffscreenCanvas !== "undefined" && sizes.length > 0;
    let bitmaps: Promise<ImageBitmap[]> | undefined;
    const load = () => (bitmaps ??= Promise.all(sizes.map(async (s) => createImageBitmap(await (await fetch(chrome.runtime.getURL(paths[s]))).blob()))));
    const quiet = () => void (chrome.runtime as any).lastError;
    let frame: number | null = null;
    let globalWarn = false;
    let globalKnown = false;
    const tabWarn = new Set<number>();
    /** tabs with an icon of their own (it hides the global one until the tab closes); kept across service-worker restarts */
    const ownIcon = new Set<number>();
    /** tabs given an icon before a service-worker restart: their next update repaints it */
    const stale = new Set<number>();
    const session = (chrome.storage as any)?.session as chrome.storage.StorageArea | undefined;
    const ICON_TABS = "ttIconTabs";
    session?.get(ICON_TABS, (r) => {
        if (chrome.runtime.lastError) return;
        for (const t of (r?.[ICON_TABS] as number[] | undefined) ?? []) if (!ownIcon.has(t)) (ownIcon.add(t), stale.add(t));
    });
    const saveOwn = () => session?.set({ [ICON_TABS]: [...ownIcon] }, quiet);
    /** per icon (-1: the global one), bumped on each repaint: a slow bitmap load can't paint over a newer state */
    const versions = new Map<number, number>();

    const paint = (tabId: number | undefined, warn: boolean): void => {
        const target = tabId === undefined ? {} : { tabId };
        const key = tabId ?? -1;
        const v = (versions.get(key) ?? 0) + 1;
        versions.set(key, v);
        if (!warn && frame === null) return void action.setIcon({ ...target, path: paths }, quiet);
        if (!canDraw) return;
        const f = frame;
        void load().then((bms) => {
            if (versions.get(key) !== v) return;
            const imageData: Record<number, ImageData> = {};
            sizes.forEach((s, i) => (imageData[s] = drawIcon(bms[i], s, f, warn)));
            action.setIcon({ ...target, imageData }, quiet);
        }, () => {});
    };
    const paintAll = (): void => {
        paint(undefined, globalWarn);
        for (const t of ownIcon) paint(t, globalWarn || tabWarn.has(t));
    };
    return {
        canDraw,
        show(f) {
            if (frame === null) action.setTitle({ title: BUSY_TITLE }, quiet);
            frame = f;
            paintAll();
        },
        hide() {
            if (frame === null) return;
            frame = null;
            paintAll();
            action.setTitle({ title: IDLE_TITLE }, quiet);
        },
        setWarn(tabId, on) {
            if (tabId === undefined) {
                // the first call after a service-worker restart repaints: the browser kept the last icon, this module forgot it
                if (on === globalWarn && globalKnown) return;
                globalKnown = true;
                globalWarn = on;
                return paintAll();
            }
            if (on === tabWarn.has(tabId) && !stale.delete(tabId)) return;
            if (on) tabWarn.add(tabId);
            else tabWarn.delete(tabId);
            if (!ownIcon.has(tabId)) (ownIcon.add(tabId), saveOwn());
            paint(tabId, globalWarn || on);
        },
        forget(tabId) {
            tabWarn.delete(tabId);
            stale.delete(tabId);
            versions.delete(tabId);
            if (ownIcon.delete(tabId)) saveOwn();
        },
        warned: (tabId) => globalWarn || tabWarn.has(tabId),
    };
}

/** `frame`: the spinner's frame (null: not busy); `warn`: the warning triangle */
export function drawIcon(icon: ImageBitmap, s: number, frame: number | null, warn: boolean): ImageData {
    const g = new OffscreenCanvas(s, s).getContext("2d")!;
    g.globalAlpha = frame === null ? 1 : 0.5;
    g.drawImage(icon, 0, 0, s, s);
    g.globalAlpha = 1;
    if (frame !== null) drawSpinner(g, s, frame);
    if (warn) drawWarning(g, s);
    return g.getImageData(0, 0, s, s);
}

/** top-right: the badge count sits bottom-right */
function drawSpinner(g: OffscreenCanvasRenderingContext2D, s: number, frame: number): void {
    const [cx, cy, r] = [s * 0.72, s * 0.28, s * 0.22];
    g.fillStyle = "#1e1e1e";
    g.beginPath();
    g.arc(cx, cy, r + s * 0.09, 0, 2 * Math.PI);
    g.fill();
    const a = (frame * Math.PI) / 4;
    g.strokeStyle = "#3794ff";
    g.lineWidth = Math.max(1.5, s * 0.1);
    g.lineCap = "round";
    g.beginPath();
    g.arc(cx, cy, r, a, a + 1.4 * Math.PI);
    g.stroke();
}

/** top-left: a yellow warning triangle with a "!" (VS Code's), outlined dark so it reads on any toolbar */
function drawWarning(g: OffscreenCanvasRenderingContext2D, s: number): void {
    const w = s * 0.62;
    const h = w * 0.9;
    const [x, y] = [s * 0.03, s * 0.03];
    g.lineJoin = "round";
    g.beginPath();
    g.moveTo(x + w / 2, y);
    g.lineTo(x + w, y + h);
    g.lineTo(x, y + h);
    g.closePath();
    g.lineWidth = Math.max(1.5, s * 0.1);
    g.strokeStyle = "#1e1e1e";
    g.stroke();
    g.fillStyle = "#cca700";
    g.fill();
    // the "!": a bar and a dot
    const cx = x + w / 2;
    const bw = Math.max(1, w * 0.14);
    g.fillStyle = "#1e1e1e";
    g.fillRect(cx - bw / 2, y + h * 0.3, bw, h * 0.38);
    g.fillRect(cx - bw / 2, y + h * 0.76, bw, Math.max(1, h * 0.12));
}

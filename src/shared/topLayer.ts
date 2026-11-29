/**
 * The browser's top layer: what's there draws above everything with a
 * z-index, and the last one shown draws on top. Our UI goes there as a
 * manual popover (the page stays usable), or as a modal <dialog> (the
 * page goes inert, its own modal dialogs too).
 */

/** a full-viewport, see-through, click-through box (undoes the popover and dialog UA styles) */
export const TOP_LAYER_CSS =
    "all:initial!important;display:block!important;position:fixed!important;inset:0!important;width:auto!important;height:auto!important;max-width:none!important;max-height:none!important;margin:0!important;padding:0!important;border:0!important;background:transparent!important;overflow:visible!important;pointer-events:none!important;visibility:visible!important;opacity:1!important;transform:none!important;z-index:2147483647!important";

const RAISES_PER_SEC = 20;
/** marks our top-layer elements, so two keepers (bridge, debugger-safe mounts) don't re-raise over each other forever */
const MARK = "data-tt-top";

export interface TopLayer {
    /** show it again on top (after it's re-attached, or `modal()` changed) */
    raise(): void;
    stop(): void;
}

/**
 * Show `el` in the top layer and keep it above what the page puts there
 * later (popovers, modal dialogs, a fullscreen element).
 * `modal()` true: show it as a modal dialog (`el` must be a <dialog>).
 */
export function keepOnTop(el: HTMLElement, modal: () => boolean = () => false): TopLayer {
    const doc = el.ownerDocument;
    if (!el.hasAttribute("popover")) el.setAttribute("popover", "manual");
    el.setAttribute(MARK, "");
    const d = el as HTMLDialogElement;
    let stopped = false;
    let modalNow = false;
    let raises: number[] = [];
    const raise = () => {
        if (stopped || !el.isConnected) return;
        try {
            if (modalNow) d.close();
        } catch {}
        try {
            el.hidePopover();
        } catch {}
        modalNow = false;
        try {
            if (modal() && typeof d.showModal === "function") {
                d.showModal();
                modalNow = true;
            } else el.showPopover();
        } catch {}
    };
    /** the page put something in the top layer */
    const pageRaise = () => {
        // ponytail: a page that also re-raises its own UI on every toggle would ping-pong with us; past the cap the page wins for a second
        const now = Date.now();
        raises = raises.filter((t) => now - t < 1000);
        if (raises.length >= RAISES_PER_SEC) return;
        raises.push(now);
        raise();
    };
    const onToggle = (e: Event) => {
        const t = e.target;
        if ((e as ToggleEvent).newState === "open" && t instanceof Element && !t.hasAttribute(MARK) && !(t instanceof HTMLDetailsElement)) pageRaise();
    };
    // Esc would close our modal dialog: the tweak decides when it closes
    const onCancel = (e: Event) => e.preventDefault();
    // closed anyway (a second Esc can't be cancelled): open it again while it's wanted
    const onClose = () => {
        if (modalNow && !d.open) {
            modalNow = false;
            raise();
        }
    };
    doc.addEventListener("toggle", onToggle, true);
    doc.addEventListener("fullscreenchange", pageRaise);
    el.addEventListener("cancel", onCancel);
    el.addEventListener("close", onClose);
    raise();
    return {
        raise,
        stop() {
            stopped = true;
            doc.removeEventListener("toggle", onToggle, true);
            doc.removeEventListener("fullscreenchange", pageRaise);
            el.removeEventListener("cancel", onCancel);
            el.removeEventListener("close", onClose);
        },
    };
}

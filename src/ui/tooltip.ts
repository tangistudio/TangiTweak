/**
 * Custom tooltips for every element with a `title`, installed once per page
 * by event delegation. Unlike native tooltips they stay up while the pointer
 * is on the anchor or on the tooltip itself (so it can be reached, read and
 * selected), and a click on one copies its text. Clicks on Monaco hovers
 * (error markers, hover docs) copy their text the same way.
 *
 * While an anchor is hovered its `title` is parked in `data-tt-title` (that
 * suppresses the native tooltip) and put back when the pointer leaves, so
 * code reading `title` afterwards sees the usual value. Title changes made
 * while it's parked (`el.title = …`) are picked up and shown live. Titled
 * ancestors are parked too: otherwise the browser falls back to theirs and
 * shows a native tooltip (e.g. the panel header's) on top of ours.
 */
import { copyWithToast } from "./toast";

const SHOW_DELAY = 400;
/** another tooltip shown this recently → show the next one at once */
const WARM_MS = 600;
/** time to cross the gap between the anchor and the tooltip */
const GRACE_MS = 180;
const GAP = 4;
const MARGIN = 6;
const PARKED = "data-tt-title";
const ICON = "data-tt-icon";
/** An explicit help button also shows its tooltip on keyboard focus or tap. */
const HELP = "data-tt-help";

let installed = false;

export function installTooltips(): void {
    if (installed) return;
    installed = true;

    const tip = document.createElement("div");
    tip.className = "tt-tip";
    tip.setAttribute("role", "tooltip");
    tip.hidden = true;

    let anchor: HTMLElement | null = null;
    /** titled ancestors of the anchor, their titles removed while it's tracked */
    let ancestors: [HTMLElement, string][] = [];
    let text = "";
    let icon = "";
    let visible = false;
    let dismissed: HTMLElement | null = null; // clicked/escaped: no tooltip until the pointer leaves it
    let lastHidden = 0;
    let showTimer: ReturnType<typeof setTimeout> | undefined;
    let hideTimer: ReturnType<typeof setTimeout> | undefined;
    let watch: ReturnType<typeof setInterval> | undefined;
    const mouse = { x: 0, y: 0 };

    const observer = new MutationObserver(() => {
        if (!anchor) return;
        icon = anchor.getAttribute(ICON) || "";
        if (anchor.hasAttribute("title")) {
            const t = anchor.getAttribute("title")!;
            anchor.removeAttribute("title");
            if (t) anchor.setAttribute(PARKED, t);
            else anchor.removeAttribute(PARKED);
            text = t;
        }
        if (!text && !icon) {
            release();
            return;
        }
        if (visible) render();
    });

    const cancelHide = (): void => {
        clearTimeout(hideTimer);
        hideTimer = undefined;
    };

    /** stop tracking the anchor: hide the tooltip, give the anchor its title back */
    function release(): void {
        clearTimeout(showTimer);
        cancelHide();
        clearInterval(watch);
        observer.disconnect();
        if (visible) lastHidden = Date.now();
        visible = false;
        tip.hidden = true;
        if (anchor && anchor.hasAttribute(PARKED)) {
            anchor.removeAttribute(PARKED);
            if (!anchor.hasAttribute("title")) anchor.setAttribute("title", text);
        }
        for (const [el, t] of ancestors) if (!el.hasAttribute("title")) el.setAttribute("title", t);
        ancestors = [];
        anchor = null;
        text = "";
        icon = "";
    }

    function track(el: HTMLElement, show: boolean): void {
        release();
        anchor = el;
        text = el.getAttribute("title") || "";
        icon = el.getAttribute(ICON) || "";
        if (text) {
            el.removeAttribute("title");
            el.setAttribute(PARKED, text);
        }
        for (let p = el.parentElement; p; p = p.parentElement) {
            const t = p.getAttribute("title");
            if (t === null) continue;
            ancestors.push([p, t]);
            p.removeAttribute("title");
        }
        observer.observe(el, { attributes: true, attributeFilter: ["title", ICON] });
        // the anchor going away or hidden (re-render, dialog closed) takes the tooltip with it
        watch = setInterval(() => {
            if (anchor && (!anchor.isConnected || anchor.getClientRects().length === 0)) release();
        }, 250);
        if (show) showTimer = setTimeout(reveal, Date.now() - lastHidden < WARM_MS ? 150 : SHOW_DELAY);
    }

    function reveal(): void {
        if (!anchor || (!text && !icon)) return;
        if (!tip.isConnected) document.body.append(tip);
        visible = true;
        render();
    }

    function position(): void {
        if (!anchor) return;
        tip.style.left = "0px";
        tip.style.top = "0px";
        tip.style.maxHeight = "";
        const r = anchor.getBoundingClientRect();
        const vw = document.documentElement.clientWidth;
        const vh = document.documentElement.clientHeight;
        // big anchors (rows, panels): follow the pointer rather than the box
        const tall = r.height > 48;
        const belowTop = tall ? mouse.y + 18 : r.bottom + GAP;
        const aboveBottom = tall ? mouse.y - 10 : r.top - GAP;
        const spaceBelow = Math.max(0, vh - MARGIN - belowTop);
        const spaceAbove = Math.max(0, aboveBottom - MARGIN);
        const h0 = tip.offsetHeight;
        const placeBelow = spaceBelow >= h0 || (spaceAbove < h0 && spaceBelow >= spaceAbove);
        const avail = placeBelow ? spaceBelow : spaceAbove;
        if (h0 > avail && avail >= 48) tip.style.maxHeight = `${Math.floor(avail)}px`;
        const w = tip.offsetWidth;
        const h = tip.offsetHeight;
        let top = placeBelow ? belowTop : aboveBottom - h;
        top = Math.max(MARGIN, Math.min(top, vh - h - MARGIN));
        // right of the pointer when it fits; otherwise anchor to the right edge of the
        // target so hovering a right-side badge (e.g. ⚠) keeps buttons to its right clear
        const x = anchor.hasAttribute(HELP) ? r.left : mouse.x + 12;
        let left = x + w <= vw - MARGIN ? x : Math.min(r.right, x) - w;
        left = Math.max(MARGIN, Math.min(left, vw - w - MARGIN));
        tip.style.left = `${Math.round(left)}px`;
        tip.style.top = `${Math.round(top)}px`;
    }

    function render(): void {
        if (!anchor) return;
        tip.classList.toggle("help-tip", anchor.hasAttribute(HELP));
        tip.classList.toggle("has-icon", !!icon);
        tip.classList.toggle("icon-only", !!icon && !text);
        if (icon) {
            const img = document.createElement("img");
            img.className = "tt-tip-icon";
            img.src = icon;
            img.alt = "";
            img.onerror = () => {
                img.remove();
                tip.classList.remove("has-icon", "icon-only");
                if (!text) release();
                else if (visible) position();
            };
            if (text) {
                const body = document.createElement("span");
                body.className = "tt-tip-text";
                body.textContent = text;
                tip.replaceChildren(img, body);
            } else {
                tip.replaceChildren(img);
            }
        } else {
            tip.textContent = text;
        }
        tip.hidden = false;
        position();
    }

    const scheduleHide = (): void => {
        if (anchor && !hideTimer) hideTimer = setTimeout(release, visible ? GRACE_MS : 0);
    };

    const hasTip = (el: Element): boolean => !!(el.getAttribute("title") || el.getAttribute(ICON));

    function titledFrom(target: Element): HTMLElement | null {
        const t = target.closest<HTMLElement>(`[title], [${ICON}]`);
        // inside the tracked anchor, unless a titled descendant of it is nearer
        if (anchor && anchor.contains(target) && (!t || t === anchor || t.contains(anchor))) return anchor;
        if (!t || !hasTip(t) || t.closest(".monaco-hover")) return null;
        return t;
    }

    function onPoint(e: PointerEvent): void {
        if (e.pointerType === "touch") return;
        mouse.x = e.clientX;
        mouse.y = e.clientY;
        const target = e.target as Element | null;
        if (!target || !(target instanceof Element)) return;
        if (tip.contains(target)) {
            cancelHide();
            return;
        }
        const el = titledFrom(target);
        if (el && el === anchor) {
            cancelHide();
            return;
        }
        if (!el) {
            dismissed = null;
            if (!(anchor?.hasAttribute(HELP) && document.activeElement === anchor)) scheduleHide();
            return;
        }
        if (el !== dismissed) dismissed = null;
        track(el, !dismissed);
    }

    document.addEventListener("pointerover", onPoint, true);
    document.addEventListener("pointermove", onPoint, true);
    function showHelp(e: Event): void {
        const el = e.target;
        if (!(el instanceof HTMLElement) || !el.hasAttribute(HELP)) return;
        dismissed = null;
        if (el !== anchor) track(el, false);
        cancelHide();
        clearTimeout(showTimer);
        reveal();
    }
    document.addEventListener("focusin", showHelp);
    document.addEventListener("click", showHelp);
    document.addEventListener("focusout", (e) => {
        if (e.target === anchor && anchor?.hasAttribute(HELP) && !tip.matches(":hover")) scheduleHide();
    });
    document.addEventListener(
        "pointerout",
        (e) => {
            if (!e.relatedTarget) scheduleHide(); // left the window
        },
        true
    );
    window.addEventListener("blur", release);
    document.addEventListener(
        "mousedown",
        (e) => {
            if (!anchor || tip.contains(e.target as Node)) return;
            const a = anchor;
            if (a.hasAttribute(HELP) && a.contains(e.target as Node)) return;
            release();
            if (a.contains(e.target as Node)) dismissed = a;
        },
        true
    );
    document.addEventListener(
        "keydown",
        (e) => {
            if (e.key === "Escape" && visible && !tip.hidden && anchor) {
                const a = anchor;
                if (a.hasAttribute(HELP)) {
                    e.preventDefault();
                    e.stopPropagation(); // dismiss help first; a second Escape closes Settings
                }
                release();
                dismissed = a;
            } else if (visible && anchor?.hasAttribute(HELP) && e.target === anchor && tip.scrollHeight > tip.clientHeight && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                e.preventDefault();
                tip.scrollTop += e.key === "ArrowDown" ? 32 : -32;
            }
        },
        true
    );
    document.addEventListener(
        "scroll",
        (e) => {
            // only scrolling that moves the anchor (not, say, the log panel streaming)
            if (!anchor || !(e.target === document || (e.target instanceof Element && e.target.contains(anchor)))) return;
            if (visible && anchor.hasAttribute(HELP) && document.activeElement === anchor) {
                // Tabbing to help can scroll it into view after focusin. Follow the button while it is visible.
                const r = anchor.getBoundingClientRect();
                const clip = e.target instanceof Element ? e.target.getBoundingClientRect() : new DOMRect(0, 0, innerWidth, innerHeight);
                tip.hidden = r.bottom <= clip.top || r.top >= clip.bottom || r.right <= clip.left || r.left >= clip.right;
                if (!tip.hidden) position();
            } else release();
        },
        true
    );
    window.addEventListener("resize", release);

    let focusBefore: Element | null = null;
    tip.addEventListener("mousedown", () => (focusBefore = document.activeElement));
    tip.addEventListener("click", () => {
        if (!text || hasSelectionIn(tip)) return; // icon-only or the user selected text in it
        if (focusBefore instanceof HTMLElement && focusBefore !== document.body && document.activeElement === document.body) focusBefore.focus({ preventScroll: true });
        void copyWithToast(text);
    });

    document.addEventListener("click", onMonacoHoverClick, true);
}

function hasSelectionIn(el: Element): boolean {
    const sel = window.getSelection();
    return !!sel && !sel.isCollapsed && sel.rangeCount > 0 && sel.getRangeAt(0).intersectsNode(el);
}

const INTERACTIVE = 'a, button, input, textarea, select, [role="button"], .verbosity-actions, .status-bar';

function onMonacoHoverClick(e: MouseEvent): void {
    const target = e.target as Element | null;
    const hover = target?.closest?.(".monaco-hover");
    if (!target || !hover || e.button !== 0) return;
    const hit = target.closest(INTERACTIVE);
    if (hit && hover.contains(hit)) return; // type links, commands, Quick Fix: keep their behavior
    if (hasSelectionIn(hover)) return;
    const text = monacoHoverText(hover);
    if (text) void copyWithToast(text);
}

/** a Monaco hover's text, minus its action bar (Quick Fix, View Problem) */
export function monacoHoverText(hover: Element): string {
    const content = hover.querySelector(".monaco-hover-content") ?? hover;
    return Array.from(content.children)
        .filter((c) => !c.classList.contains("status-bar"))
        .map((c) => (c as HTMLElement).innerText.trim())
        .filter(Boolean)
        .join("\n\n");
}

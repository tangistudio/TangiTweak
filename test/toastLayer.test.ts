// @vitest-environment happy-dom
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { createToastLayer, foldOrder, lookVars, nearestCorner, stackOf, type ToastLayer } from "../src/hook/toastLayer";
import type { ToastView } from "../src/shared/toast";

const view = (o: Partial<ToastView> = {}): ToastView => ({
    id: "a",
    key: "s1:a",
    kind: "info",
    title: "Price dropped",
    message: "Now 12 €",
    duration: 6000,
    where: "active",
    ttl: 3_600_000,
    attention: "tab",
    source: "Price watch",
    look: {},
    position: "bottom-right",
    userCorner: false,
    signals: { titleFlash: true, iconDot: true },
    createdAt: Date.now(),
    ...o,
} as ToastView);

let root: HTMLElement;
let sent: { op: string; a: any }[];
let layer: ToastLayer;
let hidden = false;

beforeEach(() => {
    vi.useFakeTimers();
    hidden = false;
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
    root = document.createElement("div");
    document.body.appendChild(root);
    sent = [];
    layer = createToastLayer({ root: () => root, send: (op: string, a: any) => void sent.push({ op, a }) } as any);
});
afterEach(() => {
    layer.destroy();
    root.remove();
    vi.useRealTimers();
});

const slots = () => [...root.querySelectorAll<HTMLElement>(".slot")];
const inside = (slot: HTMLElement) => (slot as any).__tt as ShadowRoot;
const partOf = (slot: HTMLElement, name: string) => inside(slot).querySelector<HTMLElement>(`[part=${name}]`);

describe("toast layer", () => {
    it("draws the parts as text", () => {
        layer.show(view({ title: "<b>hi</b>", actions: [{ id: "open", label: "Open" }] }));
        const [s] = slots();
        expect(partOf(s, "title")!.textContent).toBe("<b>hi</b>");
        expect(partOf(s, "title")!.children.length).toBe(0);
        expect(partOf(s, "message")!.textContent).toBe("Now 12 €");
        expect(partOf(s, "source")!.textContent).toBe("from Price watch");
        expect(partOf(s, "action")!.textContent).toBe("Open");
        expect(root.querySelector('.stack[data-pos="bottom-right"]')).not.toBeNull();
    });

    it("puts the tweak's css before its own rules", () => {
        layer.show(view({ look: { css: "[part=toast]{margin:40px}" } }));
        const css = inside(slots()[0]).querySelector("style")!.textContent!;
        expect(css.indexOf("margin:40px")).toBeLessThan(css.indexOf("margin:0!important"));
    });

    it("replaces a toast with the same key in place", () => {
        layer.show(view());
        const first = slots()[0];
        layer.show(view({ title: "Again" }));
        expect(slots()).toEqual([first]);
        expect(partOf(first, "title")!.textContent).toBe("Again");
    });

    it("folds past three into a pill and opens it", () => {
        for (let i = 0; i < 5; i++) {
            vi.advanceTimersByTime(1);
            layer.show(view({ key: `s1:${i}`, id: `${i}` }));
        }
        expect(slots().length).toBe(3);
        const pill = root.querySelector<HTMLButtonElement>(".pill")!;
        expect(pill.textContent).toBe("+2 more");
        pill.click();
        expect(slots().length).toBe(5);
        expect(root.querySelector(".pill")!.textContent).toBe("Show less");
    });

    it("keeps errors and sticky toasts when folding", () => {
        const mk = (n: number, o: Partial<ToastView> = {}) => ({ view: view({ key: `k${n}`, ...o }), at: n });
        const { shown, folded } = foldOrder([mk(1, { kind: "error" }), mk(2, { duration: "sticky" }), mk(3), mk(4), mk(5)]);
        expect(shown.map((t) => t.view.key)).toEqual(["k5", "k2", "k1"]);
        expect(folded.map((t) => t.view.key)).toEqual(["k4", "k3"]);
    });

    it("sends close and Esc with closed: true and removes the toast", () => {
        layer.show(view());
        partOf(slots()[0], "close")!.click();
        expect(sent).toEqual([{ op: "toast.event", a: { key: "s1:a", actionId: "close", closed: true } }]);
        expect(layer.keys()).toEqual([]);
        layer.show(view({ key: "s1:b" }));
        partOf(slots()[0], "toast")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        expect(sent[1].a).toEqual({ key: "s1:b", actionId: "close", closed: true });
    });

    it("sends an action's id and a click on a link toast", () => {
        layer.show(view({ actions: [{ id: "buy", label: "Buy" }] }));
        partOf(slots()[0], "action")!.click();
        expect(sent[0].a).toEqual({ key: "s1:a", actionId: "buy", closed: true });
        layer.show(view({ key: "s1:u", url: "https://example.com/" }));
        partOf(slots()[0], "toast")!.click();
        expect(sent[1].a).toEqual({ key: "s1:u", actionId: "click", closed: true });
    });

    it("times out into the pill and pauses on hover", () => {
        layer.show(view({ duration: 1000 }));
        const s = slots()[0];
        vi.advanceTimersByTime(500);
        s.dispatchEvent(new Event("pointerenter"));
        vi.advanceTimersByTime(5000);
        expect(sent).toEqual([]);
        s.dispatchEvent(new Event("pointerleave"));
        vi.advanceTimersByTime(499);
        expect(sent).toEqual([]);
        vi.advanceTimersByTime(1);
        expect(sent).toEqual([{ op: "toast.event", a: { key: "s1:a", actionId: "timeout" } }]);
        expect(slots().length).toBe(0);
        expect(root.querySelector(".pill")!.textContent).toBe("+1 more");
        expect(layer.keys()).toEqual(["s1:a"]);
    });

    it("waits while the tab is hidden and flashes the title until it's back", () => {
        document.title = "Shop";
        hidden = true;
        layer.show(view({ duration: 1000 }));
        expect(document.title).toBe("● New from Price watch");
        vi.advanceTimersByTime(1500);
        expect(document.title).toBe("(1) Shop");
        vi.advanceTimersByTime(10_000);
        expect(sent).toEqual([]);
        hidden = false;
        document.dispatchEvent(new Event("visibilitychange"));
        expect(document.title).toBe("Shop");
        vi.advanceTimersByTime(1000);
        expect(sent[0].a.actionId).toBe("timeout");
    });

    it("doesn't flash for attention: none", () => {
        document.title = "Shop";
        hidden = true;
        layer.show(view({ attention: "none" }));
        expect(document.title).toBe("Shop");
    });
});

describe("toast panes", () => {
    let panes: { key: string; el: HTMLElement }[];
    let updates: ToastView[];
    let removed: string[];
    beforeEach(() => {
        layer.destroy();
        panes = [];
        updates = [];
        removed = [];
        layer = createToastLayer({
            root: () => root,
            send: (op: string, a: any) => void sent.push({ op, a }),
            pane: (v: ToastView) => {
                const el = document.createElement("div");
                panes.push({ key: v.key, el });
                return el;
            },
            paneUpdate: (v: ToastView) => void updates.push(v),
            paneRemoved: (key: string) => void removed.push(key),
        } as any);
    });

    it("keeps the pane's frame when the toast shows again, and draws the new data in it", () => {
        layer.show(view({ pane: "price", data: { p: 1 } }));
        layer.show(view({ id: "b", key: "s1:b" }));
        layer.show(view({ pane: "price", data: { p: 2 } }));
        expect(panes.length).toBe(1);
        expect(panes[0].el.isConnected).toBe(true);
        expect(updates.map((v) => v.data)).toEqual([{ p: 2 }]);
        expect(removed).toEqual([]);
    });

    it("falls back to the default toast when the pane fails, and stays default", () => {
        layer.show(view({ pane: "price" }));
        layer.paneFailed("s1:a");
        const [s] = slots();
        expect(removed).toEqual(["s1:a"]);
        expect(partOf(s, "title")!.textContent).toBe("Price dropped");
        layer.show(view({ pane: "price" }));
        expect(panes.length).toBe(1);
    });

    it("pane actions leave the toast open; close and keepOpen work", () => {
        layer.show(view({ pane: "price" }));
        layer.paneAction("s1:a", "buy", 3);
        expect(sent).toContainEqual({ op: "toast.event", a: { key: "s1:a", actionId: "buy", value: 3 } });
        layer.paneKeepOpen("s1:a");
        vi.advanceTimersByTime(60_000);
        expect(sent.some((x) => x.a.actionId === "timeout")).toBe(false);
        layer.paneClose("s1:a");
        expect(layer.keys()).toEqual([]);
        expect(removed).toEqual(["s1:a"]);
    });

    it("paneHover pauses and resumes the toast timer independently of slot hover", () => {
        layer.show(view({ pane: "price", duration: 1000 }));
        vi.advanceTimersByTime(400);
        layer.paneHover("s1:a", true);
        vi.advanceTimersByTime(5000);
        expect(sent).toEqual([]);
        layer.paneHover("s1:a", false);
        vi.advanceTimersByTime(599);
        expect(sent).toEqual([]);
        vi.advanceTimersByTime(1);
        expect(sent).toEqual([{ op: "toast.event", a: { key: "s1:a", actionId: "timeout" } }]);
    });

    it("lifts card clip for shadow panes and lets a popup consume Escape", () => {
        layer.destroy();
        let layouts = 0;
        let motions = 0;
        layer = createToastLayer({
            root: () => root,
            send: (op: string, a: any) => void sent.push({ op, a }),
            pane: () => {
                const el = document.createElement("div");
                el.dataset.ttShadowPane = "1";
                return el;
            },
            onLayout: () => layouts++,
            onMotion: () => motions++,
        } as any);
        layer.show(view({ pane: "price" }));
        const [s] = slots();
        const box = partOf(s, "toast")!;
        expect(box.classList.contains("paned-shadow")).toBe(true);
        expect(layouts).toBeGreaterThan(0);
        expect(motions).toBeGreaterThan(0);
        // a popup inside the pane handles Escape via preventDefault: toast stays open
        const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
        ev.preventDefault();
        box.dispatchEvent(ev);
        expect(layer.keys()).toEqual(["s1:a"]);
        // an unhandled Escape still closes the toast
        box.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        expect(layer.keys()).toEqual([]);
    });

    it("center stacks do not use CSS transform so position: fixed popups stay viewport-relative", () => {
        layer.show(view({ pane: "price", position: "bottom-center" }));
        const css = root.querySelector("style")!.textContent!;
        const centerRule = css.match(/\.stack\[data-h=center\]\{[^}]*\}/)?.[0] ?? "";
        expect(centerRule).not.toBe("");
        expect(centerRule).not.toMatch(/\b(transform|translate)\b/);
        const narrowRule = css.match(/\.stack\.narrow\{[^}]*\}/)?.[0] ?? "";
        expect(narrowRule).toContain("width:auto");
        expect(narrowRule).toContain("margin-inline:0");
    });

    it("dragging captures the pointer, reports offsets via onDrag without per-move onLayout, and cleans up on pointercancel", () => {
        layer.destroy();
        let layouts = 0;
        const drags: ({ keys: string[]; dx: number; dy: number } | null)[] = [];
        const slides: Record<string, { dx: number; dy: number }>[] = [];
        layer = createToastLayer({
            root: () => root,
            send: (op: string, a: any) => void sent.push({ op, a }),
            pane: () => document.createElement("div"),
            onLayout: () => layouts++,
            onDrag: (d: any) => drags.push(d),
            onSlide: (s: any) => slides.push(s),
        } as any);
        layer.show(view({ pane: "price", position: "top-left" }));
        const [s] = slots();
        const stack = s.parentElement!;
        const source = partOf(s, "source")!;
        const captured: number[] = [];
        const released: number[] = [];
        (source as any).setPointerCapture = (id: number) => captured.push(id);
        (source as any).releasePointerCapture = (id: number) => released.push(id);

        layouts = 0;
        source.dispatchEvent(new PointerEvent("pointerdown", { button: 0, pointerId: 7, clientX: 50, clientY: 20, bubbles: true }));
        expect(captured).toEqual([7]);

        for (let i = 1; i <= 15; i++) {
            window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 7, clientX: 50 + i * 10, clientY: 20 + i * 15, bubbles: true }));
        }
        expect(layouts).toBe(0);
        expect(drags.length).toBe(15);
        expect(drags[0]).toEqual({ keys: ["s1:a"], dx: 10, dy: 15 });
        expect(drags[14]).toEqual({ keys: ["s1:a"], dx: 150, dy: 225 });
        expect(stack.classList.contains("dragging")).toBe(true);

        // pointercancel must release drag state cleanly instead of leaving the stack stuck
        window.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 7, clientX: 200, clientY: 245, bubbles: true }));
        expect(stack.classList.contains("dragging")).toBe(false);
        expect(stack.style.translate).toBe("");
        expect(released).toEqual([7]);
        expect(drags[drags.length - 1]).toBeNull();
        expect(layouts).toBe(0);

        // dropping in a new corner runs onLayout once and notifies onSlide when slots moved
        let rectX = 16;
        s.getBoundingClientRect = () => ({ left: rectX, top: 16, right: rectX + 360, bottom: 116, width: 360, height: 100, x: rectX, y: 16, toJSON() {} } as DOMRect);
        source.dispatchEvent(new PointerEvent("pointerdown", { button: 0, pointerId: 8, clientX: 50, clientY: 20, bubbles: true }));
        window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 8, clientX: 900, clientY: 700, bubbles: true }));
        rectX = 866;
        // after layout moves to bottom-right, return final corner rect
        let calls = 0;
        s.getBoundingClientRect = () => {
            const x = calls++ === 0 ? 866 : 1064;
            return { left: x, top: 16, right: x + 360, bottom: 116, width: 360, height: 100, x, y: 16, toJSON() {} } as DOMRect;
        };
        window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 8, clientX: 900, clientY: 700, bubbles: true }));
        expect(layouts).toBe(1);
        expect(slides.length).toBe(1);
        expect(slides[0]["s1:a"]).toEqual({ dx: -198, dy: 0 });
    });
});

describe("toast placement", () => {
    it("stacks by width", () => {
        expect(stackOf("top-left", 500)).toBe("bottom-center");
        expect(stackOf("top-center", 900)).toBe("top-right");
        expect(stackOf("bottom-center", 1600)).toBe("bottom-center");
        expect(stackOf("top-left", 900)).toBe("top-left");
    });
    it("finds the nearest corner", () => {
        expect(nearestCorner(10, 10, 1200, 800)).toBe("top-left");
        expect(nearestCorner(600, 700, 1200, 800)).toBe("bottom-center");
        expect(nearestCorner(1100, 500, 1200, 800)).toBe("bottom-right");
    });
    it("derives dark colors from a light-only look", () => {
        const v = lookVars({ background: "#fef", radius: 4 }, "success");
        expect(v.light).toContain("--tt-bg:#fef");
        expect(v.light).toContain("--tt-radius:4px");
        expect(v.dark).toContain("--tt-bg:#fef");
        expect(v.dark).toContain("--tt-accent:#3fb950");
        expect(lookVars({ background: "#fff", dark: { background: "#000" } }, "info").dark).toContain("--tt-bg:#000");
    });
});

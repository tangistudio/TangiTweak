import { describe, it, expect } from "vitest";
import { installTooltips } from "../src/ui/tooltip";

const over = (el: Element) => el.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));

describe("tooltips", () => {
    it("shows a help badge on focus or tap, including when focus scrolls it into view", () => {
        document.body.innerHTML = `<div id="scroller"><button data-tt-help title="Help text">i</button></div>`;
        installTooltips();
        const badge = document.querySelector<HTMLButtonElement>("[data-tt-help]")!;
        const scroller = document.getElementById("scroller")!;
        badge.getBoundingClientRect = () => new DOMRect(50, 60, 18, 18);
        scroller.getBoundingClientRect = () => new DOMRect(10, 10, 200, 200);
        badge.focus();
        scroller.dispatchEvent(new Event("scroll"));
        const tip = document.querySelector<HTMLElement>(".tt-tip")!;
        expect(tip.hidden).toBe(false);
        expect(tip.textContent).toBe("Help text");
        const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
        badge.dispatchEvent(escape);
        expect(tip.hidden).toBe(true);
        expect(escape.defaultPrevented).toBe(true);
        badge.click();
        expect(tip.hidden).toBe(false);
        badge.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    it("park titled ancestors while a nested title is shown, so no native tooltip stacks on ours", async () => {
        document.body.innerHTML = `<div id="header" title="Drag to dock"><span id="tools"><button id="b" title="Clear">clear</button></span></div><p id="out">x</p>`;
        installTooltips();
        const header = document.getElementById("header")!;
        const b = document.getElementById("b")!;
        over(b);
        expect(b.hasAttribute("title")).toBe(false);
        expect(header.hasAttribute("title")).toBe(false);
        over(document.getElementById("out")!);
        await new Promise((r) => setTimeout(r, 20));
        expect(b.getAttribute("title")).toBe("Clear");
        expect(header.getAttribute("title")).toBe("Drag to dock");
    });

    it("renders a larger icon in the tooltip when data-tt-icon is set, with or without title text", async () => {
        document.body.innerHTML = `
            <span id="with-desc" title="Atlas bundle" data-tt-icon="data:image/png;base64,AAAA">Redwood</span>
            <span id="icon-only" data-tt-icon="data:image/png;base64,BBBB">Logo</span>
            <p id="away">x</p>
        `;
        installTooltips();
        const withDesc = document.getElementById("with-desc")!;
        const iconOnly = document.getElementById("icon-only")!;

        over(withDesc);
        await new Promise((r) => setTimeout(r, 450));
        const tip = document.querySelector<HTMLElement>(".tt-tip")!;
        expect(tip.hidden).toBe(false);
        expect(tip.classList.contains("has-icon")).toBe(true);
        expect(tip.classList.contains("icon-only")).toBe(false);
        expect(tip.querySelector<HTMLImageElement>("img.tt-tip-icon")?.getAttribute("src")).toBe("data:image/png;base64,AAAA");
        expect(tip.textContent).toBe("Atlas bundle");

        over(iconOnly);
        await new Promise((r) => setTimeout(r, 250));
        expect(tip.hidden).toBe(false);
        expect(tip.classList.contains("icon-only")).toBe(true);
        expect(tip.querySelector<HTMLImageElement>("img.tt-tip-icon")?.getAttribute("src")).toBe("data:image/png;base64,BBBB");
        expect(tip.textContent).toBe("");

        over(document.getElementById("away")!);
        await new Promise((r) => setTimeout(r, 220));
        expect(tip.hidden).toBe(true);
        expect(withDesc.getAttribute("title")).toBe("Atlas bundle");
        expect(iconOnly.hasAttribute("title")).toBe(false);
    });

    it("clamps height to available space without overlapping the anchor and aligns right-side badges leftward", async () => {
        document.body.innerHTML = `<span id="badge" title="Long error details">⚠</span><p id="away">x</p>`;
        installTooltips();
        const badge = document.getElementById("badge")!;
        const origW = Object.getOwnPropertyDescriptor(document.documentElement, "clientWidth");
        const origH = Object.getOwnPropertyDescriptor(document.documentElement, "clientHeight");
        const origTipW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
        const origTipH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
        try {
            Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, get: () => 400 });
            Object.defineProperty(document.documentElement, "clientHeight", { configurable: true, get: () => 260 });
            badge.getBoundingClientRect = () => ({ left: 298, right: 312, top: 120, bottom: 138, width: 14, height: 18, x: 298, y: 120, toJSON: () => ({}) });
            Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
                configurable: true,
                get(this: HTMLElement) {
                    return this.classList.contains("tt-tip") ? 240 : 0;
                },
            });
            Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
                configurable: true,
                get(this: HTMLElement) {
                    if (!this.classList.contains("tt-tip")) return 0;
                    const max = parseFloat(this.style.maxHeight);
                    return Number.isFinite(max) ? Math.min(200, max) : 200;
                },
            });

            badge.dispatchEvent(new MouseEvent("pointerover", { bubbles: true, clientX: 305, clientY: 129 }));
            await new Promise((r) => setTimeout(r, 450));
            const tip = document.querySelector<HTMLElement>(".tt-tip")!;
            expect(tip.hidden).toBe(false);

            const top = parseFloat(tip.style.top);
            const left = parseFloat(tip.style.left);
            const maxH = parseFloat(tip.style.maxHeight);
            // Placed below the anchor (y=138 + GAP=4 -> 142) with maxHeight clamped to 112px (260 - 6 - 142)
            expect(top).toBeGreaterThanOrEqual(138);
            expect(maxH).toBeLessThanOrEqual(112);
            // Aligned leftward against badge.right (312) so buttons at x > 312 stay uncovered
            expect(left + 240).toBeLessThanOrEqual(312);

            over(document.getElementById("away")!);
            await new Promise((r) => setTimeout(r, 220));
        } finally {
            if (origW) Object.defineProperty(document.documentElement, "clientWidth", origW);
            else delete (document.documentElement as unknown as Record<string, unknown>).clientWidth;
            if (origH) Object.defineProperty(document.documentElement, "clientHeight", origH);
            else delete (document.documentElement as unknown as Record<string, unknown>).clientHeight;
            if (origTipW) Object.defineProperty(HTMLElement.prototype, "offsetWidth", origTipW);
            if (origTipH) Object.defineProperty(HTMLElement.prototype, "offsetHeight", origTipH);
        }
    });
});

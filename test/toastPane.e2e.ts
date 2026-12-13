/**
 * Standalone MV3 Chromium e2e: a `tweak.toastPane` toast dragged between
 * corners keeps its pane (it used to fall back to the default toast after
 * four moves) and its frame doesn't reload on each move. A pane whose frame
 * another extension removes (Playwriter does when chrome.debugger can't attach)
 * falls back to the toast's title and message, with a warning in the Log.
 *
 * Usage: npm run build && PATH="$(mise where node@24.22.0)/bin:$PATH" npx tsx test/toastPane.e2e.ts
 */
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { chromium } from "playwright-core";
import { resolveBrowser } from "./browserSetup";
import { saveTweak, deleteTweak } from "./e2eTweak";
import { chromeReady, freePort } from "./e2eChrome";

const EXT_ROOT = path.join(new URL("..", import.meta.url).pathname, "dist-chrome");
const EXT_ID = crypto.createHash("sha256").update(EXT_ROOT, "utf8").digest("hex").split("").map((c) => String.fromCharCode(parseInt(c, 16) + 97)).join("").slice(0, 32);

const PORT = await freePort();
const ORIGIN = `http://127.0.0.1:${PORT}`;
const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><html><head><title>Shop</title></head><body style="margin:0;height:100vh"><h1>SHOP</h1></body></html>`);
});
await new Promise((r) => server.listen(PORT, "127.0.0.1", r as () => void));

const profile = mkdtempSync(path.join(tmpdir(), "tt-pane-e2e-"));
mkdirSync(path.join(profile, "Default"), { recursive: true });
writeFileSync(path.join(profile, "Default", "Preferences"), JSON.stringify({ extensions: { ui: { developer_mode: true } } }));
const proc = spawn(
    await resolveBrowser(),
    ["--headless=new", `--user-data-dir=${profile}`, `--load-extension=${EXT_ROOT}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", "about:blank"],
    { stdio: "ignore" }
);
await chromeReady(profile);

let failed = 0;
const check = (name: string, ok: boolean, extra = "") => {
    if (!ok) failed++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? " — " + extra : ""}`);
};

let browser: any;
try {
    const [port] = readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n");
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 60000 });
    const ctx = browser.contexts()[0];
    const mgr = await ctx.newPage();
    await mgr.goto(`chrome-extension://${EXT_ID}/editor.html`);
    const send = (msg: any): Promise<any> => mgr.evaluate((m: any) => new Promise((r) => chrome.runtime.sendMessage(m, (x: any) => r(x ?? null))), msg);

    const code = `
        import { useEffect, useState } from "react";
        import { tweak } from "tangitweak";
        tweak.toastPane("card", (_t, ui) => {
            const [open, setOpen] = useState(false);
            const [picked, setPicked] = useState("");
            useEffect(() => {
                if (!open) return;
                return ui.onOutsideClick(() => setOpen(false));
            }, [open]);
            return (
                <div style={{ position: "relative" }}>
                    <div>PANE-OK {picked}</div>
                    <button id="open-menu" onClick={() => setOpen((v) => !v)}>Menu</button>
                    <button id="open-pop" popoverTarget="native-pop">Pop</button>
                    <div
                        id="native-pop"
                        popover="auto"
                        style={{ margin: 0, inset: "auto", position: "fixed", left: 40, top: 40, width: 160, height: 80, background: "#fff", border: "1px solid #888" }}
                    >
                        POPOVER-OPEN
                    </div>
                    {open ? (
                        <div
                            id="overflow-menu"
                            style={{
                                position: "absolute",
                                left: -140,
                                top: -150,
                                width: 220,
                                height: 140,
                                background: "#fff",
                                border: "1px solid #888",
                            }}
                        >
                            <button id="pick-item" onClick={() => { setPicked("PICKED-OUTSIDE-CARD"); setOpen(false); }}>Pick me</button>
                        </div>
                    ) : null}
                </div>
            );
        });
        tweak.onPage("*://127.0.0.1:${PORT}/*", () => {
            tweak.toast({
                id: "r",
                title: "Plain title",
                message: "Plain message",
                pane: "card",
                duration: "sticky",
            });
        });
    `;
    await saveTweak(send, "s_pane", "Pane Drag", code);
    await send({ type: "settleScripts" });
    await mgr.bringToFront();
    const grant = mgr.locator("#userscripts-grant");
    if (await grant.waitFor({ state: "visible", timeout: 5000 }).then(() => true, () => false)) await grant.click();
    const details = await ctx.newPage();
    await details.goto(`chrome://extensions/?id=${EXT_ID}`);
    const toggle = details.locator("extensions-toggle-row#allow-user-scripts");
    if ((await toggle.count()) && !(await toggle.evaluate((el: any) => el.checked))) await toggle.click();
    await details.close();
    await mgr.evaluate(() => window.dispatchEvent(new Event("focus")));
    await send({ type: "settleScripts" });

    const tab = await ctx.newPage();
    await tab.setViewportSize({ width: 1200, height: 800 });
    let paneLoads = 0;
    tab.on("framenavigated", (f: any) => {
        if (/overlay\.html/.test(f.url())) paneLoads++;
    });
    await tab.goto(`${ORIGIN}/`);
    const paneFrame = async () => {
        for (let i = 0; i < 50; i++) {
            for (const f of tab.frames()) {
                if (!/overlay\.html/.test(f.url())) continue;
                if (await f.getByText("PANE-OK").count().catch(() => 0)) return f;
            }
            await tab.waitForTimeout(100);
        }
        return null;
    };
    const first = await paneFrame();
    check("the pane draws in its toast", !!first);
    const loadsBefore = paneLoads;
    // the pane iframe is now full-viewport inside <tangitweak-ui>'s closed shadow root,
    // sibling to `.layer`; each toast's `.slot` has its own closed shadow root (`__tt` is
    // not attached in production, so inspect `.slot` and the pane's `.tt-pane` box directly)
    const toastLayout = async (f: any) => {
        const outer = await (await f.frameElement()).evaluate((n: Element) => {
            const hostShadow = n.getRootNode() as ShadowRoot;
            const slot = hostShadow.querySelector<HTMLElement>(".slot");
            return {
                viewport: { w: document.documentElement.clientWidth, h: document.documentElement.clientHeight },
                frame: n.getBoundingClientRect().toJSON(),
                slot: slot?.getBoundingClientRect().toJSON() ?? null,
                clipPath: getComputedStyle(n).clipPath,
            };
        });
        const inner = await f.evaluate(() => {
            const pane = document.querySelector<HTMLElement>(".tt-pane");
            const menu = document.querySelector<HTMLElement>("#overflow-menu");
            return {
                pane: pane?.getBoundingClientRect().toJSON() ?? null,
                menu: menu?.getBoundingClientRect().toJSON() ?? null,
            };
        });
        return { ...outer, ...inner };
    };
    if (first) {
        const at = await toastLayout(first);
        check(
            "the pane sits inside its toast card while its iframe spans the viewport",
            !!at.slot &&
                !!at.pane &&
                at.frame.width >= at.viewport.w - 2 &&
                at.frame.height >= at.viewport.h - 2 &&
                at.pane.top > at.slot.top + 16 &&
                at.pane.left >= at.slot.left &&
                at.pane.right <= at.slot.right + 1 &&
                at.pane.width > at.slot.width - 40,
            JSON.stringify({ viewport: at.viewport, slot: at.slot, pane: at.pane, frame: { w: at.frame.width, h: at.frame.height } }),
        );

        // open an overflowing menu positioned outside the toast card
        const slotBefore = at.slot!;
        await first.locator("#open-menu").click();
        await tab.waitForTimeout(150);
        const opened = await toastLayout(first);
        check(
            "an overflowing popup extends outside the toast card without stretching the card",
            !!opened.menu &&
                opened.menu.left < slotBefore.left - 20 &&
                opened.menu.top < slotBefore.top - 20 &&
                Math.abs((opened.slot?.height ?? 0) - slotBefore.height) <= 2,
            JSON.stringify({ slotBefore, slotAfter: opened.slot, menu: opened.menu }),
        );

        // click an item inside the overflowing menu using real page coordinates (proves clip-path expanded)
        const itemBox = await first.locator("#pick-item").boundingBox();
        if (itemBox) await tab.mouse.click(itemBox.x + itemBox.width / 2, itemBox.y + itemBox.height / 2);
        await tab.waitForTimeout(150);
        check(
            "clicking an item outside the toast card hits the popup",
            (await first.getByText("PICKED-OUTSIDE-CARD").count()) > 0,
        );

        // open the menu again, then click the page outside the toast and popup
        await first.locator("#open-menu").click();
        await tab.waitForTimeout(150);
        await tab.evaluate(() => {
            (window as any).__pageClicks = 0;
            document.querySelector("h1")!.addEventListener("click", () => (window as any).__pageClicks++);
        });
        const h1Box = await tab.locator("h1").boundingBox();
        await tab.mouse.click(h1Box!.x + 10, h1Box!.y + 10);
        await tab.waitForTimeout(150);
        const pageClicks = await tab.evaluate(() => (window as any).__pageClicks);
        check("clicks outside the toast and popup pass through to the page", pageClicks === 1, String(pageClicks));
        check("clicking the page fires ui.onOutsideClick and closes the popup", (await first.locator("#overflow-menu").count()) === 0);

        // open a native HTML popover="auto" positioned across the viewport, then click the page to light-dismiss it
        await first.locator("#open-pop").click();
        await tab.waitForTimeout(150);
        const popOpen = await first.evaluate(() => document.getElementById("native-pop")!.matches(":popover-open"));
        check("native HTML popover opens inside the pane", popOpen);
        await tab.mouse.click(h1Box!.x + 10, h1Box!.y + 10);
        await tab.waitForTimeout(150);
        const popClosed = await first.evaluate(() => !document.getElementById("native-pop")!.matches(":popover-open"));
        check("clicking the page light-dismisses native popover=\"auto\"", popClosed);
    }

    const corners = [
        [40, 40],
        [1160, 760],
    ];
    let moved = 0;
    for (let i = 0; i < 6; i++) {
        const f = await paneFrame();
        if (!f) break;
        const at = await toastLayout(f);
        if (!at.slot || !at.pane) break;
        // drag handle (`[part=source]`) sits in the top header strip above `.tt-pane`
        const bx = at.slot.left + 60;
        const by = at.slot.top + Math.max(8, (at.pane.top - at.slot.top) / 2);
        const [tx, ty] = corners[i % 2];
        await tab.mouse.move(bx, by);
        await tab.mouse.down();
        await tab.mouse.move(tx, ty, { steps: 8 });
        await tab.mouse.up();
        await tab.waitForTimeout(600);
        moved++;
    }
    check("dragged the toast between corners 6 times", moved === 6, String(moved));
    check("the pane is still drawn after 6 moves", !!(await paneFrame()));
    check("moving the toast doesn't reload its pane frame", paneLoads === loadsBefore, `loads ${loadsBefore} → ${paneLoads}`);
    const afterDrag = await paneFrame();
    if (afterDrag) {
        const at = await toastLayout(afterDrag);
        check(
            "after dragging, the pane re-anchors inside the moved toast card",
            !!at.slot && !!at.pane && Math.abs(at.pane.left - at.slot.left) < 30 && at.pane.top > at.slot.top && at.pane.bottom <= at.slot.bottom + 2,
            JSON.stringify({ slot: at.slot, pane: at.pane }),
        );

        // drag downward straight across the pane body (30 steps) from top-left to bottom-center:
        // verifies pointer capture (iframe doesn't steal pointerup) and compositor-only drag (no per-move pane.rect IPC storm)
        const bx = at.slot!.left + 60;
        const by = at.slot!.top + Math.max(8, (at.pane!.top - at.slot!.top) / 2);
        await tab.mouse.move(bx, by);
        await tab.mouse.down();
        await tab.mouse.move(40, 40, { steps: 6 });
        await tab.mouse.up();
        await tab.waitForTimeout(500);

        const atTop = await toastLayout(afterDrag);
        await afterDrag.evaluate(() => {
            const pane = document.querySelector<HTMLElement>(".tt-pane")!;
            (window as any).__dragStyleMut = 0;
            const mo = new MutationObserver(() => ((window as any).__dragStyleMut++));
            mo.observe(pane, { attributes: true, attributeFilter: ["style"] });
            (window as any).__dragMo = mo;
        });
        const sx = atTop.slot!.left + 60;
        const sy = atTop.slot!.top + Math.max(8, (atTop.pane!.top - atTop.slot!.top) / 2);
        await tab.mouse.move(sx, sy);
        await tab.mouse.down();
        await tab.mouse.move(600, 740, { steps: 30 });
        await tab.mouse.up();
        await tab.waitForTimeout(400);
        const dragStats = await afterDrag.evaluate(() => {
            (window as any).__dragMo?.disconnect();
            return { styleMut: (window as any).__dragStyleMut as number };
        });
        const end = await (await afterDrag.frameElement()).evaluate((n: Element) => {
            const st = (n.getRootNode() as ShadowRoot).querySelector<HTMLElement>(".stack");
            return { pos: st?.dataset.pos ?? null, dragging: !!st?.classList.contains("dragging") };
        });
        check(
            "dragging downward across the pane completes without losing pointer capture or flooding pane.rect",
            end.pos === "bottom-center" && !end.dragging && dragStats.styleMut <= 2,
            JSON.stringify({ end, dragStats }),
        );
    }

    // a debugger extension (Playwriter) that can't attach removes other extensions' frames, even in closed shadow roots
    const last = await paneFrame();
    if (last) {
        const el = await last.frameElement();
        await el.evaluate((n: Element) => n.remove());
        const warns = await mgr.evaluate(
            () =>
                new Promise<string[]>((done) => {
                    const out: string[] = [];
                    const port = chrome.runtime.connect({ name: "logs" });
                    port.onMessage.addListener((m: any) => m?.type === "log" && m.entry.level === "warn" && out.push(m.entry.message));
                    setTimeout(() => (port.disconnect(), done(out)), 700);
                })
        );
        const cdp = await ctx.newCDPSession(tab);
        let shown: string | null = null;
        for (let i = 0; i < 60; i++) {
            const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
            const texts: string[] = [];
            const walk = (n: any) => {
                if (n.nodeType === 3 && n.nodeValue) texts.push(n.nodeValue);
                for (const c of n.children ?? []) walk(c);
                for (const s of n.shadowRoots ?? []) walk(s);
            };
            walk(root);
            const joined = texts.join(" | ");
            if (joined.includes("Plain title") && joined.includes("Plain message")) {
                shown = "Plain title / Plain message";
                break;
            }
            await tab.waitForTimeout(50);
        }
        await cdp.detach().catch(() => {});
        check("a pane whose frame is removed shows the toast's title and message instead", shown === "Plain title / Plain message", String(shown));
        check(
            "the Log says the pane's frame was removed and names Debugger-friendly overlays",
            warns.some((w: string) => w.includes("toast pane") && w.includes("removed") && w.includes("Debugger-friendly overlays")),
            JSON.stringify(warns)
        );
    } else check("a pane frame to remove", false);

    // Debugger-friendly shadow panes at center positions: position: fixed popups must stay viewport-relative
    await tab.close();
    await deleteTweak(send, "Pane Drag");
    await send({ type: "toasts.setPrefs", prefs: { sites: {} } });
    await mgr.evaluate(() => new Promise<void>((r) => chrome.storage.local.set({ resDebuggerOverlays: true }, () => r())));
    const centerCode = `
        import { useEffect, useState } from "react";
        import { tweak } from "tangitweak";
        tweak.toastPane("fixed", (_t, ui) => {
            const [fixedAt, setFixedAt] = useState<{ x: number; y: number } | null>(null);
            const [picked, setPicked] = useState(0);
            useEffect(() => {
                if (!fixedAt) return;
                return ui.onOutsideClick(() => setFixedAt(null));
            }, [fixedAt]);
            return (
                <div id="fixed-root" data-picked={String(picked)}>
                    <button
                        id="open-fixed"
                        onClick={(e) => {
                            const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                            setFixedAt({ x: Math.round(r.left), y: Math.round(r.bottom + 4) });
                        }}
                    >
                        Fixed
                    </button>
                    <button id="move-bottom" onClick={() => { setFixedAt(null); ui.action("pos", "bottom-center"); }}>Move</button>
                    {fixedAt ? (
                        <div
                            id="fixed-menu"
                            style={{ position: "fixed", left: fixedAt.x, top: fixedAt.y, width: 160, height: 60, background: "#fff", border: "1px solid #888" }}
                        >
                            FIXED-POPUP
                            <button id="pick-fixed" onClick={() => setPicked((n) => n + 1)}>Pick</button>
                        </div>
                    ) : null}
                </div>
            );
        });
        tweak.onToastAction(({ actionId, value }) => {
            if (actionId === "pos") tweak.toast({ id: "c", title: "Center", pane: "fixed", duration: "sticky", style: { position: value as any } });
        });
        tweak.onPage("*://127.0.0.1:${PORT}/center*", () => {
            tweak.toast({ id: "c", title: "Center", pane: "fixed", duration: "sticky", style: { position: "top-center" } });
        });
    `;
    await saveTweak(send, "s_pane_center", "Pane Center", centerCode);
    await send({ type: "settleScripts" });
    const shadowTab = await ctx.newPage();
    await shadowTab.setViewportSize({ width: 1280, height: 800 });
    const cdpCenter = await ctx.newCDPSession(shadowTab);
    const findById = (n: any, id: string): any => {
        if (n.attributes) {
            for (let i = 0; i < n.attributes.length; i += 2) if (n.attributes[i] === "id" && n.attributes[i + 1] === id) return n;
        }
        for (const c of n.children ?? []) {
            const hit = findById(c, id);
            if (hit) return hit;
        }
        for (const s of n.shadowRoots ?? []) {
            const hit = findById(s, id);
            if (hit) return hit;
        }
        return null;
    };
    const findStackPos = (n: any): string | null => {
        if (n.attributes) {
            for (let i = 0; i < n.attributes.length; i += 2) if (n.attributes[i] === "data-pos") return n.attributes[i + 1];
        }
        for (const c of n.children ?? []) {
            const hit = findStackPos(c);
            if (hit) return hit;
        }
        for (const s of n.shadowRoots ?? []) {
            const hit = findStackPos(s);
            if (hit) return hit;
        }
        return null;
    };
    const boxOf = async (nodeId: number) => {
        const { model } = await cdpCenter.send("DOM.getBoxModel", { nodeId });
        const [x0, y0, x1, , , y2] = model.border;
        return { x: Math.round(x0), y: Math.round(y0), w: Math.round(x1 - x0), h: Math.round(y2 - y0) };
    };
    await shadowTab.goto(`${ORIGIN}/center`);
    for (const pos of ["top-center", "bottom-center"] as const) {
        if (pos === "bottom-center") {
            const { root } = await cdpCenter.send("DOM.getDocument", { depth: -1, pierce: true });
            const mv = findById(root, "move-bottom");
            const mvBox = mv ? await boxOf(mv.nodeId) : null;
            if (mvBox) await shadowTab.mouse.click(mvBox.x + mvBox.w / 2, mvBox.y + mvBox.h / 2);
        }
        let btnNode: any = null;
        let stackPos: string | null = null;
        for (let i = 0; i < 40; i++) {
            const { root } = await cdpCenter.send("DOM.getDocument", { depth: -1, pierce: true });
            btnNode = findById(root, "open-fixed");
            stackPos = findStackPos(root);
            if (btnNode && stackPos === pos) break;
            await shadowTab.waitForTimeout(100);
        }
        const btnBox = btnNode ? await boxOf(btnNode.nodeId) : null;
        if (btnBox) {
            await shadowTab.mouse.click(btnBox.x + btnBox.w / 2, btnBox.y + btnBox.h / 2);
            await shadowTab.waitForTimeout(150);
        }
        const { root } = await cdpCenter.send("DOM.getDocument", { depth: -1, pierce: true });
        const menuNode = findById(root, "fixed-menu");
        const menuBox = menuNode ? await boxOf(menuNode.nodeId) : null;
        const expected = btnBox ? { x: btnBox.x, y: btnBox.y + btnBox.h + 4 } : null;
        check(
            `shadow pane at ${pos} keeps position: fixed popups anchored to viewport coordinates`,
            stackPos === pos && !!menuBox && !!expected && Math.abs(menuBox.x - expected.x) <= 2 && Math.abs(menuBox.y - expected.y) <= 2,
            JSON.stringify({ stackPos, actual: menuBox, expected }),
        );
        if (pos === "top-center") {
            const pickNode = findById(root, "pick-fixed");
            const pickBox = pickNode ? await boxOf(pickNode.nodeId) : null;
            if (pickBox) {
                await shadowTab.mouse.click(pickBox.x + pickBox.w / 2, pickBox.y + pickBox.h / 2);
                await shadowTab.waitForTimeout(150);
            }
            const afterPick = (await cdpCenter.send("DOM.getDocument", { depth: -1, pierce: true })).root;
            const stillOpen = !!findById(afterPick, "fixed-menu");
            const rootNode = findById(afterPick, "fixed-root");
            const pickedAttr = rootNode?.attributes?.[rootNode.attributes.indexOf("data-picked") + 1] ?? null;
            check(
                "clicking inside a shadow pane popup does not trigger ui.onOutsideClick",
                stillOpen && pickedAttr === "1",
                JSON.stringify({ stillOpen, pickedAttr }),
            );
            // clicking the page outside (even with stopPropagation) must close the popup
            await shadowTab.evaluate(() => {
                const h1 = document.querySelector("h1")!;
                h1.addEventListener("pointerdown", (e) => e.stopPropagation());
            });
            const h1Box = await shadowTab.locator("h1").boundingBox();
            if (h1Box) {
                await shadowTab.mouse.click(h1Box.x + 10, h1Box.y + 10);
                await shadowTab.waitForTimeout(150);
            }
            const afterPage = (await cdpCenter.send("DOM.getDocument", { depth: -1, pierce: true })).root;
            check(
                "clicking outside a shadow pane triggers ui.onOutsideClick even when the page stops propagation",
                !findById(afterPage, "fixed-menu"),
            );
        }
    }
    await cdpCenter.detach().catch(() => {});
    await shadowTab.close();
    await mgr.evaluate(() => new Promise<void>((r) => chrome.storage.local.set({ resDebuggerOverlays: false }, () => r())));
    await deleteTweak(send, "Pane Center");
} catch (err) {
    console.error("E2E ERROR:", err);
    failed++;
} finally {
    await browser?.close().catch(() => {});
    proc.kill();
    server.close();
    await new Promise((r) => setTimeout(r, 500));
    try {
        rmSync(profile, { recursive: true, force: true });
    } catch {}
}

if (failed > 0) {
    console.error(`\n${failed} checks failed`);
    process.exit(1);
}
console.log("\nAll toast pane e2e checks passed!");

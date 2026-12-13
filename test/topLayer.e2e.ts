/**
 * Standalone MV3 Chromium e2e: an onOverlay draws in the browser's top layer,
 * above a page's highest z-index and its popovers, and `ctx.modal(true)` makes
 * it clickable above a page's modal dialog while the page is inert.
 *
 * Usage: npm run build && PATH="$(mise where node@24.22.0)/bin:$PATH" npx tsx test/topLayer.e2e.ts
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
    res.end(`<!doctype html><html><head><title>Shop</title></head><body style="margin:0;height:100vh">
<button id="behind" onclick="window.behindClicks++">behind</button>
<div id="cover" hidden style="position:fixed;right:0;bottom:0;width:300px;height:200px;z-index:2147483647;background:#eee"></div>
<div id="pop" popover="manual" style="position:fixed;inset:auto 0 0 0;margin:0;width:auto;height:200px">POP</div>
<dialog id="pd"><button id="pagebtn" onclick="window.pageClicks++">page</button></dialog>
<script>window.pageClicks=0;window.behindClicks=0</script>
</body></html>`);
});
await new Promise((r) => server.listen(PORT, "127.0.0.1", r as () => void));

const profile = mkdtempSync(path.join(tmpdir(), "tt-top-e2e-"));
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
        import { tweak } from "tangitweak";
        import { useState } from "react";
        tweak.onOverlay("*://127.0.0.1:${PORT}/*", (ctx) => {
            let on = false;
            ctx.shortcut("Alt+M", () => { on = !on; ctx.modal(on); });
            function Btn() {
                const [n, setN] = useState(0);
                return <button id="ov" onClick={() => setN(n + 1)} style={{ position: "fixed", right: 16, bottom: 16, width: 120, height: 40 }}>OV {n}</button>;
            }
            ctx.mount(<Btn />);
        });
    `;
    await saveTweak(send, "s_top", "Top Layer", code);
    await saveTweak(
        send,
        "s_top_safe",
        "Top Layer Safe",
        `
        import { tweak } from "tangitweak";
        tweak.onOverlay({ url: "*://127.0.0.1:${PORT}/*", debuggerSafe: true }, (ctx) => {
            ctx.mount(<button style={{ position: "fixed", left: 16, bottom: 16, width: 120, height: 40 }}>SAFE</button>);
            ctx.modal(true);
        });
    `
    );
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
    await tab.goto(`${ORIGIN}/`);
    const ovFrame = async () => {
        for (let i = 0; i < 80; i++) {
            for (const f of tab.frames()) if (/overlay\.html/.test(f.url()) && (await f.locator("#ov").count().catch(() => 0))) return f;
            await tab.waitForTimeout(100);
        }
        return null;
    };
    const f = await ovFrame();
    check("the overlay draws", !!f);
    if (f) {
        const ov = f.locator("#ov");
        const b = (await ov.boundingBox())!;
        const at = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
        // the frame takes clicks once it has reported where its button is
        const fe = await f.frameElement();
        for (let i = 0; i < 150 && !(await fe.evaluate((n: any) => n.style.clipPath.startsWith("path"))); i++) await tab.waitForTimeout(100);
        const label = () => ov.textContent();
        // each click checks its own count (one lost click doesn't fail the ones after it)
        const clicks = async () => Number((await label())?.replace("OV ", ""));
        const clickOv = async () => {
            const before = await clicks();
            await tab.mouse.click(at.x, at.y);
            for (let i = 0; i < 20 && (await clicks()) === before; i++) await tab.waitForTimeout(50);
            return (await clicks()) === before + 1;
        };
        const hit = () => tab.evaluate(([x, y]: number[]) => { const e = document.elementFromPoint(x, y); return e ? e.tagName + (e.id ? "#" + e.id : "") : ""; }, [at.x, at.y]);

        // the page puts a max z-index box over the corner after the overlay is up
        await tab.evaluate(() => document.getElementById("cover")!.hidden = false);
        check("the overlay is above a page box with the highest z-index", (await clickOv()) && (await hit()) === "TANGITWEAK-UI", `${await label()}, page hit ${await hit()}`);

        // the page opens a popover over the corner
        await tab.evaluate(() => { document.getElementById("cover")!.hidden = true; document.getElementById("pop")!.showPopover(); });
        check("the overlay is above a page popover opened later", (await clickOv()) && (await hit()) === "TANGITWEAK-UI", `${await label()}, page hit ${await hit()}`);
        await tab.waitForFunction(() => document.elementFromPoint(76, 800 - 36)?.tagName === "TANGITWEAK-MOUNT", null, { timeout: 5000 }).catch(() => {});
        const safeHit = await tab.evaluate(() => document.elementFromPoint(76, 800 - 36)?.tagName);
        check("a debugger-safe overlay is above a page popover opened later", safeHit === "TANGITWEAK-MOUNT", String(safeHit));
        await tab.evaluate(() => document.getElementById("pop")!.hidePopover());
        const warns = await mgr.evaluate(
            () =>
                new Promise<string[]>((done) => {
                    const out: string[] = [];
                    const port = chrome.runtime.connect({ name: "logs" });
                    port.onMessage.addListener((m: any) => m?.type === "log" && m.entry.level === "warn" && out.push(m.entry.message));
                    setTimeout(() => (port.disconnect(), done(out)), 500);
                })
        );
        check("ctx.modal in a debugger-safe overlay warns in the Log", warns.some((w: string) => w.includes("ctx.modal does nothing in a debugger-safe overlay")), JSON.stringify(warns));

        // non-modal: the page stays interactive
        await tab.click("#behind");
        check("without ctx.modal the page takes clicks", (await tab.evaluate(() => (window as any).behindClicks)) === 1);

        // the page opens its own modal dialog
        await tab.evaluate(() => (document.getElementById("pd") as HTMLDialogElement).showModal());
        await tab.keyboard.press("Alt+M");
        await tab.waitForTimeout(300);
        check("ctx.modal(true) makes the overlay clickable above a page modal dialog", await clickOv(), `${await label()}`);
        const pb = (await tab.locator("#pagebtn").boundingBox())!;
        await tab.mouse.click(pb.x + pb.width / 2, pb.y + pb.height / 2);
        check("ctx.modal(true) makes the page inert", (await tab.evaluate(() => (window as any).pageClicks)) === 0);
        await tab.keyboard.press("Escape");
        await tab.waitForTimeout(200);
        check("Escape doesn't close the overlay's modal", await clickOv(), `${await label()}`);

        await tab.keyboard.press("Alt+M");
        await tab.waitForTimeout(300);
        await tab.mouse.click(pb.x + pb.width / 2, pb.y + pb.height / 2);
        check("ctx.modal(false) gives the page back", (await tab.evaluate(() => (window as any).pageClicks)) === 1);
        await tab.mouse.click(at.x, at.y);
        check("after ctx.modal(false) the overlay still draws", (await ov.count()) === 1);
    }
    await deleteTweak(send, "Top Layer");
    await deleteTweak(send, "Top Layer Safe");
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
console.log("\nAll top layer e2e checks passed!");

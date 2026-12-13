/**
 * Standalone MV3 Chromium e2e: the popup's recent alerts under a tweak. One
 * still in its tab (timed out into the corner's pill) reads "open", one whose
 * tab closed reads "closed" and is dimmed, and Clear empties the list. Saves the popup to
 * popup-alerts.png in the temp folder.
 *
 * Usage: npm run build && PATH="$(mise where node@24.22.0)/bin:$PATH" npx tsx test/popupAlerts.e2e.ts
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

const profile = mkdtempSync(path.join(tmpdir(), "tt-alerts-e2e-"));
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
        tweak.onPage("*://127.0.0.1:${PORT}/*", () => {
            if (location.search === "?a") tweak.toast({ id: "old", title: "Price dropped to $40", kind: "success", duration: "sticky" });
            if (location.search === "?b") tweak.toast({ id: "up", title: "Back in stock", duration: 800 });
        });
    `;
    await saveTweak(send, "s_clear", "Price watch", code);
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

    // closing its tab closes "Price dropped"; "Back in stock" times out into the corner's pill and stays open
    const tabA = await ctx.newPage();
    await tabA.goto(`${ORIGIN}/?a`);
    // the first page can beat the userScripts grant: reload until the toast shows
    for (let i = 0; i < 10 && !(await send({ type: "toasts.history" })).result?.s_clear?.length; i++) {
        await tabA.waitForTimeout(1500);
        if (i % 3 === 2) await tabA.reload();
    }
    await tabA.close();
    // a new toast id waits out the 10 s burst limit
    await new Promise((r) => setTimeout(r, 10000));
    const tab = await ctx.newPage();
    await tab.goto(`${ORIGIN}/?b`);
    await tab.bringToFront();
    await tab.waitForTimeout(2000);
    const popup = await ctx.newPage();
    await popup.setViewportSize({ width: 380, height: 300 });
    await popup.goto(`chrome-extension://${EXT_ID}/popup.html`);
    await popup.getByLabel("Toggle details").first().click();
    const row = (t: string) => popup.locator(".toast-history li", { hasText: t });
    await row("Back in stock").waitFor({ timeout: 5000 });
    check("an alert still in its tab (timed out into the pill) reads open", /, open/.test(await row("Back in stock").innerText()) && (await row("Back in stock").getAttribute("class")) === "live");
    check("an alert whose tab closed reads closed, dimmed", /closed/.test(await row("Price dropped").innerText()) && (await row("Price dropped").getAttribute("class")) === "past");
    await popup.screenshot({ path: path.join(tmpdir(), "popup-alerts.png") });
    await popup.getByRole("button", { name: "Clear" }).click();
    await popup.waitForTimeout(500);
    check("Clear empties the list", (await popup.locator(".toast-history li").count()) === 0 && Object.keys((await send({ type: "toasts.history" })).result).length === 0);
    await deleteTweak(send, "Price watch");
    console.log(failed ? `${failed} FAILED` : "ALL PASS");
} finally {
    await browser?.close().catch(() => {});
    proc.kill();
    server.close();
    try {
        rmSync(profile, { recursive: true, force: true });
    } catch {}
}
process.exit(failed ? 1 : 0);

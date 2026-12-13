/**
 * The MV3 Chrome e2e suites' setup: the test server (every suite's routes),
 * Chrome with dist-chrome loaded in a fresh profile, and teardown. Each suite
 * file is one `runMv3(...)`: suites share no browser state, so they run in
 * parallel (scripts/e2e.mjs).
 */
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { chromium } from "playwright-core";
import { resolveBrowser } from "./browserSetup";
import { rulesServerRoute } from "./rulesE2e";
import { foldersServerRoute } from "./foldersE2e";
import { overlayServerRoute } from "./overlayE2e";
import { packagesServerRoute } from "./packagesE2e";
import { chromeReady, freePort, makeCheck } from "./e2eChrome";
import { startCoverage } from "./e2eCoverage";
import { deleteTweak, saveTweak } from "./e2eTweak";

export const EXT_ROOT = path.join(new URL("..", import.meta.url).pathname, "dist-chrome");
/** unpacked extension id = sha256 of the absolute path (hex digits → a-p) */
export const EXT_ID = crypto.createHash("sha256").update(EXT_ROOT, "utf8").digest("hex").split("").map((c) => String.fromCharCode(parseInt(c, 16) + 97)).join("").slice(0, 32);

export type Check = (name: string, ok: boolean, extra?: string) => void;

export interface Mv3 {
    /** the browser context (the profile): pages, service workers, CDP sessions */
    ctx: any;
    browser: any;
    extId: string;
    PORT: number;
    /** the test server, `http://127.0.0.1:<PORT>` (`http://localhost:<PORT>` is the same server on another origin) */
    ORIGIN: string;
    check: Check;
}

function testServer(port: number): http.Server {
    const origin = `http://127.0.0.1:${port}`;
    return http.createServer((req: http.IncomingMessage, res: http.ServerResponse) => {
        if (rulesServerRoute(req, res, origin)) return;
        if (foldersServerRoute(req, res, origin)) return;
        if (overlayServerRoute(req, res, origin)) return;
        if (packagesServerRoute(req, res, origin)) return;
        if (req.url?.startsWith("/data")) {
            res.writeHead(200, { "content-type": "application/json" });
            return res.end(JSON.stringify({ value: "ORIGINAL" }));
        }
        if (req.url?.startsWith("/app.js")) {
            res.writeHead(200, { "content-type": "text/javascript" });
            return res.end('window.__marker = "ORIGINAL-MARKER";');
        }
        if (req.url?.startsWith("/lazy.js")) {
            res.writeHead(200, { "content-type": "text/javascript" });
            return res.end('window.__lazy = "ORIGINAL-LAZY";');
        }
        if (req.url?.startsWith("/auto.js")) {
            res.writeHead(200, { "content-type": "text/javascript" });
            return res.end('window.__auto = "ORIGINAL-AUTO";');
        }
        if (req.url?.startsWith("/gz.js")) {
            res.writeHead(200, { "content-type": "text/javascript", "content-encoding": "gzip" });
            return res.end(zlib.gzipSync('window.__gz = "ORIGINAL-GZ";'));
        }
        if (req.url?.startsWith("/page-xo")) {
            // the user's shape: page on one origin, scripts from a CDN origin
            // (localhost ≠ 127.0.0.1), one parser-inserted + one lazy chunk;
            // the delay stands in for real network latency
            const cdn = `http://localhost:${port}`;
            setTimeout(() => {
                res.writeHead(200, { "content-type": "text/html" });
                res.end(`<html><body><script src="${cdn}/app.js?v=1"></script><script src="${cdn}/gz.js"></script><script src="${cdn}/auto.js"></script><script>setTimeout(()=>{const s=document.createElement('script');s.src='${cdn}/lazy.js';document.head.appendChild(s);},2500)</script></body></html>`);
            }, 150);
            return;
        }
        if (req.url?.startsWith("/page-script")) {
            setTimeout(() => {
                res.writeHead(200, { "content-type": "text/html" });
                res.end('<html><body><script src="/app.js"></script></body></html>');
            }, 150); // stands in for real network latency (attach happens at onBeforeNavigate)
            return;
        }
        if (req.url?.startsWith("/page-race")) {
            // zero-latency page + script: can lose the race against the attach
            res.writeHead(200, { "content-type": "text/html" });
            return res.end('<html><body><script src="/race.js"></script></body></html>');
        }
        if (req.url?.startsWith("/doc-cold")) {
            // zero-latency page whose OWN html a script rewrites
            res.writeHead(200, { "content-type": "text/html" });
            return res.end("<html><head><title>DOC-ORIGINAL</title></head><body>DOC-ORIGINAL</body></html>");
        }
        if (req.url?.startsWith("/race.js")) {
            res.writeHead(200, { "content-type": "text/javascript" });
            return res.end('window.__race = "ORIGINAL-RACE";');
        }
        if (req.url?.startsWith("/page")) {
            res.writeHead(200, { "content-type": "text/html" });
            return res.end(`<html><body><script>setTimeout(()=>{fetch('/data').then(r=>r.json()).then(j=>{document.body.setAttribute('data-result', j.value);document.title='DONE:'+j.value;});},300)</script></body></html>`);
        }
        res.writeHead(404);
        res.end();
    });
}

/**
 * Starts the server and Chrome, runs `body`, tears down and exits with 1 if
 * a check failed or `body` threw. `watchdogMs`: the whole suite's limit.
 */
export async function runMv3(body: (h: Mv3) => Promise<void>, opts: { watchdogMs?: number } = {}): Promise<never> {
    const PORT = await freePort();
    const ORIGIN = `http://127.0.0.1:${PORT}`;
    const server = testServer(PORT);
    await new Promise((r) => server.listen(PORT, "127.0.0.1", r as () => void));

    const profile = mkdtempSync(path.join(tmpdir(), "reso-mv3-"));
    // chrome.userScripts (isolated onPage code) needs Developer mode before Chrome
    // 138 — on in the profile up front; the optional permission is granted
    // through the Editor's banner (grantUserScripts) and (138+) its "Allow
    // User Scripts" switch on chrome://extensions
    mkdirSync(path.join(profile, "Default"), { recursive: true });
    writeFileSync(path.join(profile, "Default", "Preferences"), JSON.stringify({ extensions: { ui: { developer_mode: true } } }));
    const proc = spawn(
        await resolveBrowser(),
        ["--headless=new", `--user-data-dir=${profile}`, `--load-extension=${EXT_ROOT}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", "about:blank"],
        { stdio: "ignore" }
    );
    await chromeReady(profile);
    setTimeout(() => {
        console.log("FAIL  global watchdog timeout");
        process.exit(1);
    }, opts.watchdogMs ?? 360000);

    const { check, failed } = makeCheck();
    let threw = false;
    let browser: any;
    let coverage: { finish(): Promise<void> } | null = null;
    try {
        const [port] = readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n");
        browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 90000 });
        const ctx = browser.contexts()[0];
        coverage = startCoverage({ ctx, extId: EXT_ID, devtoolsPort: port, suite: path.basename(process.argv[1] ?? "suite", ".e2e.ts") });
        await body({ ctx, browser, extId: EXT_ID, PORT, ORIGIN, check });
    } catch (e) {
        threw = true;
        console.log("FAIL  exception —", e);
    } finally {
        await coverage?.finish().catch((e) => console.log("coverage:", e));
        await browser?.close().catch(() => {});
        proc.kill();
        server.close();
        try {
            rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 });
        } catch {}
    }
    process.exit(threw || failed() ? 1 : 0);
}

/** an extension page's `chrome.runtime.sendMessage`, resolving its answer */
export const pageSend =
    (page: any) =>
    (msg: any): Promise<any> =>
        page.evaluate((m: any) => new Promise((r) => chrome.runtime.sendMessage(m, (x: any) => r(x ?? null))), msg);

/** opens the Editor and waits for Monaco */
export async function openEditor(ctx: any, extId: string): Promise<any> {
    const page = await ctx.newPage();
    await page.goto(`chrome-extension://${extId}/editor.html`);
    await page.waitForFunction(() => (window as any).monaco?.editor.getEditors().length === 1, null, { timeout: 20000 });
    return page;
}

/**
 * Turns user scripts on the way a user does: the Editor's banner asks for the
 * permission, then (Chrome 138+) the "Allow User Scripts" switch on the
 * extension's details page. The banner shows once a tweak has onPage or
 * onSite code, so save one first.
 */
export async function grantUserScripts(ctx: any, editor: any, extId: string): Promise<void> {
    await editor.bringToFront();
    // the banner (and its button: the request needs a click) shows once there's onSite or onPage code
    const shown = await editor.waitForSelector("#userscripts-grant", { timeout: 1500 }).then(() => true, () => false);
    const send = (m: any): Promise<any> => editor.evaluate((x: any) => new Promise((r) => chrome.runtime.sendMessage(x, (y: any) => r(y ?? null))), m);
    if (!shown) await saveTweak(send, "s_grant", "grant", 'import { tweak } from "tangitweak";\ntweak.onSite({ url: "*://grant.invalid/*" }, () => {});\n');
    await editor.click("#userscripts-grant", { timeout: 8000 });
    const details = await ctx.newPage();
    await details.goto(`chrome://extensions/?id=${extId}`);
    const toggle = details.locator("extensions-toggle-row#allow-user-scripts");
    if ((await toggle.count()) && !(await toggle.evaluate((el: any) => el.checked))) await toggle.click();
    await details.close();
    // back in the Editor: focus re-checks (headless fires no focus event on its own)
    await editor.bringToFront();
    await editor.evaluate(() => window.dispatchEvent(new Event("focus")));
    if (!shown) await deleteTweak(send, "grant");
}

/** test hooks on the service worker's chrome.userScripts: a failed injection, or none at all */
export function userScriptsFaults(ctx: any, extId: string) {
    const worker = () => ctx.serviceWorkers().find((x: any) => x.url().includes(extId));
    return {
        async failNextRun(): Promise<boolean> {
            const w = worker();
            if (!w) return false;
            await w.evaluate(() => {
                const us: any = (chrome as any).userScripts;
                const run = us.execute.bind(us);
                us.execute = () => {
                    us.execute = run;
                    return Promise.reject(new Error("dropped"));
                };
            });
            return true;
        },
        async withoutExecute(fn: () => Promise<void>): Promise<boolean> {
            const w = worker();
            if (!w) return false;
            await w.evaluate(() => {
                const us: any = (chrome as any).userScripts;
                (globalThis as any).__savedUsExecute = us.execute;
                us.execute = undefined;
            });
            try {
                await fn();
            } finally {
                await w.evaluate(() => {
                    const us: any = (chrome as any).userScripts;
                    if ((globalThis as any).__savedUsExecute) us.execute = (globalThis as any).__savedUsExecute;
                    delete (globalThis as any).__savedUsExecute;
                });
            }
            return true;
        },
    };
}

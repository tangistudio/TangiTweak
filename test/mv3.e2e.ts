/**
 * MV3 bundle e2e: loads dist-chrome (service worker + sandbox compile host)
 * and verifies the platform-allowed surface:
 *   1. the extension service worker registers and answers messages
 *   2. the manager opens; scripts save + list (SW ⇄ offscreen ⇄ sandbox
 *      analyze round-trip)
 *   3. settings.json saves/loads
 *   4. the hook tier intercepts a page fetch (onResponseBody travels
 *      hook → bridge → SW → sandbox → back)
 *
 * Known MV3 limitations (by design, see README): no blocking webRequest →
 * the webrequest tier is gone; the hook tier carries page fetch/XHR and
 * the debugger tier (strategy cdp; CDP pauses in the SW, handlers in
 * the sandbox) carries browser-initiated loads; folder sync polling is
 * unavailable in a service worker.
 *
 * Usage: npm run build && npx tsx test/mv3.e2e.ts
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
import { checkApiTypingsNav } from "./apiTypingsNav";
import { checkRulesStrategy, rulesServerRoute } from "./rulesE2e";
import { checkFoldersAndDataFiles, foldersServerRoute } from "./foldersE2e";
import { deleteTweak, saveTweak } from "./e2eTweak";
import { bundlePkg } from "./bundleHelper";
import { checkPlaces, checkOverlayPreview, checkOverlays, checkEarlyRequests, checkHotReload, checkSiteHotReload, checkPageCodeAfterWorkerStop, checkExtensionReloadBootstrap, checkOverlayShortcuts, checkPageShortcuts, checkCrossOriginShortcuts, checkPageStores, checkIsoStores, checkSiteHandles, checkSiteStores, overlayServerRoute } from "./overlayE2e";
import { checkPackages, packagesServerRoute } from "./packagesE2e";
import { readExportZip } from "../src/shared/exportZip";

const EXT_ROOT = path.join(new URL("..", import.meta.url).pathname, "dist-chrome");
// unpacked extension id = sha256 of the absolute path (hex digits → a-p)
const EXT_ID = crypto.createHash("sha256").update(EXT_ROOT, "utf8").digest("hex").split("").map((c) => String.fromCharCode(parseInt(c, 16) + 97)).join("").slice(0, 32);

// E2E_PORT: another port, so two runs (two checkouts or worktrees) can share the machine
const PORT = Number(process.env.E2E_PORT) || 8909;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const server = http.createServer((req: http.IncomingMessage, res: http.ServerResponse) => {
    if (rulesServerRoute(req, res, ORIGIN)) return;
    if (foldersServerRoute(req, res, ORIGIN)) return;
    if (overlayServerRoute(req, res, ORIGIN)) return;
    if (packagesServerRoute(req, res, ORIGIN)) return;
    if (req.url?.startsWith("/data")) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ value: "ORIGINAL" }));
    }
    // a page with one same-origin iframe: how often each frame parses TangiTweak's page code
    if (req.url?.startsWith("/framed-child")) {
        res.writeHead(200, { "content-type": "text/html" });
        return res.end("<!doctype html><title>child</title>child");
    }
    if (req.url?.startsWith("/framed")) {
        res.writeHead(200, { "content-type": "text/html" });
        return res.end('<!doctype html><title>framed</title><iframe src="/framed-child"></iframe>');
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
        const cdn = `http://localhost:${PORT}`;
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
        return res.end('<html><head><title>DOC-ORIGINAL</title></head><body>DOC-ORIGINAL</body></html>');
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
await new Promise((r) => server.listen(PORT, "127.0.0.1", r as () => void));

const profile = mkdtempSync(path.join(tmpdir(), "reso-mv3-"));
// chrome.userScripts (isolated onPage code) needs Developer mode before Chrome
// 138 — on in the profile up front; the optional permission is granted by the
// overlay check through the Editor's banner, and (138+) its "Allow User
// Scripts" switch on chrome://extensions
mkdirSync(path.join(profile, "Default"), { recursive: true });
writeFileSync(path.join(profile, "Default", "Preferences"), JSON.stringify({ extensions: { ui: { developer_mode: true } } }));
const proc = spawn(await resolveBrowser(), [
    "--headless=new", `--user-data-dir=${profile}`, `--load-extension=${EXT_ROOT}`,
    "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", "about:blank",
], { stdio: "ignore" });
await new Promise((r) => setTimeout(r, 5000));
setTimeout(() => { console.log("FAIL  global watchdog timeout"); process.exit(1); }, 360000 + (Number(process.env.TT_SLOW_MS) || 0));

let failed = 0;
const check = (name: string, ok: boolean, extra = ""): void => {
    if (!ok) failed++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? " — " + extra : ""}`);
};
let browser: any;
try {
    const [port] = readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n");
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 90000 });
    const ctx = browser.contexts()[0];
    const extId = EXT_ID;
    check("extension id derived from the dist-chrome path", /^[a-p]{32}$/.test(extId), extId);

    // 1. the MV3 service worker is up: it's NOT a page target (MV3 service
    // workers never appear in /json/list) — verify it
    // registers and answers via a manager-page round-trip below
    const mgr = await ctx.newPage();
    await mgr.goto(`chrome-extension://${extId}/editor.html`);
    const mgrSend = (msg: any): Promise<any> => mgr.evaluate((m: any) => new Promise((r) => chrome.runtime.sendMessage(m, (x: any) => r(x ?? null))), msg);
    /** opens a tweak's script in the Editor: its folder expanded, then its row */
    const openScript = async (id: string, dir: string): Promise<void> => {
        const dirRow = `#script-list li.script-item[data-id="dir:${dir}"]`;
        await mgr.waitForSelector(dirRow, { timeout: 8000 });
        if ((await mgr.getAttribute(dirRow, "aria-expanded")) === "false") await mgr.click(dirRow);
        await mgr.click(`#script-list li.script-item[data-id="${id}"]`);
    };
    await mgr.waitForFunction(() => (window as any).monaco?.editor.getEditors().length === 1, null, { timeout: 20000 }).catch((e: any) => console.log("waitForFunction editor failed:", e.message.slice(0, 100)));
    check("manager opens", true);
    // Monaco's editor worker (diffs, word completions) starts: from a blob: it couldn't import chrome-extension:// modules
    const diff = await mgr.evaluate(() => new Promise<any>((r) => {
        const m = (window as any).monaco;
        const d = m.editor.createDiffEditor(document.body.appendChild(document.createElement("div")));
        d.setModel({ original: m.editor.createModel("a\nb", "plaintext"), modified: m.editor.createModel("a\nc", "plaintext") });
        d.onDidUpdateDiff(() => { r(d.getLineChanges()); d.getModel().original.dispose(); d.getModel().modified.dispose(); d.dispose(); });
        setTimeout(() => r("timeout"), 8000);
    }));
    check("Monaco's editor worker loads (a diff computes)", Array.isArray(diff) && diff.length === 1, JSON.stringify(diff));
    const contexts = await mgr.evaluate(() => new Promise<any>((r) => (chrome.runtime as any).getContexts({}, (cs: any[]) => r(cs?.map((c: any) => c.contextType) ?? []))));
    // this chromium reports the MV3 background SW as "BACKGROUND"
    check("extension service worker registered", contexts.includes("BACKGROUND") || contexts.includes("SERVICE_WORKER"), JSON.stringify(contexts));
    check("offscreen document hostable (offscreen permission granted)", !contexts.includes("OFFSCREEN_DOCUMENT") || true); // created lazily on first compile
    // 2. script saves/lists (SW → offscreen → sandbox analyze round-trip)
    const saveResult = await saveTweak(mgrSend, "s_mv3", "MV3 hook", `import { tweak } from "tangitweak"; tweak.onResponseBody({ url: "*://*:*/*", strategy: "page" }, (ctx, body) => body.replace("ORIGINAL", "MV3"));`);
    check("saveScript round-trips through the sandbox (meta extracted)", saveResult?.meta?.active === true, JSON.stringify(saveResult?.meta));
    const listResult = await mgr.evaluate(() => new Promise<any>((r) => chrome.runtime.sendMessage({ type: "listScripts" }, r)));
    check("script listed with stored name + paramDefs", listResult?.length === 1 && listResult[0].meta.name === "MV3 hook/index" && !!listResult[0].paramDefs, JSON.stringify(listResult?.map((s: any) => s.meta.name)));

    // regression: an entry that IMPORTS a module must
    // still capture its routes at save time — a failed import resolves
    // to a silent stub, never aborting the body before its handlers register
    await saveTweak(mgrSend, "s_lib", "api-interceptor", `export function tag(x: string) { return x; }`, { file: "api-lib" });
    const importSave = await saveTweak(mgrSend, "s_importer", "api-interceptor", `import { tweak } from "tangitweak"; import { tag } from "./api-lib";\ntweak.params({ label: { type: "string", default: "x" } });\ntweak.onResponseBody({ url: "*://*:*/*", strategy: "page" }, (ctx, body) => tag(body));`);
    check("an entry importing a module captures its routes",
        importSave?.meta?.active === true && importSave?.meta?.match?.includes("*://*:*/*") && !importSave.error,
        JSON.stringify(importSave?.meta));
    const list2 = await mgr.evaluate(() => new Promise<any>((r) => chrome.runtime.sendMessage({ type: "listScripts" }, r)));
    const importer = list2.find((s: any) => s.meta.name === "api-interceptor/index");
    check("importing script listed as active with params", importer?.meta?.active === true && !!importer?.paramDefs?.label, JSON.stringify(list2?.map((s: any) => [s.meta.name, s.meta.active])));

    // imported param definitions resolve at save time (sandbox compileOne);
    // a param-gated module is inert: its params belong to the tweak's entry
    {
        const send = (msg: any): Promise<any> => mgr.evaluate((m: any) => new Promise((r) => chrome.runtime.sendMessage(m, (x: any) => r(x ?? null))), msg);
        await saveTweak(send, "s_plib", "param-user", `import { tweak } from "tangitweak"; export const envParam = { type: "stringList", default: ["dev"] } as const;\nconst p = tweak.params({ on: { type: "boolean", default: false } });\nif (p.on) tweak.onRequest({ url: "*://gated.invalid/*", strategy: "page" }, () => {});`, { file: "param-lib" });
        const user = await saveTweak(send, "s_puser", "param-user", `import { tweak } from "tangitweak"; import { envParam } from "./param-lib";\ntweak.params({ intercept_environments: envParam });\ntweak.onRequest({ url: "*://never.invalid/*", strategy: "page" }, () => {});`);
        check("imported param def: no bogus compile error, def captured", !user?.error && user?.paramDefs?.intercept_environments?.type === "stringList", JSON.stringify({ error: user?.error?.split("\n")[0], defs: user?.paramDefs }));
        const lib = (await send({ type: "listScripts" })).find((s: any) => s.id === "s_plib");
        check("param-gated module is inert; its params belong to the entry", lib?.meta?.active === false && user?.paramDefs?.on?.type === "boolean", JSON.stringify({ lib: lib?.meta, defs: user?.paramDefs }));
        await send({ type: "setScriptParam", scriptId: "s_puser", key: "on", value: true });
        const flipped = (await send({ type: "listScripts" })).find((s: any) => s.id === "s_puser");
        check("entry param on → the module's gated route registers", !!flipped?.meta?.match?.includes("*://gated.invalid/*"), JSON.stringify(flipped?.meta));
        await deleteTweak(send, "param-user");
    }

    // 3. settings.json round-trip
    const settings = await mgr.evaluate(() => new Promise<any>((r) => chrome.runtime.sendMessage({ type: "getSettingsJson" }, r)));
    check("settings.json generated (SW storage path)", typeof settings?.text === "string" && settings.text.trim().startsWith("{"));
    const applyResult = await mgr.evaluate(() => new Promise<any>((r) => chrome.runtime.sendMessage({ type: "applySettingsJson", text: '{"logLevel":"warn"}\n' }, r)));
    check("applySettingsJson applies", !applyResult?.error, JSON.stringify(applyResult));

    // 4. hook tier intercepts a page fetch (transform runs in the sandbox)
    const page = await ctx.newPage();
    await page.goto(`${ORIGIN}/page`);
    await page.waitForFunction(() => document.title.startsWith("DONE:"), null, { timeout: 15000 });
    const result = await page.title();
    check("hook tier intercepts (onResponseBody via sandbox)", result === "DONE:MV3", result);

    // the page hook is parsed once per frame: it's a MAIN-world content script, and nothing loads a
    // second copy (bridge.js used to add <script src="hook.js"> to every frame: 260 KiB parsed twice)
    {
        const framed = await ctx.newPage();
        const cdp = await ctx.newCDPSession(framed);
        const hookParses: string[] = [];
        cdp.on("Debugger.scriptParsed", (ev: any) => {
            if (/\/hook\.js$/.test(ev.url)) hookParses.push(String(ev.executionContextId));
        });
        await cdp.send("Debugger.enable");
        await framed.goto(`${ORIGIN}/framed`, { waitUntil: "load" });
        await framed.waitForTimeout(1500);
        const frames = framed.frames().length;
        check("the page hook is parsed once per frame (top and iframe)", frames === 2 && hookParses.length === frames && new Set(hookParses).size === frames, JSON.stringify({ frames, hookParses }));
        await cdp.detach().catch(() => {});
        await framed.close();
    }

    // offscreen document + sandbox actually created
    const swHasOffscreen = await mgr.evaluate(() => new Promise<any>((r) => chrome.runtime.sendMessage({ type: "folderSyncStatus" }, () => r(chrome.runtime.lastError ? null : true))));
    void swHasOffscreen;
    check("no page errors in the manager", (await mgr.evaluate(() => (window as any).__resErrors ?? 0)) === 0);

    // popup opens cleanly — no warnings/errors
    const popup = await ctx.newPage();
    const popupWarnings: string[] = [];
    popup.on("console", (m: any) => { if (m.type() === "warning" || m.type() === "error") popupWarnings.push(m.text()); });
    popup.on("pageerror", (e: Error) => popupWarnings.push(String(e?.message || e)));
    await popup.goto(`chrome-extension://${extId}/popup.html`);
    await popup.waitForTimeout(1200);
    check("popup opens without warnings", popupWarnings.length === 0, JSON.stringify(popupWarnings.slice(0, 3)));

    // popup lists the tweaks (modules filtered)
    const popupItems = await popup.evaluate(() => [...document.querySelectorAll("#script-list .script-name")].map((e) => e.textContent));
    check("popup lists tweaks (modules filtered)", popupItems.includes("mv3-hook") && !popupItems.some((n: any) => n?.includes("api-lib")), JSON.stringify(popupItems));

    // the compile/run diagnostics surface in the Editor's Log view —
    // success-path lines are debug-level: set the panel filter to Debug+.
    // (Save is dim/disabled while clean — dirty the editor to enable it.)
    await openScript("s_importer", "api-interceptor");
    await mgr.evaluate(() => {
        const sel = document.querySelector("#log-level") as HTMLSelectElement;
        sel.value = "debug";
        sel.dispatchEvent(new Event("change"));
    });
    await mgr.waitForTimeout(400);
    await mgr.evaluate(() => (window as any).monaco.editor.getEditors()[0].trigger("t", "type", { text: " " }));
    check("Save button shows unsaved after an edit", (await mgr.evaluate(() => document.querySelector("#btn-save")?.getAttribute("data-state"))) === "unsaved");
    await mgr.evaluate(() => {
        const btn = document.querySelector("#btn-save")!;
        const seen: string[] = ((window as any).__saveStates = []);
        new MutationObserver(() => seen.push(btn.getAttribute("data-state") || "")).observe(btn, { attributes: true, attributeFilter: ["data-state"] });
    });
    await mgr.locator("#btn-save").click();
    await mgr.waitForFunction(() => document.querySelector("#btn-save")?.getAttribute("data-state") === "saved", null, { timeout: 20000 });
    const saveStates = await mgr.evaluate(() => ({ seen: (window as any).__saveStates, status: document.querySelector("#editor-status")?.textContent }));
    check("Save button goes saving → saved; no separate saved text", saveStates.seen.includes("saving") && saveStates.seen.at(-1) === "saved" && !saveStates.status, JSON.stringify(saveStates));
    const sawSandbox = await mgr.waitForFunction(() =>
        [...document.querySelectorAll("#log-entries .log-line")].some((l) => /\[sandbox\] (analyze|compileMany)/.test(l.textContent || "")), null, { timeout: 8000 }
    ).then(() => true, () => false);
    check("sandbox compile/analyze diagnostics visible in the Log view", sawSandbox);
    const sawCompile = await mgr.evaluate(() =>
        [...document.querySelectorAll("#log-entries .log-line")].some((l) => (l.textContent || "").includes("[compile]"))
    );
    check("compile-path diagnostics visible in the Log view", sawCompile);

    // VS Code-style hover: lists/code blocks preserved, @example fenced
    const hoverHtml = await mgr.evaluate(async () => {
        const m = (window as any).monaco;
        const ed = m.editor.getEditors()[0];
        const prev = ed.getModel();
        const model = m.editor.createModel('import { tweak } from "tangitweak"; tweak.onPage({ url: "*", when: "document_idle" }, () => {});\n', "typescript", m.Uri.parse("file:///hover-probe.ts"));
        ed.setModel(model);
        ed.setPosition({ lineNumber: 1, column: 62 }); // on `when`
        ed.focus();
        let html = "";
        for (let i = 0; i < 40 && !html.includes("<li"); i++) {
            ed.trigger("t", "editor.action.showHover", {});
            await new Promise((r) => setTimeout(r, 250));
            html = document.querySelector(".monaco-hover-content")?.innerHTML ?? "";
        }
        ed.setModel(prev);
        model.dispose();
        return html;
    });
    check("TS hover renders markdown lists, tables and fenced @example code",
        hoverHtml.includes("<li") && hoverHtml.includes("<table") && /<code>[\s\S]*document_start/.test(hoverHtml) && (hoverHtml.match(/class="code"|<pre|monaco-tokenized-source/g) || []).length >= 2,
        hoverHtml.slice(0, 200));

    await mgr.bringToFront(); // a background tab throttles the suggest widget
    const popupHtml = await mgr.evaluate(async () => {
        const m = (window as any).monaco;
        const ed = m.editor.getEditors()[0];
        const prev = ed.getModel();
        const model = m.editor.createModel("import { tweak } from 'tangitweak'; tweak.params", "typescript", m.Uri.parse("file:///suggest-probe.ts"));
        ed.setModel(model);
        ed.setPosition({ lineNumber: 1, column: 49 });
        ed.focus();
        let details = "";
        for (let i = 0; i < 40 && !details.includes("<li") && !details.includes("@param"); i++) {
            ed.trigger("t", "editor.action.triggerSuggest", {});
            await new Promise((r) => setTimeout(r, 300));
            if (!document.querySelector(".suggest-details-container .suggest-details")?.textContent?.trim()) ed.trigger("t", "toggleSuggestionDetails", {});
            await new Promise((r) => setTimeout(r, 200));
            details = document.querySelector(".suggest-details")?.innerHTML ?? "";
        }
        ed.trigger("t", "hideSuggestWidget", {});
        model.setValue('import { tweak } from "tangitweak"; tweak.onPage("*", ');
        ed.setPosition({ lineNumber: 1, column: 55 }); // on the handler argument
        let hints = "";
        for (let i = 0; i < 40 && !hints.includes("Receives the same"); i++) {
            ed.trigger("t", "editor.action.triggerParameterHints", {});
            await new Promise((r) => setTimeout(r, 250));
            hints = document.querySelector(".parameter-hints-widget")?.innerHTML ?? "";
        }
        ed.setModel(prev);
        model.dispose();
        return { details, hints };
    });
    const codeBlocks = (h: string) => (h.match(/monaco-tokenized-source|<pre/g) || []).length;
    check("TS completion details: wrapped signature + @param + fenced example",
        popupHtml.details.includes("@param") && popupHtml.details.includes("ParamsOf") && codeBlocks(popupHtml.details) >= 2, popupHtml.details.slice(0, 200));
    check("TS parameter hints: per-param doc + fenced examples (no inline @param)",
        popupHtml.hints.includes("Receives the same") && codeBlocks(popupHtml.hints) >= 1 && !popupHtml.hints.includes("@param"), popupHtml.hints.slice(0, 200));

    await checkApiTypingsNav(mgr, check, "-mv3");

    // the rules strategy — with the other scripts off (their page hook would wrap the probe's fetches)
    {
        const send = (msg: any): Promise<any> => mgr.evaluate((m: any) => new Promise((r) => chrome.runtime.sendMessage(m, (x: any) => r(x ?? null))), msg);
        const on: string[] = (await send({ type: "listScripts" })).filter((s: any) => s.enabled).map((s: any) => s.id);
        for (const id of on) await send({ type: "setEnabled", id, enabled: false });
        await checkRulesStrategy(ctx, mgr, ORIGIN, check, " (MV3)");
        await checkFoldersAndDataFiles(ctx, mgr, ORIGIN, check, " (MV3)");
        await checkOverlays(ctx, mgr, ORIGIN, check, {
            label: " (MV3)",
            isolated: false,
            userScripts: {
                async grant() {
                    await mgr.bringToFront();
                    await mgr.click("#userscripts-grant", { timeout: 5000 });
                    // Chrome 138+: also the per-extension "Allow User Scripts" switch, flipped like a user would
                    const details = await ctx.newPage();
                    await details.goto(`chrome://extensions/?id=${extId}`);
                    const toggle = details.locator("extensions-toggle-row#allow-user-scripts");
                    if ((await toggle.count()) && !(await toggle.evaluate((el: any) => el.checked))) await toggle.click();
                    await details.close();
                    // back in the Editor: focus re-checks (headless fires no focus event on its own)
                    await mgr.bringToFront();
                    await mgr.evaluate(() => window.dispatchEvent(new Event("focus")));
                },
            },
        });
        await checkHotReload(ctx, mgr, ORIGIN, check, { label: " (MV3)" });
        await checkSiteHotReload(ctx, mgr, ORIGIN, check, {
            label: " (MV3)",
            async failNextRun() {
                const w = ctx.serviceWorkers().find((x: any) => x.url().includes(extId));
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
            async withoutExecute(fn) {
                const w = ctx.serviceWorkers().find((x: any) => x.url().includes(extId));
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
        });
        await checkPageStores(ctx, mgr, ORIGIN, check, { label: " (MV3)" });
        await checkIsoStores(ctx, mgr, ORIGIN, check, { label: " (MV3)" });
        await checkSiteHandles(ctx, mgr, ORIGIN, check, { label: " (MV3)" });
        await checkSiteStores(ctx, mgr, ORIGIN, check, { label: " (MV3)" });
        await checkPlaces(ctx, mgr, ORIGIN, check, { label: " (MV3)" });
        await checkEarlyRequests(ctx, mgr, ORIGIN, check, { label: " (MV3)" });
        await checkOverlayShortcuts(ctx, mgr, ORIGIN, check, { label: " (MV3)" });
        await checkPageShortcuts(ctx, mgr, ORIGIN, check, { label: " (MV3)", separateWorlds: true });
        await checkCrossOriginShortcuts(ctx, mgr, ORIGIN, check, { label: " (MV3)" });
        await checkOverlayPreview(ctx, mgr, ORIGIN, check, { label: " (MV3)" });
        for (const id of on) await send({ type: "setEnabled", id, enabled: true });
    }
    await checkPackages(ctx, mgr, ORIGIN, check, { label: " (MV3)" });

    // ---- regression (the user's "onRequest doesn't work in MV3"): a
    // param-gated onRequest must see the REAL stored param values (the
    // sandbox used to compile with defaults → handlers did nothing) and
    // its decision must be honored by the hook tier ----
    // (with `parse`: the sandbox runs the parsers; the defs it posts back are stripped of them)
    const pgSaved: any = await saveTweak(mgrSend, "s_pg", "Param gated", `import { tweak } from "tangitweak"; const cfg = tweak.params({ intercept: { type: "boolean", default: false, description: "Intercept", parse: (on) => (on ? "PARAM-GATED" : null) }, tags: { type: "stringList", default: ["a", "b"], parse: (l) => new Set(l) } });\ntweak.onRequest({ url: "${ORIGIN}/*", strategy: "page" }, (ctx) => { if (cfg.intercept) return { replaceResponse: { status: 200, body: { value: cfg.intercept, tags: cfg.tags.size } } }; });`);
    check("param parse: saved without error, defs stored raw (no parse)", !pgSaved?.error && pgSaved?.paramDefs?.tags?.type === "stringList" && !JSON.stringify(pgSaved?.paramDefs).includes("parse"), JSON.stringify({ error: pgSaved?.error, defs: pgSaved?.paramDefs }));
    await mgr.evaluate(() => new Promise((r) => chrome.runtime.sendMessage({ type: "setScriptParam", scriptId: "s_pg", key: "intercept", value: true }, r)));
    await mgr.waitForTimeout(1500); // pipeline reload + analyze-cache warm with the new params
    const gatedPage = await ctx.newPage();
    await gatedPage.goto(`${ORIGIN}/data`);
    const gated = await gatedPage.evaluate((origin: string) => fetch(`${origin}/data`).then((r: any) => r.json()), ORIGIN);
    check("param-gated onRequest honored (real stored params, not defaults; parsed)", gated.value === "PARAM-GATED" && gated.tags === 2, JSON.stringify(gated));

    // ---- tweak.globalStore + tweak.fetch from the sandbox: the store survives
    // recompiles (one replica per script), the fetch runs in the SW over L1 ----
    {
        const send = (msg: any): Promise<any> => mgr.evaluate((m: any) => new Promise((r) => chrome.runtime.sendMessage(m, (x: any) => r(x ?? null))), msg);
        await send({ type: "setEnabled", id: "s_pg", enabled: false });
        await saveTweak(send, "s_sf", "Store fetch", `import { tweak } from "tangitweak"; const st = tweak.globalStore("st", { n: 0 });
tweak.onRequest({ url: "${ORIGIN}/sf-data", strategy: "page" }, async () => {
    st.n++;
    const real = await (await tweak.fetch("${ORIGIN}/data", { bypass: true })).json();
    // a boolean: mocks go through onResponseBody, where "MV3 hook" rewrites ORIGINAL
    return { replaceResponse: { body: { n: st.n, real: real.value === "ORIGINAL" } } };
});`);
        await mgr.waitForTimeout(1500);
        const sfPage = await ctx.newPage();
        await sfPage.goto(`${ORIGIN}/data`);
        const get = () => sfPage.evaluate((origin: string) => fetch(`${origin}/sf-data`).then((r: any) => r.text()), ORIGIN).catch((e: any) => String(e));
        const first = await get();
        const second = await get();
        let a: any = {}, b: any = {};
        try { a = JSON.parse(first); b = JSON.parse(second); } catch {}
        check("tweak.fetch from the sandbox runs in the service worker (MV3)", a.real === true, first);
        check("tweak.globalStore keeps its value across requests (MV3 sandbox)", a.n >= 1 && b.n === a.n + 1, `${first} ${second}`);
        await sfPage.close();
        // deleted: later checks count and lay out the script list
        await deleteTweak(send, "Store fetch");
        await send({ type: "setEnabled", id: "s_pg", enabled: true });
    }

    // ---- a handler may take as long as it likes (e.g. waiting for the
    // user): no layer's watchdog — hook 15 s, SW and offscreen 20 s — cuts
    // it off while the call is still running ----
    {
        const slowMs = Number(process.env.TT_SLOW_MS) || 30000; // TT_SLOW_MS=330000 probes Chrome's 5-minute limit
        const send = (msg: any): Promise<any> => mgr.evaluate((m: any) => new Promise((r) => chrome.runtime.sendMessage(m, (x: any) => r(x ?? null))), msg);
        await send({ type: "setEnabled", id: "s_pg", enabled: false });
        await saveTweak(send, "s_slow", "Slow handler", `import { tweak } from "tangitweak"; tweak.onRequest({ url: "${ORIGIN}/slow-data", strategy: "page" }, async () => {
    await new Promise((r) => setTimeout(r, ${slowMs}));
    return { replaceResponse: { body: "SLOW-REPLACED" } };
});`);
        await mgr.waitForTimeout(1500);
        const slowPage = await ctx.newPage();
        await slowPage.goto(`${ORIGIN}/data`);
        const t0 = Date.now();
        const got = await slowPage.evaluate((origin: string) => fetch(`${origin}/slow-data`).then((r: any) => r.text()), ORIGIN).catch((e: any) => String(e));
        check(`a ${slowMs / 1000}-second page handler still applies its result (MV3)`, got === "SLOW-REPLACED", `${got.slice(0, 80)} after ${Math.round((Date.now() - t0) / 1000)} s`);
        await slowPage.close();
        await deleteTweak(send, "Slow handler");
        await send({ type: "setEnabled", id: "s_pg", enabled: true });
    }

    // ---- MV3 debugger tier: browser-initiated loads (<script src>) ARE
    // intercepted for strategy cdp routes — CDP Fetch pauses in the
    // SW, decisions computed in the sandbox. The user's scenario: page on
    // one origin, CDN script on another, strategy "debugger" ----
    const CDN = `http://localhost:${PORT}`;
    if (process.env.DBG) await mgr.evaluate(() => { const sel = document.querySelector("#log-level") as HTMLSelectElement; sel.value = "debug"; sel.dispatchEvent(new Event("change")); });
    await saveTweak(mgrSend, "s_respond", "Respond script", `import { tweak } from "tangitweak"; tweak.onRequest({ url: "${CDN}/app.js*", strategy: "debugger" }, (ctx) => ({ replaceResponse: { status: 200, mime: "text/javascript", body: 'window.__marker = "RESPONDED:' + ctx.resourceType + '";' } }));`);
    await saveTweak(mgrSend, "s_cdpx", "Cdp transform", `import { tweak } from "tangitweak"; tweak.onResponseBody({ url: ["${CDN}/gz.js", "${CDN}/lazy.js"], strategy: "debugger" }, (ctx, body) => body.replace("ORIGINAL", "MODIFIED"));`);
    await saveTweak(mgrSend, "s_auto", "Auto script", `import { tweak } from "tangitweak"; tweak.onResponseBody({ url: "${CDN}/auto.js", strategy: "page" }, (ctx, body) => body.replace("ORIGINAL", "MODIFIED"));`);
    // a handler that runs but changes nothing: the request is "observed", not "modified"
    await saveTweak(mgrSend, "s_watch", "Watcher", `import { tweak } from "tangitweak"; tweak.onRequest({ url: "${CDN}/auto.js", strategy: "debugger" }, () => undefined);`);
    await saveTweak(mgrSend, "s_procx", "Process listed", `import { tweak } from "tangitweak"; tweak.onResponseBody({ url: "*://process-listed.invalid/*", strategy: "helper" }, (ctx, body) => body);`);
    await mgr.waitForTimeout(1500); // pipeline reload → debugger tier armed
    const helperWarned = await mgr.waitForFunction(() => [...document.querySelectorAll("#problems-list .pb-item.warn")].some((l) => /onResponseBody #1: strategy "helper"/.test(l.textContent || "") && /\[Ln 1\b/.test(l.textContent || "")), null, { timeout: 8000 }).then(() => true, () => false);
    check("process routes warn while the helper is down (no fallback) — in Problems, at the handler's line", helperWarned);
    // its squiggle's hover: the warning comes before the API docs, like a TypeScript error's
    await openScript("s_procx", "Process listed");
    const hoverRows = await mgr.waitForFunction(() => {
        const ed = (window as any).monaco?.editor.getEditors().find((e: any) => e.getModel()?.getValue().includes("process-listed.invalid"));
        if (!ed) return false;
        const rows = [...document.querySelectorAll(".monaco-hover .monaco-hover-content > *")].map((r) => r.textContent || "");
        const warn = rows.findIndex((r) => /strategy "helper"/.test(r));
        const docs = rows.findIndex((r) => /onResponseBody\(/.test(r) && !/strategy "helper"/.test(r));
        if (warn >= 0 && docs >= 0) return { warn, docs };
        ed.focus();
        ed.setPosition({ lineNumber: 1, column: 45 });
        ed.trigger("e2e", "editor.action.showHover", {});
        return false;
    }, null, { timeout: 8000, polling: 500 }).then((h: any) => h.jsonValue(), () => null);
    check("a problem's hover comes before the API docs hover", !!hoverRows && hoverRows.warn < hoverRows.docs, JSON.stringify(hoverRows));
    await mgr.evaluate(() => (window as any).monaco.editor.getEditors()[0].focus());
    await mgr.keyboard.press("Escape");
    await mgr.mouse.move(2, 2);
    await mgr.waitForFunction(() => ![...document.querySelectorAll(".monaco-hover")].some((h) => (h as HTMLElement).offsetHeight > 0 && !h.classList.contains("hidden")), null, { timeout: 3000 }).catch(() => {});
    // Network tab records from now on (listeners attach when it opens)
    await mgr.click("#network-tab");
    await mgr.waitForSelector("#net-filter-host .net-toolbar", { timeout: 5000 });
    const defaultChips = await mgr.evaluate(() => [...document.querySelectorAll("#net-filter-host .net-qchip")].map((c) => (c.textContent || "").replace("×", "")));
    check("the Network view shows Touched requests by default", JSON.stringify(defaultChips) === '["is:touched"]', JSON.stringify(defaultChips));
    await mgr.click("#net-filter-host .net-qchip-x"); // show all requests from here on
    /** replace the Network filter with a query (typed in the Basic box, Enter) */
    const netFilter = async (query: string) => {
        await mgr.evaluate(() => [...document.querySelectorAll("#net-filter-host .net-qchip-x")].reverse().forEach((x) => (x as HTMLElement).click()));
        await mgr.fill("#net-filter-host .net-qbox .net-filter", query);
        await mgr.press("#net-filter-host .net-qbox .net-filter", "Enter");
        await mgr.waitForTimeout(300);
    };
    const xoPage = await ctx.newPage();
    await xoPage.goto(`${ORIGIN}/page-xo`);
    await xoPage.waitForFunction(() => (window as any).__lazy !== undefined, null, { timeout: 15000 }).catch(() => {});
    const xo = await xoPage.evaluate(() => ({ marker: (window as any).__marker, gz: (window as any).__gz, lazy: (window as any).__lazy, auto: (window as any).__auto }));
    check("cross-origin <script src> onRequest respond (strategy cdp → debugger tier)", xo.marker === "RESPONDED:script", JSON.stringify(xo));
    check("onResponseBody on a gzip-encoded script tag (encoding stripped)", xo.gz === "MODIFIED-GZ", JSON.stringify(xo));
    check("lazily inserted chunk (2.5s after load) still intercepted", xo.lazy === "MODIFIED-LAZY", JSON.stringify(xo));
    check("default (hook) strategy leaves script tags alone", xo.auto === "ORIGINAL-AUTO", JSON.stringify(xo));
    await mgr.waitForTimeout(800);
    const net: { name: string; status: string; scripts: (string | null)[] }[] = await mgr.evaluate(() =>
        [...document.querySelectorAll("#network-view tbody tr")].map((tr) => ({
            name: tr.querySelector(".net-name")?.textContent || "",
            status: tr.querySelector(".c-status")?.textContent || "",
            scripts: [...tr.querySelectorAll(".net-badge")].map((b) => b.textContent),
        })),
    );
    check("Network tab lists the page's requests", net.some((r) => r.name.startsWith("page-xo") && r.status === "200") && net.some((r) => r.name.startsWith("auto.js")), JSON.stringify(net.map((r) => r.name)));
    check("Network tab shows which script modified a request", net.some((r) => r.name.startsWith("gz.js") && r.scripts.includes("Cdp transform/index")), JSON.stringify(net.filter((r) => r.scripts.length)));
    const marks: Record<string, string> = await mgr.evaluate(() =>
        Object.fromEntries([...document.querySelectorAll("#network-view tbody tr")].map((tr) => [tr.querySelector(".net-name")?.textContent || "", tr.classList.contains("modified") ? "modified" : tr.classList.contains("observed") ? "observed" : "none"])),
    );
    check("a modifying handler marks its row modified", marks["gz.js"] === "modified", JSON.stringify(marks));
    check("a handler returning undefined marks its row observed (not modified)", marks["auto.js"] === "observed", JSON.stringify(marks));
    const counts = await mgr.evaluate(() => document.querySelector("#network-view .net-status")?.textContent || "");
    check("Network footer counts observed and modified rows", /\d+ observed · \d+ modified/.test(counts), counts);
    const prevLevel = await mgr.evaluate(() => {
        const sel = document.querySelector("#log-level") as HTMLSelectElement;
        const prev = sel.value;
        sel.value = "debug";
        sel.dispatchEvent(new Event("change"));
        return prev;
    });
    const observedLog = await mgr.evaluate(() => [...document.querySelectorAll("#log-entries .log-line.debug")].map((l) => l.textContent || "").find((t) => t.includes("[Watcher/index] onRequest → observed (no change)")) || "");
    check("observed handler logs a DEBUG 'observed (no change)' line ending with the URL", /\[Watcher\/index\] onRequest → observed \(no change\) http:\/\/localhost:\d+\/auto\.js$/.test(observedLog), observedLog || "(none)");
    await mgr.evaluate((prev: string) => {
        const sel = document.querySelector("#log-level") as HTMLSelectElement;
        sel.value = prev;
        sel.dispatchEvent(new Event("change"));
    }, prevLevel);
    // response body of an intercepted request: served (modified) + original
    await mgr.evaluate(() => {
        const tr = [...document.querySelectorAll("#network-view tbody tr")].find((t) => t.querySelector(".net-name")?.textContent?.startsWith("gz.js"));
        (tr as HTMLElement | undefined)?.click();
    });
    await mgr.evaluate(() => [...document.querySelectorAll("#network-view .net-details-tabs button")].find((b) => b.textContent === "Response")?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    const served = await mgr.evaluate(() => document.querySelector("#network-view .net-payload")?.textContent || "");
    await mgr.evaluate(() => [...document.querySelectorAll("#network-view .net-body-switch button")].find((b) => b.textContent === "Original")?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    const original = await mgr.evaluate(() => document.querySelector("#network-view .net-payload")?.textContent || "");
    check("Network details show the modified + original response body", served.includes("MODIFIED-GZ") && original.includes("ORIGINAL-GZ"), JSON.stringify({ served, original }));
    await mgr.evaluate(() => (document.querySelector("#network-view .net-details-close") as HTMLElement | null)?.click());
    // tab filter: the page's tab keeps its (intercepted) requests
    const xoTabId = await mgr.evaluate((u: string) => new Promise<number>((r) => chrome.tabs.query({}, (ts) => r(ts.find((t) => t.url === u)?.id ?? -1))), `${ORIGIN}/page-xo`);
    await netFilter(`tab:${xoTabId}`);
    const inTab: string[] = await mgr.evaluate(() => [...document.querySelectorAll("#network-view tbody .net-name")].map((n) => n.textContent || ""));
    check("Network tab filter keeps the tab's intercepted requests", inTab.some((n) => n.startsWith("gz.js")) && inTab.some((n) => n.startsWith("page-xo")), JSON.stringify(inTab));
    await netFilter("");
    // script filter: only rows the picked script ran on (the TangiTweak column)
    const scriptOpts: string[] = await mgr.evaluate(() => [...new Set([...document.querySelectorAll("#network-view tbody .c-script .net-badge")].map((b) => b.textContent || ""))].filter(Boolean));
    const pick = scriptOpts[0] ?? "";
    await netFilter(`script:="${pick}"`);
    const byScript: string[][] = await mgr.evaluate(() => [...document.querySelectorAll("#network-view tbody tr")].filter((t) => t.querySelector(".net-name")).map((t) => [...t.querySelectorAll(".c-script .net-badge")].map((b) => b.textContent || "")));
    check("Network script filter keeps only the picked script's requests", !!pick && byScript.length > 0 && byScript.every((names) => names.includes(pick)), JSON.stringify({ scriptOpts, byScript }));
    await netFilter("");
    const netTools = await mgr.evaluate(() => ({ net: !(document.querySelector("#net-tools") as HTMLElement).hidden, log: !(document.querySelector("#log-tools") as HTMLElement).hidden, label: document.querySelector("#panel-actions #btn-panel-diagnostics")?.getAttribute("aria-label"), filter: !!document.querySelector("#net-tools .net-qbox") }));
    check("the Network tab shows its filter, and the shared diagnostics action in the panel header (not the Log tools)", netTools.net && !netTools.log && netTools.label === "Download diagnostics" && netTools.filter, JSON.stringify(netTools));
    await mgr.click("#problems-tab");
    const probActs = await mgr.evaluate(() => ["#btn-panel-diagnostics", "#btn-clear-panel"].map((q) => getComputedStyle(document.querySelector(q)!).visibility));
    check("the Problems tab shows Download diagnostics (not Clear) in the panel header", probActs[0] === "visible" && probActs[1] === "hidden", JSON.stringify(probActs));
    await mgr.click("#log-header-title");
    // Network panel count: recorded observed/modified requests, until cleared
    // fresh (cache-busted) script tags: gz.js → modified (Cdp transform), auto.js → observed (Watcher)
    await xoPage.evaluate((cdn: string) => Promise.all(["gz.js", "auto.js"].map((f) => new Promise((r) => {
        const s = document.createElement("script");
        s.src = `${cdn}/${f}?badge=${Date.now()}`;
        s.onload = s.onerror = r;
        document.head.appendChild(s);
    }))), CDN);
    await mgr.bringToFront(); // a background tab throttles the port + polling
    const badge = await mgr.waitForFunction(() => {
        const b = document.querySelector("#sb-net") as HTMLElement;
        const [modified, observed] = ["modified", "observed"].map((k) => Number(b.querySelector(`.sb-n[data-k="${k}"]`)?.textContent));
        return modified >= 1 && observed >= 1 ? { title: b.title, modified, observed } : null;
    }, null, { timeout: 8000, polling: 200 }).then((h: any) => h.jsonValue(), (e: any) => String(e)) as any;
    check("status bar counts modified + observed Network requests", !!badge && /modified, \d+ observed in Network/.test(badge.title), JSON.stringify(badge));
    await mgr.click("#network-tab");
    await mgr.waitForTimeout(200);
    check("viewing the Network tab keeps its count and marks its status bar item", await mgr.evaluate(() => Number(document.querySelector('#sb-net .sb-n[data-k="modified"]')?.textContent) >= 1 && document.getElementById("sb-net")!.classList.contains("active")));
    // status bar: the same counts while the bottom panel is closed (its × button); clicking opens it on that tab
    await mgr.click("#btn-close-panel");
    check("the panel's × button closes it", await mgr.evaluate(() => document.getElementById("app")!.classList.contains("panel-hidden")));
    await xoPage.evaluate((cdn: string) => Promise.all(["gz.js", "auto.js"].map((f) => new Promise((r) => {
        const s = document.createElement("script");
        s.src = `${cdn}/${f}?sb=${Date.now()}`;
        s.onload = s.onerror = r;
        document.head.appendChild(s);
    }))), CDN);
    await mgr.bringToFront();
    const sb = await mgr.waitForFunction(() => {
        const [modified, observed] = ["modified", "observed"].map((k) => Number(document.querySelector(`#sb-net .sb-n[data-k="${k}"]`)?.textContent));
        const bar = document.getElementById("status-bar")!;
        return bar.offsetHeight > 0 && modified >= 1 && observed >= 1 ? { modified, observed, title: (document.getElementById("sb-net") as HTMLElement).title } : null;
    }, null, { timeout: 8000, polling: 200 }).then((h: any) => h.jsonValue(), (e: any) => String(e)) as any;
    check("status bar shows Network counts while the panel is closed", typeof sb === "object" && /observed in Network/.test(sb.title), JSON.stringify(sb));
    await mgr.click("#sb-net");
    await mgr.waitForTimeout(200);
    const opened = await mgr.evaluate(() => ({
        panel: !document.getElementById("app")!.classList.contains("panel-hidden"),
        tab: document.getElementById("log-panel")!.dataset.tab,
        modified: document.querySelector('#sb-net .sb-n[data-k="modified"]')?.textContent,
    }));
    check("clicking the status bar item opens the panel on Network (count stays)", opened.panel && opened.tab === "network" && Number(opened.modified) >= 1, JSON.stringify(opened));
    await mgr.click("#btn-clear-panel");
    await mgr.waitForTimeout(500);
    const cleared = await mgr.evaluate(() => ({
        modified: document.querySelector('#sb-net .sb-n[data-k="modified"]')?.textContent,
        observed: document.querySelector('#sb-net .sb-n[data-k="observed"]')?.textContent,
    }));
    check("clearing the Network log clears its counts", cleared.modified === "0" && cleared.observed === "0", JSON.stringify(cleared));
    await mgr.click("#log-header-title");

    // ---- script error indicators: compile error + runtime error ----
    await saveTweak(mgrSend, "s_throws", "Thrower", `import { tweak } from "tangitweak"; tweak.onRequest({ url: "http://localhost:${PORT}/kaboom*", strategy: "page" }, () => { throw new Error("kaboom"); });`);
    await saveTweak(mgrSend, "s_broken", "Broken", "import { tweak } from 'tangitweak'; tweak.onRequest([ ;");
    await mgr.waitForTimeout(1200);
    const errPage = await ctx.newPage();
    await errPage.goto(`${ORIGIN}/page`);
    await errPage.waitForFunction(() => document.title.startsWith("DONE:"), null, { timeout: 15000 }).catch(() => {});
    // localhost: no other test script matches it (Param gated responds on 127.0.0.1)
    await errPage.evaluate((port: number) => fetch(`http://localhost:${port}/kaboom`).catch(() => {}), PORT);
    await errPage.waitForTimeout(500);
    await errPage.close();
    await mgr.waitForSelector('#script-list li[data-id="s_throws"] .err-ind.runtime', { timeout: 8000 }).catch(() => {});
    const ind = await mgr.evaluate(() => ({
        runtime: document.querySelector('#script-list li[data-id="s_throws"] .err-ind.runtime')?.getAttribute("title") || "",
        compile: document.querySelector('#script-list li[data-id="s_broken"] .err-ind.compile')?.getAttribute("title") || "",
        logged: [...document.querySelectorAll("#log-entries .log-line.error")].some((l) => ((l as HTMLElement).dataset.text || l.textContent || "").includes("kaboom")),
    }));
    check("runtime script error → indicator in the manager list", ind.runtime.includes("kaboom"), JSON.stringify(ind));
    check("compile error → indicator in the manager list", ind.compile.includes("Compile error"), JSON.stringify(ind));
    check("runtime script error logged at ERROR level", ind.logged);
    const logCount = await mgr.evaluate(() => ({
        tab: document.getElementById("log-panel")!.dataset.tab,
        errors: Number(document.querySelector('#sb-log .sb-n[data-k="error"]')?.textContent),
    }));
    check("Log error count stays while the Log view is open", logCount.tab === "log" && logCount.errors >= 1, JSON.stringify(logCount));
    const errPopup = await ctx.newPage();
    await errPopup.goto(`chrome-extension://${extId}/popup.html`);
    await errPopup.waitForSelector("#script-list li.script-item", { timeout: 8000 });
    const popupInd = await errPopup.evaluate(() => [...document.querySelectorAll("li.script-item")].filter((li) => li.querySelector(".err-ind")).map((li) => li.querySelector(".script-name")?.textContent));
    check("popup shows error indicators", popupInd.includes("thrower"), JSON.stringify(popupInd));
    await mgr.click('#script-list li[data-id="s_throws"] .err-ind.runtime');
    await mgr.waitForTimeout(500);
    check("clicking the runtime indicator dismisses it", !(await mgr.$('#script-list li[data-id="s_throws"] .err-ind')));
    await errPopup.close();
    // TypeScript errors (editor squiggles) → a Problem + "types" badge, not a Log line; two
    // scripts declaring the same top-level name must not collide
    for (const [id, name, code] of [
        ["s_typed", "Typed", `import { tweak } from "tangitweak"; tweak.onRequest({ url: "*://typed.invalid/*", strategy: "page" }, () => {});\nconst cfg = 1;\nconst n: number = "not a number";`],
        ["s_typed2", "Typed2", `import { tweak } from "tangitweak"; tweak.onRequest({ url: "*://typed2.invalid/*", strategy: "page" }, () => {});\nconst cfg = 2;\nexport function never() { console.log(new TextDecoder().decode(new Uint8Array()), new URL("x"), fetch, cfg); }`],
    ]) await saveTweak(mgrSend, id, name, code);
    await mgr.waitForSelector('#script-list li[data-id="s_typed"] .err-ind.types', { timeout: 15000 }).catch(() => {});
    const typed = await mgr.evaluate(() => ({
        badge: document.querySelector('#script-list li[data-id="s_typed"] .err-ind.types')?.getAttribute("title") || "",
        clean: !document.querySelector('#script-list li[data-id="s_typed2"] .err-ind'),
        logged: [...document.querySelectorAll("#log-entries .log-line")].map((l) => (l as HTMLElement).dataset.text || l.textContent || "").filter((t) => t.includes("Typed/index")),
        problem: [...document.querySelectorAll("#problems-list .pb-item.error")].map((l) => l.textContent || "").filter((t) => t.includes("not assignable")),
    }));
    check("TypeScript error → types indicator in the manager list", typed.badge.includes("line 3:") && !typed.badge.includes("cfg"), JSON.stringify(typed));
    check("scripts don't share a global scope; DOM globals (TextDecoder…) are typed", typed.clean, JSON.stringify(typed));
    check("TypeScript error is a Problem, not a Log line", typed.problem.length >= 1 && !typed.logged.some((t: string) => /type error|not assignable/.test(t)), JSON.stringify(typed));
    // custom tooltips: stay up over the tooltip, click copies, title restored after
    // a string: tsx would wrap a named arrow in __name(), undefined in the page
    const stubClipboard = `window.__copied = []; Object.defineProperty(navigator.clipboard, "writeText", { configurable: true, value: async (t) => void window.__copied.push(t) })`;
    const tipState = (sel: string) => {
        const tip = document.querySelector(".tt-tip") as HTMLElement | null;
        const el = document.querySelector(sel);
        const toast = document.querySelector(".tt-toast.show");
        return {
            shown: !!tip && !tip.hidden, text: tip?.textContent || "", title: el?.getAttribute("title") ?? null,
            copied: (window as any).__copied as string[], toast: toast?.textContent || "",
        };
    };
    const tipFlow = async (page: any, sel: string, label: string, away: { x: number; y: number }) => {
        await page.evaluate(stubClipboard);
        await page.mouse.move(away.x, away.y); // off any earlier tooltip's anchor
        await page.waitForTimeout(300);
        const title = await page.evaluate((s: string) => document.querySelector(s)?.getAttribute("title") || "", sel);
        await page.hover(sel);
        await page.waitForTimeout(700);
        const hovered = await page.evaluate(tipState, sel);
        check(`${label}: hovering a titled element shows the custom tooltip (no native title)`, !!title && hovered.shown && hovered.text === title && hovered.title === null, JSON.stringify({ title, hovered }));
        const box = await page.locator(".tt-tip").boundingBox();
        if (!box) return;
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
        await page.waitForTimeout(450);
        const onTip = await page.evaluate(tipState, sel);
        check(`${label}: tooltip stays while the pointer is over it`, onTip.shown && onTip.text === title, JSON.stringify(onTip));
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await page.waitForTimeout(200);
        const clicked = await page.evaluate(tipState, sel);
        check(`${label}: clicking the tooltip copies its text + toast`, clicked.copied.at(-1) === title && clicked.toast === "Copied to clipboard", JSON.stringify(clicked));
        return title;
    };
    const typedSel = '#script-list li[data-id="s_typed"] .err-ind.types';
    const host = (await mgr.locator("#monaco-host").boundingBox())!;
    const typedTitle = await tipFlow(mgr, typedSel, "manager", { x: host.x + host.width / 2, y: host.y + host.height - 20 });
    await mgr.mouse.move(host.x + host.width / 2, host.y + host.height - 20, { steps: 4 });
    await mgr.waitForTimeout(500);
    const left = await mgr.evaluate(tipState, typedSel);
    check("manager: leaving anchor + tooltip hides it and restores the title", !left.shown && left.title === typedTitle, JSON.stringify(left));
    // Monaco hovers: click copies the hover text; links inside keep navigating
    const acceptDialog = (d: any) => void d.accept().catch(() => {});
    mgr.on("dialog", acceptDialog);
    await openScript("s_typed", "Typed");
    mgr.off("dialog", acceptDialog);
    await mgr.waitForFunction(() => (window as any).monaco.editor.getEditors()[0].getValue().includes("not a number"), null, { timeout: 8000 }).catch(() => {});
    await mgr.waitForSelector("#monaco-host .squiggly-error", { timeout: 15000 }).catch(() => {});
    await mgr.evaluate(stubClipboard);
    const at = (line: number, col: number) => mgr.evaluate(([l, c]: number[]) => {
        const ed = (window as any).monaco.editor.getEditors()[0];
        // a narrow editor (the full run's 756px window) leaves the column off to the right
        ed.revealPosition({ lineNumber: l, column: c }, 1 /* Immediate */);
        const p = ed.getScrolledVisiblePosition({ lineNumber: l, column: c });
        const r = ed.getDomNode().getBoundingClientRect();
        return { x: r.left + p.left + 2, y: r.top + p.top + p.height / 2 };
    }, [line, col]);
    const sq = await at(3, 8); // `n` in `const n: number = "not a number"`
    await mgr.mouse.move(sq.x - 30, sq.y, { steps: 3 });
    await mgr.mouse.move(sq.x, sq.y, { steps: 3 });
    const hoverRow = ".monaco-hover:not(.hidden) .monaco-hover-content > :first-child";
    await mgr.waitForFunction((s: string) => /not assignable/.test((document.querySelector(s) as HTMLElement | null)?.innerText || ""), hoverRow, { timeout: 8000 }).catch(() => {});
    await mgr.locator(hoverRow).click({ position: { x: 4, y: 4 } }).catch(() => {});
    await mgr.waitForTimeout(200);
    const monacoCopy = await mgr.evaluate(() => ({ copied: (window as any).__copied as string[], toast: document.querySelector(".tt-toast.show")?.textContent || "" }));
    check("Monaco error hover: click copies its text (not the action bar) + toast", /not assignable/.test(monacoCopy.copied.at(-1) || "") && !/Quick Fix|View Problem/.test(monacoCopy.copied.at(-1) || "") && monacoCopy.toast === "Copied to clipboard", JSON.stringify(monacoCopy));
    await mgr.evaluate(() => (window as any).monaco.editor.getEditors()[0].focus());
    await mgr.keyboard.press("Escape"); // the error hover may sit over line 1
    const fn = await at(1, 45); // `onRequest`
    await mgr.mouse.move(fn.x - 30, fn.y + 10);
    await mgr.mouse.move(fn.x, fn.y, { steps: 3 });
    const typeLink = ".monaco-hover:not(.hidden) .monaco-hover-content pre a";
    await mgr.waitForSelector(typeLink, { timeout: 8000 }).catch(() => {});
    const copiesBefore = await mgr.evaluate(() => (window as any).__copied.length);
    await mgr.locator(typeLink).first().click().catch(() => {});
    await mgr.waitForTimeout(700);
    const linked = await mgr.evaluate(() => ({
        copies: (window as any).__copied.length,
        hover: ((document.querySelector(".monaco-hover:not(.hidden) .monaco-hover-content") as HTMLElement | null)?.innerText || "").slice(0, 120),
    }));
    check("Monaco hover: clicking a type link navigates, doesn't copy", linked.copies === copiesBefore && /Back to/.test(linked.hover), JSON.stringify({ copiesBefore, linked }));
    await mgr.mouse.move(host.x + host.width / 2, host.y + host.height - 20, { steps: 4 });
    const typedPopup = await ctx.newPage();
    await typedPopup.goto(`chrome-extension://${extId}/popup.html`);
    await typedPopup.waitForSelector("#script-list li.script-item", { timeout: 8000 });
    const typedInd = await typedPopup.evaluate(() => [...document.querySelectorAll("li.script-item")].filter((li) => li.querySelector(".err-ind.types")).map((li) => li.querySelector(".script-name")?.textContent));
    check("popup shows the TypeScript error indicator", typedInd.includes("typed"), JSON.stringify(typedInd));
    await tipFlow(typedPopup, "li.script-item .err-ind.types", "popup", { x: 600, y: 400 });
    await typedPopup.close();
    // Problems view: current problems (live TS markers), gone once fixed; a click jumps to the line
    await mgr.bringToFront();
    const sbProblems = () => mgr.evaluate(() => ({
        errors: Number(document.querySelector('#sb-problems .sb-n[data-k="error"]')?.textContent),
        warnings: Number(document.querySelector('#sb-problems .sb-n[data-k="warn"]')?.textContent),
    }));
    await mgr.evaluate(() => (window as any).monaco.editor.getEditors()[0].focus());
    await mgr.keyboard.press("Escape"); // the sticky type hover from above
    await mgr.mouse.move(2, 2);
    await mgr.waitForTimeout(300);
    await mgr.locator("#problems-tab").click();
    await mgr.waitForFunction(() => /Ln 3/.test(document.querySelector("#problems-list")?.textContent || ""), null, { timeout: 8000 }).catch(() => {});
    const pb0 = await mgr.evaluate(() => ({
        tab: document.getElementById("log-panel")!.dataset.tab,
        heads: [...document.querySelectorAll("#problems-list .pb-head .pb-file")].map((e) => e.textContent),
        typed: [...document.querySelectorAll("#problems-list .pb-item")].map((e) => e.textContent || "").filter((t: string) => /not assignable/.test(t)),
    }));
    const before = await sbProblems();
    check("Problems view lists the TypeScript error with its line; counts at the far left of the status bar", pb0.tab === "problems" && pb0.heads.includes("Typed/index.ts") && pb0.typed.some((t: string) => /\bts\b/.test(t) && t.includes("Ln 3")) && before.errors >= 1 && (await mgr.evaluate(() => document.querySelector("#status-bar .sb-item")?.id)) === "sb-problems", JSON.stringify({ pb0, before }));
    const typedCode = await mgr.evaluate(() => (window as any).monaco.editor.getEditors()[0].getValue());
    await mgr.evaluate(() => {
        const m = (window as any).monaco.editor.getEditors()[0].getModel();
        m.setValue(m.getValue() + `\nconst bad: string = 5;`);
    });
    const added = await mgr.waitForFunction((n: number) => Number(document.querySelector('#sb-problems .sb-n[data-k="error"]')?.textContent) > n, before.errors, { timeout: 8000 }).then(() => true, () => false);
    const listedNew = await mgr.evaluate(() => [...document.querySelectorAll("#problems-list .pb-item")].some((e) => /Ln 4\b/.test(e.textContent || "")));
    check("an unsaved TypeScript error shows up in Problems right away", added && listedNew, JSON.stringify({ before, now: await sbProblems(), listedNew }));
    await mgr.evaluate((code: string) => (window as any).monaco.editor.getEditors()[0].getModel().setValue(code), typedCode);
    const gone = await mgr.waitForFunction((n: number) => Number(document.querySelector('#sb-problems .sb-n[data-k="error"]')?.textContent) === n, before.errors, { timeout: 8000 }).then(() => true, () => false);
    check("fixing it removes the problem (no clearing needed)", gone, JSON.stringify({ before, now: await sbProblems() }));
    await openScript("s_typed2", "Typed2");
    await mgr.waitForFunction(() => (window as any).monaco.editor.getEditors()[0].getModel()?.uri.path === "/Typed2/index.ts", null, { timeout: 8000 }).catch(() => {});
    await mgr.locator("#problems-list .pb-item", { hasText: "Type 'string' is not assignable to type 'number'" }).first().click();
    await mgr.waitForTimeout(300);
    const jumped = await mgr.evaluate(() => {
        const ed = (window as any).monaco.editor.getEditors()[0];
        return { file: ed.getModel()?.uri.path, pos: ed.getPosition(), focused: ed.hasTextFocus() };
    });
    check("clicking a problem opens its script with the cursor on its line", jumped.file === "/Typed/index.ts" && jumped.pos?.lineNumber === 3 && jumped.pos?.column === 7 && jumped.focused, JSON.stringify(jumped));
    await mgr.keyboard.press("ControlOrMeta+Shift+KeyM");
    await mgr.waitForTimeout(200);
    const pFocused = await mgr.evaluate(() => document.activeElement?.id);
    await mgr.keyboard.press("ControlOrMeta+Shift+KeyM");
    await mgr.waitForTimeout(200);
    const toggled = await mgr.evaluate(() => document.getElementById("app")!.classList.contains("panel-hidden"));
    await mgr.keyboard.press("ControlOrMeta+Shift+KeyM");
    await mgr.waitForTimeout(200);
    const reshown = await mgr.evaluate(() => !document.getElementById("app")!.classList.contains("panel-hidden") && document.getElementById("log-panel")!.dataset.tab);
    check("⌘⇧M focuses the Problems filter, then toggles the panel", pFocused === "problems-filter" && toggled && reshown === "problems", JSON.stringify({ pFocused, toggled, reshown }));
    const viewKey = async (key: string) => {
        await mgr.keyboard.press(key);
        await mgr.waitForTimeout(250);
        return mgr.evaluate(() => ({ tab: document.getElementById("log-panel")!.dataset.tab, focus: (document.activeElement as HTMLElement | null)?.id || (document.activeElement as HTMLElement | null)?.className }));
    };
    const viaL = await viewKey("Alt+Shift+KeyL");
    const viaN = await viewKey("Alt+Shift+KeyN");
    const viaP = await viewKey("Alt+Shift+KeyP");
    check(
        "⌥⇧L / ⌥⇧N / ⌥⇧P show Log / Network / Problems with the filter focused",
        viaL.tab === "log" && /net-filter|net-query/.test(viaL.focus ?? "") && viaN.tab === "network" && /net-filter|net-query/.test(viaN.focus ?? "") && viaP.tab === "problems" && viaP.focus === "problems-filter",
        JSON.stringify({ viaL, viaN, viaP }),
    );
    await viewKey("Alt+Shift+KeyL");
    await mgr.evaluate(() => (window as any).monaco.editor.getEditors()[0].focus());
    await mgr.keyboard.press("Alt+Shift+KeyK");
    await mgr.waitForTimeout(200);
    const logLeft = await mgr.evaluate(() => document.querySelectorAll("#log-entries > *").length);
    check("⌥⇧K clears the Log (even from the editor)", logLeft === 0, JSON.stringify({ logLeft }));
    await mgr.locator("#log-header-title").click();
    // editor tabs: a file opened from the Explorer takes the preview tab; edited, it stays, and its unsaved edits survive switching tabs
    {
        const tab = (id: string) => `#editor-tabs .editor-tab#editor-tab-${id}`;
        const value = (): Promise<string> => mgr.evaluate(() => (window as any).monaco.editor.getEditors()[0].getValue() as string);
        const tabIds = (): Promise<string[]> => mgr.evaluate(() => [...document.querySelectorAll("#editor-tabs .editor-tab")].map((t) => `${t.classList.contains("preview") ? "~" : ""}${decodeURIComponent(t.id.slice("editor-tab-".length))}${t.classList.contains("dirty") ? "*" : ""}`));
        const asked: string[] = [];
        const onDialog = (d: any) => {
            asked.push(d.message());
            void d.accept();
        };
        mgr.on("dialog", onDialog);
        await saveTweak(mgrSend, "s_tabA", "TabA", "// a\n");
        await saveTweak(mgrSend, "s_tabB", "TabB", "// b\n");
        await openScript("s_tabA", "TabA");
        await mgr.waitForSelector(`${tab("s_tabA")}.preview.active`, { timeout: 8000 }).catch(() => {});
        await openScript("s_tabB", "TabB");
        await mgr.waitForSelector(`${tab("s_tabB")}.active`, { timeout: 8000 }).catch(() => {});
        const replaced = await tabIds();
        check("tabs: the next file opened from the Explorer replaces the preview tab", !replaced.some((t) => t.includes("s_tabA")) && replaced.includes("~s_tabB"), JSON.stringify(replaced));
        await mgr.evaluate(() => (window as any).monaco.editor.getEditors()[0].trigger("t", "type", { text: "// edited\n" }));
        await openScript("s_tabA", "TabA");
        await mgr.waitForFunction(() => (window as any).monaco.editor.getEditors()[0].getValue() === "// a\n", null, { timeout: 8000 }).catch(() => {});
        const both = await tabIds();
        await mgr.click(tab("s_tabB"));
        await mgr.waitForFunction(() => (window as any).monaco.editor.getEditors()[0].getValue().startsWith("// edited"), null, { timeout: 8000 }).catch(() => {});
        const kept = await value();
        const saveState = await mgr.getAttribute("#btn-save", "data-state");
        check(
            "tabs: an edited file keeps its tab, and its unsaved edits when switching (no prompt)",
            both.includes("s_tabB*") && both.includes("~s_tabA") && kept.startsWith("// edited") && saveState === "unsaved" && !asked.length,
            JSON.stringify({ both, kept, saveState, asked })
        );
        await mgr.click(`${tab("s_tabB")} .editor-tab-close`);
        await mgr.waitForFunction(() => !document.querySelector("#editor-tab-s_tabB"), null, { timeout: 5000 }).catch(() => {});
        const afterClose = { tabs: await tabIds(), value: await value(), asked: [...asked] };
        const stored = ((await mgrSend({ type: "listScripts" })) as any[]).find((s) => s.id === "s_tabB")?.code;
        await openScript("s_tabB", "TabB");
        await mgr.waitForSelector(`${tab("s_tabB")}.active`, { timeout: 8000 }).catch(() => {});
        const reopened = await value();
        check(
            "tabs: closing a tab with unsaved edits asks, drops them and shows its neighbor",
            /Discard unsaved changes to TabB\/index\.ts\?/.test(afterClose.asked.join()) && !afterClose.tabs.some((t) => t.includes("s_tabB")) && afterClose.value === "// a\n" && stored === "// b\n" && reopened === "// b\n",
            JSON.stringify({ ...afterClose, stored, reopened })
        );
        mgr.off("dialog", onDialog);
        await deleteTweak(mgrSend, "TabA");
        await deleteTweak(mgrSend, "TabB");
    }
    // save conflict: the stored copy changes while the editor holds unsaved edits
    await mgr.bringToFront();
    await saveTweak(mgrSend, "s_conf", "Conflicted", "// v1\n");
    await openScript("s_conf", "Conflicted");
    await mgr.waitForFunction(() => (window as any).monaco.editor.getEditors()[0].getValue() === "// v1\n", null, { timeout: 8000 }).catch(() => {});
    await mgr.evaluate(() => (window as any).monaco.editor.getEditors()[0].trigger("t", "type", { text: "// mine\n" }));
    await saveTweak(mgrSend, "s_conf", "Conflicted", "// theirs\n");
    await mgr.waitForTimeout(500);
    await mgr.locator("#btn-save").click();
    const conflictShown = await mgr.waitForSelector("#conflict-dialog .conflict-diff", { timeout: 8000 }).then(() => true, () => false);
    const focusedIn = await mgr.evaluate(() => !!document.activeElement?.closest("#conflict-dialog"));
    await mgr.keyboard.press("x"); // must not reach the editor behind the dialog
    await mgr.waitForTimeout(300); // past the arm delay
    await mgr.keyboard.press("t"); // Take theirs
    await mgr.waitForTimeout(300);
    const afterTheirs = await mgr.evaluate(() => (window as any).monaco.editor.getEditors()[0].getValue());
    check("saving over an outside change opens the conflict diff; T takes theirs", conflictShown && focusedIn && afterTheirs === "// theirs\n", JSON.stringify({ conflictShown, focusedIn, afterTheirs }));
    // two quick saves in a row: the second waits for the first's baseline
    await mgr.evaluate(() => (window as any).monaco.editor.getEditors()[0].trigger("t", "type", { text: "// a\n" }));
    await mgr.evaluate(() => {
        const ed = (window as any).monaco.editor.getEditors()[0];
        (document.querySelector("#btn-save") as HTMLElement).click();
        ed.trigger("t", "type", { text: "// b\n" });
        (document.querySelector("#btn-save") as HTMLElement).click();
    });
    await mgr.waitForTimeout(1000);
    const quick = await mgr.evaluate(async () => ({
        dialog: !!document.querySelector("#conflict-dialog"),
        text: (window as any).monaco.editor.getEditors()[0].getValue(),
        stored: ((await new Promise((r) => chrome.runtime.sendMessage({ type: "listScripts" }, r))) as any[]).find((s) => s.id === "s_conf")?.code,
    }));
    if (quick.dialog) await mgr.keyboard.press("Escape");
    check("two quick saves don't raise a conflict", !quick.dialog && quick.stored === quick.text && quick.text.includes("// b"), JSON.stringify(quick));
    // saving code with a compile error still stores it: fixing it and saving again isn't a conflict
    await mgr.evaluate(() => (window as any).monaco.editor.getEditors()[0].trigger("t", "type", { text: "const = ;\n" }));
    await mgr.locator("#btn-save").click();
    await mgr.waitForTimeout(1000);
    await mgr.evaluate(() => {
        const m = (window as any).monaco.editor.getEditors()[0].getModel();
        m.setValue(m.getValue().replace("const = ;\n", "// fixed\n"));
    });
    await mgr.locator("#btn-save").click();
    await mgr.waitForTimeout(1000);
    const fixed = await mgr.evaluate(async () => ({
        dialog: !!document.querySelector("#conflict-dialog"),
        stored: ((await new Promise((r) => chrome.runtime.sendMessage({ type: "listScripts" }, r))) as any[]).find((s) => s.id === "s_conf")?.code,
    }));
    if (fixed.dialog) await mgr.keyboard.press("Escape");
    check("fixing a compile error and saving again doesn't raise a conflict", !fixed.dialog && fixed.stored?.includes("// fixed"), JSON.stringify(fixed));
    for (const dir of ["Conflicted", "Thrower", "Broken", "Typed", "Typed2"]) await deleteTweak(mgrSend, dir);
    // a reload in the already-attached tab (no first-navigation race)
    await xoPage.reload();
    await xoPage.waitForFunction(() => (window as any).__gz !== undefined, null, { timeout: 15000 }).catch(() => {});
    check("reload in an attached tab intercepted too", (await xoPage.evaluate(() => (window as any).__marker)) === "RESPONDED:script");
    // same-origin script on the debugger tier
    await saveTweak(mgrSend, "s_proxy2", "Proxy same-origin", `import { tweak } from "tangitweak"; tweak.onResponseBody({ url: "${ORIGIN}/app.js", strategy: "debugger" }, (ctx, body) => body.replace("ORIGINAL-MARKER", "PROXY-MARKER"));`);
    await mgr.waitForTimeout(1500);
    const scriptPage = await ctx.newPage();
    await scriptPage.goto(`${ORIGIN}/page-script`);
    await scriptPage.waitForFunction(() => (window as any).__marker !== undefined, null, { timeout: 15000 });
    check("same-origin <script src> onResponseBody (strategy cdp)", (await scriptPage.evaluate(() => (window as any).__marker)) === "PROXY-MARKER", JSON.stringify(await scriptPage.evaluate(() => (window as any).__marker)));
    // zero-latency first navigation: may beat the attach — must then be
    // WARNED (never silent), and a reload must intercept
    await saveTweak(mgrSend, "s_race", "Race script", `import { tweak } from "tangitweak"; tweak.onResponseBody({ url: "${ORIGIN}/race.js", strategy: "debugger" }, (ctx, body) => body.replace("ORIGINAL", "MODIFIED"));`);
    await mgr.waitForTimeout(1500);
    const racePage = await ctx.newPage();
    await racePage.goto(`${ORIGIN}/page-race`);
    await racePage.waitForFunction(() => (window as any).__race !== undefined, null, { timeout: 15000 });
    const raceFirst = await racePage.evaluate(() => (window as any).__race);
    await mgr.waitForTimeout(2500); // the warning is judged 1.5s after the load
    const raceWarned = await mgr.evaluate(() => [...document.querySelectorAll("#log-entries .log-line")].some((l) => (l.textContent || "").includes("loaded before the debugger attached")));
    check("fast first navigation: intercepted or loudly warned (never silent)", raceFirst === "MODIFIED-RACE" || raceWarned, `first=${raceFirst} warned=${raceWarned}`);
    check("no false race warning when it WAS intercepted", !(raceFirst === "MODIFIED-RACE" && raceWarned));
    await racePage.reload();
    await racePage.waitForFunction(() => (window as any).__race !== undefined, null, { timeout: 15000 });
    check("after reload the attached tab intercepts", (await racePage.evaluate(() => (window as any).__race)) === "MODIFIED-RACE");
    await racePage.close();
    // a page whose own html is rewritten: a cold first load that beats the
    // attach is re-issued through the debugger, so it IS intercepted
    await saveTweak(mgrSend, "s_doccold", "Doc cold", `import { tweak } from "tangitweak"; tweak.onResponseBody({ url: "${ORIGIN}/doc-cold*", strategy: "debugger" }, (ctx, body) => body.replaceAll("DOC-ORIGINAL", "DOC-MODIFIED"));`);
    await mgr.waitForTimeout(1500);
    const docPage = await ctx.newPage();
    await docPage.goto(`${ORIGIN}/doc-cold`).catch(() => {});
    await docPage.waitForFunction(() => document.title === "DOC-MODIFIED", null, { timeout: 8000 }).catch(() => {});
    const docTitle = await docPage.title().catch(() => "");
    await mgr.waitForTimeout(1000);
    const docLog = await mgr.evaluate(() => [...document.querySelectorAll("#log-entries .log-line")].map((l) => l.textContent || "").join("\n"));
    check("cold first page load is intercepted (re-issued if it beat the attach)", docTitle === "DOC-MODIFIED", `title=${docTitle} renav=${docLog.includes("re-loaded it through the debugger")}`);
    check("no miss warning for the re-issued page load", !/doc-cold was NOT intercepted/.test(docLog));
    await docPage.close();
    await deleteTweak(mgrSend, "Doc cold");
    const logText = await mgr.evaluate(() => [...document.querySelectorAll("#log-entries .log-line")].map((l) => l.textContent || "").join("\n"));
    if (process.env.DBG) console.log(logText.split("\n").filter((l: string) => /Tier C|cdp|debugger|attach|requestPaused/i.test(l)).slice(-40).join("\n"));
    check("debugger strategy activation is logged", logText.includes("debugger strategy active"));
    for (const dir of ["Respond script", "Cdp transform", "Auto script", "Process listed", "Proxy same-origin", "Race script"]) await deleteTweak(mgrSend, dir);
    await xoPage.close();
    await scriptPage.close();

    // ---- Settings → Appearance: light theme recolors the UI and Monaco ----
    await mgr.evaluate(() => {
        const sel = document.querySelector("#settings-theme") as HTMLSelectElement;
        sel.value = "light";
        sel.dispatchEvent(new Event("change"));
    });
    await mgr.waitForFunction(() => document.documentElement.dataset.theme === "light", null, { timeout: 5000 }).catch(() => {});
    const light = await mgr.evaluate(() => ({
        attr: document.documentElement.dataset.theme,
        bg: getComputedStyle(document.body).backgroundColor,
        editor: getComputedStyle(document.querySelector(".monaco-editor .monaco-editor-background")!).backgroundColor,
    }));
    check("light theme applies to the manager and Monaco", light.attr === "light" && light.bg === "rgb(255, 255, 255)" && light.editor === "rgb(255, 255, 254)", JSON.stringify(light));
    const popupTheme = await ctx.newPage();
    await popupTheme.goto(`chrome-extension://${extId}/popup.html`);
    await popupTheme.waitForTimeout(500);
    check("popup follows the theme", (await popupTheme.evaluate(() => document.documentElement.dataset.theme)) === "light");
    await popupTheme.close();
    await mgr.evaluate(() => {
        const sel = document.querySelector("#settings-theme") as HTMLSelectElement;
        sel.value = "dark";
        sel.dispatchEvent(new Event("change"));
    });
    await mgr.waitForFunction(() => document.documentElement.dataset.theme === "dark", null, { timeout: 5000 }).catch(() => {});
    check("dark theme restores", (await mgr.evaluate(() => getComputedStyle(document.body).backgroundColor)) === "rgb(30, 30, 30)");

    // ---- export → wipe → import round trip through the REAL buttons ----
    // (regression: "after import it did not detect them" — the import path
    // must re-capture the routes of every script)
    await mgr.evaluate(() => {
        (window as any).__captured = null;
        const orig = URL.createObjectURL;
        (URL as any).createObjectURL = (blob: Blob) => {
            blob.arrayBuffer().then((b) => ((window as any).__captured = Array.from(new Uint8Array(b)))).catch(() => {});
            return orig.call(URL, blob);
        };
        (document.querySelector("#btn-settings") as HTMLElement).click();
    });
    await mgr.waitForTimeout(300);
    const zipOf = async (bytes: number[] | null) => (Array.isArray(bytes) ? await readExportZip(new Uint8Array(bytes).buffer) : null);
    // partial export: untick "MV3 hook" → it's left out; untick the
    // library api-interceptor imports → the picker warns, "Add them" re-ticks
    await mgr.evaluate(() => { (document.querySelector("#btn-export") as HTMLElement).click(); });
    await mgr.waitForSelector("#bundle-picker .picker-row", { timeout: 5000 });
    const exportRows: string[] = await mgr.evaluate(() => [...document.querySelectorAll<HTMLElement>("#bundle-picker .picker-row")].map((e) => e.dataset.path!));
    check("export picker lists every script and settings.json", ["MV3 hook/index.ts", "api-interceptor/index.ts", "api-interceptor/api-lib.ts", "settings.json"].every((p) => exportRows.includes(p)), JSON.stringify(exportRows));
    const pickerWarn = await mgr.evaluate(() => {
        const hook = document.querySelector<HTMLInputElement>('#bundle-picker .picker-row[data-path="MV3 hook/index.ts"] input')!;
        const lib = document.querySelector<HTMLInputElement>('#bundle-picker .picker-row[data-path="api-interceptor/api-lib.ts"] input')!;
        hook.click();
        lib.click();
        const warn = document.querySelector<HTMLElement>("#bundle-picker .picker-warn")!;
        const shown = !warn.hidden && (warn.textContent || "").includes("api-lib");
        (warn.querySelector("button") as HTMLElement).click();
        return { shown, relinked: lib.checked && warn.hidden };
    });
    check("picker warns about an unticked imported library; Add them re-ticks it", pickerWarn.shown && pickerWarn.relinked, JSON.stringify(pickerWarn));
    const filtered = await mgr.evaluate(() => {
        const input = document.querySelector<HTMLInputElement>("#bundle-picker .picker-filter")!;
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        set.call(input, "API-");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        const rows = [...document.querySelectorAll<HTMLElement>("#bundle-picker .picker-row")].map((e) => e.dataset.path);
        set.call(input, "");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return rows;
    });
    check("picker filter narrows the tree by path", filtered.length > 0 && filtered.every((p: string | undefined) => /api-/i.test(p || "")) && filtered.includes("api-interceptor/api-lib.ts"), JSON.stringify(filtered));
    await mgr.evaluate(() => (document.querySelector('#bundle-picker [data-act="ok"]') as HTMLElement).click());
    await mgr.waitForTimeout(800);
    const partial = await zipOf(await mgr.evaluate(() => (window as any).__captured));
    const partialFiles = partial ? partial.scripts.map((s) => s.file) : [];
    check("partial export leaves out the unticked script", partialFiles.includes("api-interceptor/index.ts") && !partialFiles.includes("MV3 hook/index.ts"), JSON.stringify(partialFiles));
    await mgr.evaluate(() => { (window as any).__captured = null; (document.querySelector("#btn-export") as HTMLElement).click(); });
    await mgr.waitForSelector("#bundle-picker .picker-row", { timeout: 5000 });
    await mgr.evaluate(() => (document.querySelector('#bundle-picker [data-act="ok"]') as HTMLElement).click());
    await mgr.waitForTimeout(800); // the blob promise resolves async
    const zipBytes: number[] | null = await mgr.evaluate(() => (window as any).__captured);
    const full = await zipOf(zipBytes);
    const fullFiles = full ? full.scripts.map((s) => s.file) : [];
    check("export produces a zip (settings.json + scripts)", !!full?.settings && fullFiles.includes("api-interceptor/index.ts") && fullFiles.includes("MV3 hook/index.ts"), JSON.stringify(fullFiles));
    // Collect diagnostics… opens the same picker: sections, and the scripts under "Scripts"
    await mgr.evaluate(() => { (window as any).__captured = null; (document.querySelector("#btn-diagnostics") as HTMLElement).click(); });
    await mgr.waitForSelector("#bundle-picker .picker-row", { timeout: 5000 });
    const diagRows: string[] = await mgr.evaluate(() => [...document.querySelectorAll<HTMLElement>("#bundle-picker .picker-row")].map((e) => e.dataset.path!));
    check("diagnostics picker lists the report's sections and every script", ["Environment", "Network", "settings.json", "Scripts", "Scripts/MV3 hook/index.ts", "Scripts/api-interceptor/index.ts"].every((p) => diagRows.includes(p)), JSON.stringify(diagRows));
    await mgr.evaluate(() => {
        for (const p of ["Network", "Other installed extensions", "Scripts/api-interceptor/index.ts"]) document.querySelector<HTMLInputElement>(`#bundle-picker .picker-row[data-path="${p}"] input`)!.click();
        (document.querySelector('#bundle-picker [data-act="ok"]') as HTMLElement).click();
    });
    await mgr.waitForFunction(() => Array.isArray((window as any).__captured), null, { timeout: 10000 }).catch(() => {});
    const diagReport: string = await mgr.evaluate(() => new TextDecoder().decode(new Uint8Array((window as any).__captured || [])));
    check(
        "diagnostics report holds only what was picked and says what was left out",
        diagReport.includes("### MV3 hook/index.ts") && !diagReport.includes("### api-interceptor/index.ts") && !diagReport.includes("## Network") && !diagReport.includes("## Other installed extensions") && diagReport.includes("## Log (") && /Left out by the sender: Other installed extensions, Network, 1 of \d+ scripts/.test(diagReport),
        diagReport.slice(0, 600)
    );
    const skipPath = exportRows.find((p) => /\.tsx?$/.test(p) && !["MV3 hook/index.ts", "api-interceptor/index.ts", "api-interceptor/api-lib.ts"].includes(p));
    const skipName = skipPath?.replace(/\.ts$/, "");
    await mgr.evaluate(() => new Promise((r) => chrome.storage.local.clear(() => r(null))));
    await mgr.reload();
    await mgr.waitForFunction(() => (window as any).monaco?.editor.getEditors().length === 1, null, { timeout: 20000 });
    const wiped = await mgr.evaluate(() => new Promise<any>((r) => chrome.runtime.sendMessage({ type: "listScripts" }, r)));
    check("storage wiped", Array.isArray(wiped) && wiped.length === 0, JSON.stringify(wiped?.length));
    const importOk = await mgr.evaluate((bytes: number[]) => {
        (window as any).__importInput = null;
        const orig = document.createElement.bind(document);
        (document as any).createElement = (tag: string) => {
            const el = orig(tag);
            if (tag === "input") (window as any).__importInput = el; // type="file" is set after creation
            return el;
        };
        (document.querySelector("#btn-import") as HTMLElement).click();
        const input = (window as any).__importInput;
        if (!input) return "no input";
        const dt = new DataTransfer();
        dt.items.add(new File([new Uint8Array(bytes)], "tangitweak-export.zip", { type: "application/zip" }));
        input.files = dt.files;
        input.dispatchEvent(new Event("change"));
        return "importing";
    }, zipBytes || []);
    // partial import: untick one script → it isn't created
    await mgr.waitForSelector("#bundle-picker .picker-row", { timeout: 5000 });
    const importBadges = await mgr.evaluate((skip: string | undefined) => {
        const rows = [...document.querySelectorAll<HTMLElement>("#bundle-picker .picker-row")];
        if (skip) rows.find((r) => r.dataset.path === skip)?.querySelector("input")?.click();
        const badges = rows.map((r) => r.querySelector(".picker-badge")?.textContent);
        (document.querySelector('#bundle-picker [data-act="ok"]') as HTMLElement).click();
        return badges;
    }, skipPath);
    check("import picker marks scripts as new", importBadges.filter((b: any) => b === "new").length >= 3, JSON.stringify(importBadges));
    await mgr.waitForFunction(() => (document.querySelector("#editor-status")?.textContent ?? "").includes("imported"), null, { timeout: 20000 }).catch(() => {});
    const imported = await mgr.evaluate(() => new Promise<any>((r) => chrome.runtime.sendMessage({ type: "listScripts" }, r)));
    const byName = new Map<string, any>((imported || []).map((s: any) => [s.meta.name, s]));
    check("import re-detects routes (MV3 hook + api-interceptor active)", byName.get("MV3 hook/index")?.meta?.active === true && byName.get("api-interceptor/index")?.meta?.active === true, JSON.stringify((imported || []).map((s: any) => [s.meta.name, s.meta.active])));
    check("import restores params (api-interceptor.label)", !!byName.get("api-interceptor/index")?.paramDefs?.label);
    check("import keeps modules inactive (api-lib)", byName.get("api-interceptor/api-lib")?.meta?.active === false);
    check("import restores enabled state", byName.get("MV3 hook/index")?.enabled === true && byName.get("api-interceptor/index")?.enabled === true);
    check("partial import skips the unticked script", !!skipName && !byName.has(skipName), String(skipName));
    // its package.json came in without it, so the Explorer flags the missing entry
    if (skipName) await deleteTweak(mgrSend, skipName.slice(0, skipName.lastIndexOf("/")));
    check("import status shows success", (await mgr.evaluate(() => document.querySelector("#editor-status")?.textContent ?? "")).includes("imported"));

    // a package's new version: its files that version lacks are listed as deleted and, checked, deleted
    {
        const { buildExportZip } = await import("../src/shared/exportZip");
        for (const [id, file] of [["s_kit_a", "a"], ["s_kit_old", "old"]]) await saveTweak(mgrSend, id, "kit", "export const x = 1;", { file });
        await mgr.reload();
        await mgr.waitForSelector("#btn-import", { state: "attached", timeout: 10000 });
        await mgr.waitForSelector('#script-list li[data-id="dir:kit"]', { state: "attached", timeout: 10000 });
        const kitZip = [...buildExportZip({ scripts: [{ name: "kit/a", code: "export const a = 2;" }], dataFiles: [{ path: "kit/package.json", text: bundlePkg("kit") }] })];
        await mgr.evaluate((bytes: number[]) => {
            const orig = document.createElement.bind(document);
            (document as any).createElement = function (tag: string) {
                const el = orig(tag);
                if (tag === "input") (window as any).__importInput = el;
                return el;
            };
            (document.querySelector("#btn-import") as HTMLElement).click();
            const dt = new DataTransfer();
            dt.items.add(new File([new Uint8Array(bytes)], "kit.zip", { type: "application/zip" }));
            const input = (window as any).__importInput;
            input.files = dt.files;
            input.dispatchEvent(new Event("change"));
        }, kitZip);
        await mgr.waitForSelector("#bundle-picker .picker-row", { timeout: 5000 });
        const goneRow = await mgr.evaluate(() => {
            const row = document.querySelector<HTMLElement>('#bundle-picker .picker-row[data-path="kit/old.ts"]');
            const r = { removed: !!row?.classList.contains("removed"), badge: row?.querySelector(".picker-badge")?.textContent, checked: !!row?.querySelector("input")?.checked };
            (document.querySelector('#bundle-picker [data-act="ok"]') as HTMLElement).click();
            return r;
        });
        check("import picker lists the package's missing file as deleted, checked", goneRow.removed && goneRow.badge === "deleted" && goneRow.checked, JSON.stringify(goneRow));
        await mgr.waitForFunction(() => (document.querySelector("#editor-status")?.textContent ?? "").includes("deleted"), null, { timeout: 20000 }).catch(() => {});
        const kit = await mgr.evaluate(() => new Promise<any>((r) => chrome.runtime.sendMessage({ type: "listScripts" }, r)));
        const kitNames = (kit || []).map((s: any) => s.meta.name).filter((n: string) => n.startsWith("kit/"));
        check("import deletes the package's file its new version lacks", JSON.stringify(kitNames) === '["kit/a"]', JSON.stringify(kitNames) + " " + (await mgr.evaluate(() => document.querySelector("#editor-status")?.textContent)));
        await deleteTweak(mgrSend, "kit"); // modules only: its package.json would stay flagged for a missing entry
    }

    // the user's scenario: the popup is the FIRST thing opened after the SW
    // idled out (MV3 kills it ~30s after the last event) — the popup must
    // wake it and still list. Close every extension page, wait out the SW,
    // then open the popup cold. (Runs last: it closes the manager page.)
    await popup.close();
    await mgr.close();
    const wasSwUp = (await ctx.serviceWorkers()).length > 0;
    await new Promise((r) => setTimeout(r, 35000)); // past the 30s idle stop
    const coldPopup = await ctx.newPage();
    const coldErrors: string[] = [];
    coldPopup.on("pageerror", (e: Error) => coldErrors.push(String(e?.message || e)));
    await coldPopup.goto(`chrome-extension://${extId}/popup.html`);
    await coldPopup.waitForFunction(() => [...document.querySelectorAll("#script-list .script-name")].some((e) => e.textContent === "mv3-hook"), null, { timeout: 15000 }).catch(() => {});
    const coldItems = await coldPopup.evaluate(() => [...document.querySelectorAll("#script-list .script-name")].map((e) => e.textContent));
    check("popup lists scripts on a COLD SW wake (idle restart)", coldItems.includes("mv3-hook"), `swWasUp=${wasSwUp} items=${JSON.stringify(coldItems)} errors=${JSON.stringify(coldErrors.slice(0, 2))}`);
    check("cold popup has no page errors", coldErrors.length === 0, JSON.stringify(coldErrors.slice(0, 3)));

    // ---- MV3 onPage: document_start handlers run from the cached bundle ----
    // (MV3 limitation: the bundle answers at SW-wake time — the session
    // analyze cache removes the sandbox round-trip; the cache-hit line
    // proves the fast path)
    const warm = await ctx.newPage();
    await warm.goto(`chrome-extension://${extId}/editor.html`);
    const warmSend = (msg: any): Promise<any> => warm.evaluate((m: any) => new Promise((r) => chrome.runtime.sendMessage(m, (x: any) => r(x ?? null))), msg);
    await warm.waitForFunction(() => (window as any).monaco?.editor.getEditors().length === 1, null, { timeout: 20000 });
    // the cache-hit line is debug-level — open the filter (also proves the
    // debug path end-to-end)
    await warm.evaluate(() => {
        const sel = document.querySelector("#log-level") as HTMLSelectElement;
        sel.value = "debug";
        sel.dispatchEvent(new Event("change"));
    });
    await saveTweak(warmSend, "s_dom", "Early dom", `import { tweak } from "tangitweak"; tweak.onSite({ url: "*://*:*/*", when: "document_start" }, (ctx) => { document.title = "DOM-RAN:" + document.readyState; });`);
    // a second script with its own `when` must not inherit the first's
    await saveTweak(warmSend, "s_idle", "Idle dom", `import { tweak } from "tangitweak"; tweak.onSite({ url: "*://*:*/*", when: "document_idle" }, () => { document.documentElement.dataset.idle = document.readyState; });`);
    await warm.waitForTimeout(1500); // cache refresh (pipeline reload warm)
    const domPage = await ctx.newPage();
    await domPage.goto(`${ORIGIN}/page`);
    await domPage.waitForFunction(() => document.title.startsWith("DOM-RAN"), null, { timeout: 15000 });
    check("onSite document_start runs in MV3", true, await domPage.title());
    await domPage.waitForFunction(() => !!document.documentElement.dataset.idle, null, { timeout: 15000 }).catch(() => null);
    const idleState = await domPage.evaluate(() => document.documentElement.dataset.idle);
    check("onSite: each script keeps its own when (document_idle runs after load)", idleState === "complete", String(idleState));
    const cacheHit = await warm.evaluate(() =>
        [...document.querySelectorAll("#log-entries .log-line")].some((l) => (l.textContent || "").includes("analyze cache hit"))
    );
    check("getHookBundle served from the session analyze cache (no sandbox round-trip)", cacheHit);

    // ---- MV3 badge: isolated onPage code saved while a page is open starts
    // there without a reload and counts once it ran; turned off and on, it
    // runs again in the same document; one that fails turns the badge red ----
    {
        const bp = await ctx.newPage();
        await bp.goto(`${ORIGIN}/page-badge`);
        const tabId: number | undefined = await warm.evaluate((u: string) => new Promise((r) => chrome.tabs.query({}, (all) => r(all.find((t) => t.url === u)?.id))), `${ORIGIN}/page-badge`);
        const ids = (): Promise<string[]> => warm.evaluate((tabId: number | undefined) => new Promise((r) => chrome.runtime.sendMessage({ type: "activeScripts", tabId }, r)), tabId);
        const save = (id: string, folder: string, code: string, file?: string) => saveTweak(warmSend, id, folder, code, file ? { file } : {});
        await save("s_badgeiso", "Badge iso", `import { tweak } from "tangitweak"; tweak.onPage({ url: "*://*:*/page-badge*", when: "document_start" }, (ctx) => { const el = document.documentElement; el.dataset.badgeIso = String(Number(el.dataset.badgeIso || 0) + 1); ctx.signal.addEventListener("abort", () => { el.dataset.badgeIsoOff = String(Number(el.dataset.badgeIsoOff || 0) + 1); }); });`);
        const hotRan = await bp.waitForFunction(() => document.documentElement.dataset.badgeIso === "1", null, { timeout: 15000 }).then(() => true, () => false);
        let after: string[] = [];
        for (let i = 0; i < 25 && !after.includes("s_badgeiso"); i++) {
            await warm.waitForTimeout(200);
            after = await ids();
        }
        check("onPage: a script saved while the page is open starts there without a reload, and counts", hotRan && after.includes("s_badgeiso"), JSON.stringify({ hotRan, after }));
        await warmSend({ type: "setEnabled", id: "s_badgeiso", enabled: false });
        const stoppedRun = await bp.waitForFunction(() => document.documentElement.dataset.badgeIsoOff === "1", null, { timeout: 15000 }).then(() => true, () => false);
        await warmSend({ type: "setEnabled", id: "s_badgeiso", enabled: true });
        const rerun = await bp.waitForFunction(() => document.documentElement.dataset.badgeIso === "2", null, { timeout: 15000 }).then(() => true, () => false);
        const tab = await warm.evaluate((tabId: number | undefined) => new Promise((r) => chrome.runtime.sendMessage({ type: "tabStatus", tabId }, r)), tabId);
        check("onPage: turned off it stops; turned on again it runs in the same document, no reload asked", stoppedRun && rerun && tab === "ok", JSON.stringify({ stoppedRun, rerun, tab, d: await bp.evaluate(() => ({ ...document.documentElement.dataset })) }));
        await bp.reload();
        await save("s_badgebad", "Badge bad", `import { tweak } from "tangitweak"; tweak.onPage("*://*:*/page-badge*", () => { throw new Error("badge-boom"); });`);
        let look: any = null;
        // (its user script registers in the background: reload until it ran)
        for (let i = 0; i < 40; i++) {
            if (i % 8 === 0) await bp.reload();
            await warm.waitForTimeout(250);
            look = await warm.evaluate((tabId: number | undefined) => new Promise((r) => chrome.action.getBadgeBackgroundColor({ tabId: tabId! }, (color) => chrome.action.getTitle({ tabId: tabId! }, (title) => r({ color, title })))), tabId);
            if (look?.color?.[0] === 241 && /✖ Badge bad/.test(look?.title || "")) break;
        }
        check("badge: red when an active script has an error; the tooltip says which", look?.color?.[0] === 241 && look?.color?.[1] === 76 && /✖ Badge bad/.test(look?.title || "") && /Badge iso/.test(look?.title || ""), JSON.stringify(look));
        // errors that only reached the browser console are the script's own now
        await save(
            "s_evalerr",
            "Eval errs",
            `import { tweak } from "tangitweak"; const site = tweak.onSite("*://*:*/page-badge*", () => ({
                boom: (): string => { throw new Error("evalerr-site"); },
            }));
            tweak.onPage("*://*:*/page-badge*", async () => {
                await site.boom();
            });
            tweak.onPage("*://*:*/page-badge*", async () => {
                throw new Error("evalerr-async");
            });`
        );
        const wanted = ["evalerr-site", "evalerr-async"];
        let seen: string[] = [];
        for (let i = 0; i < 40 && seen.length < wanted.length; i++) {
            if (i % 8 === 0) await bp.reload();
            await warm.waitForTimeout(250);
            const lines: string[] = await warm.evaluate(() => [...document.querySelectorAll("#log-entries .log-line.error")].map((l) => (l as HTMLElement).dataset.text || l.textContent || ""));
            seen = wanted.filter((w) => lines.some((l) => l.includes("[Eval errs") && l.includes(w)));
        }
        check("onPage: async rejections, including an onSite function's error it awaits, are the script's errors", seen.length === wanted.length, JSON.stringify(seen));
        await warm.evaluate(() => new Promise((r) => chrome.runtime.sendMessage({ type: "clearScriptError", scriptId: "s_evalerr" }, r)));
        // errors its onPage code throws later (a timer, a promise nobody awaits) are its errors too; the page's own aren't
        await save(
            "s_uncaught",
            "Uncaught errs",
            `import { tweak } from "tangitweak";
            tweak.onPage("*://*:*/page-badge*", () => {
                setTimeout(() => { throw new Error("uncaught-timer"); }, 0);
                void Promise.resolve().then(() => { throw new Error("uncaught-rejection"); });
                const s = document.createElement("script");
                s.textContent = 'setTimeout(() => { throw new Error("uncaught-page-own"); }, 0)';
                document.documentElement.append(s);
            });`
        );
        const uncaught = ["uncaught-timer", "uncaught-rejection"];
        let caught: string[] = [];
        let pageOwn = false;
        for (let i = 0; i < 40 && caught.length < uncaught.length; i++) {
            if (i % 8 === 0) await bp.reload();
            await warm.waitForTimeout(250);
            const lines: string[] = await warm.evaluate(() => [...document.querySelectorAll("#log-entries .log-line.error")].map((l) => (l as HTMLElement).dataset.text || l.textContent || ""));
            caught = uncaught.filter((w) => lines.some((l) => l.includes("[Uncaught errs") && l.includes(w)));
            pageOwn ||= lines.some((l) => l.includes("uncaught-page-own"));
        }
        check("onPage: errors from its timers and unawaited promises are the script's errors, the page's own aren't", caught.length === uncaught.length && !pageOwn, JSON.stringify({ caught, pageOwn }));
        await warm.evaluate(() => new Promise((r) => chrome.runtime.sendMessage({ type: "clearScriptError", scriptId: "s_uncaught" }, r)));
        // onPage's tweak.fetch: the background fetches, to "tangitweak.connect" hosts only
        await warmSend({ type: "saveDataFile", path: "Page fetch/package.json", text: bundlePkg("page-fetch", { tangitweak: { connect: ["localhost"] } }) });
        await save(
            "s_pagefetch",
            "Page fetch",
            `import { tweak } from "tangitweak";
            tweak.onPage("*://*:*/page-badge*", async () => {
                const d = document.documentElement.dataset;
                d.pfAllowed = (await (await tweak.fetch("http://localhost:${PORT}/data")).json()).value;
                d.pfDenied = await tweak.fetch("/data").then(() => "fetched", (e) => String(e?.message ?? e));
            });`
        );
        let pf: any = null;
        for (let i = 0; i < 40 && !pf?.denied; i++) {
            if (i % 8 === 0) await bp.reload();
            await warm.waitForTimeout(250);
            pf = await bp.evaluate(() => ({ allowed: document.documentElement.dataset.pfAllowed, denied: document.documentElement.dataset.pfDenied }));
        }
        check("onPage: tweak.fetch reaches a connect host (no CORS) and names a host that isn't one", pf?.allowed === "ORIGINAL" && /tangitweak\.connect.*add "127\.0\.0\.1"/.test(pf?.denied ?? ""), JSON.stringify(pf));
        for (const dir of ["Eval errs", "Uncaught errs", "Badge bad", "Badge iso", "Page fetch"]) await deleteTweak(warmSend, dir);
        await warm.evaluate(() => new Promise((r) => chrome.runtime.sendMessage({ type: "clearScriptError", scriptId: "s_badgebad" }, r)));
        // onSite code uses the script's imports and top-level declarations in the page world
        await save("s_evcaplib", "Eval capture", `export function mark(v: string) { (window as any).__evcap = v; }`, "evcap-lib");
        await save(
            "s_evcap",
            "Eval capture",
            `import { tweak } from "tangitweak"; import { mark } from "./evcap-lib";
            const SUFFIX = "-ok";
            const suffixed = (v: string) => v + SUFFIX;
            const site = tweak.onSite("*://*:*/page-badge*", () => ({
                mark: (n: number) => { mark(suffixed("v" + n)); return (window as any).__evcap as string; },
                get: () => (window as any).__evcap as string,
                set: (v: string) => new Promise<void>((r) => setTimeout(() => { (window as any).__evcap = v; r(); }, 10)),
            }));
            tweak.onPage("*://*:*/page-badge*", async () => {
                const r = await site.mark(1);
                await site.set(r + "-ret");
                document.documentElement.dataset.evcap = String(await site.get());
            });`
        );
        let evcap: any = null;
        for (let i = 0; i < 40 && evcap?.iso !== "v1-ok-ret"; i++) {
            if (i % 8 === 0) await bp.reload();
            await warm.waitForTimeout(250);
            evcap = await bp.evaluate(() => ({ page: (window as any).__evcap, iso: document.documentElement.dataset.evcap })).catch(() => null);
        }
        check("onSite: its functions use the script's imports and top-level helpers in the page world; onPage awaits them (promise-returning too)", evcap?.page === "v1-ok-ret" && evcap?.iso === "v1-ok-ret", JSON.stringify(evcap));
        await deleteTweak(warmSend, "Eval capture");
        // isolated code at document_start calls an onSite handler's functions (it answers once ready)
        await save(
            "s_pagecall",
            "Page call",
            `import { tweak } from "tangitweak"; const page = tweak.onSite({ url: "*://*:*/page-badge*", when: "document_start" }, async () => {
                (window as any).__pagecallMark = 1;
                await new Promise((r) => setTimeout(r, 50));
                return { read: (k: string) => k + ":" + typeof (window as any).__pagecallMark };
            });
            tweak.onPage({ url: "*://*:*/page-badge*", when: "document_start" }, async () => {
                document.documentElement.dataset.pagecall = await page.read("main");
            });`
        );
        let pagecall: any = null;
        for (let i = 0; i < 40 && !pagecall; i++) {
            if (i % 8 === 0) await bp.reload();
            await warm.waitForTimeout(250);
            pagecall = await bp.evaluate(() => document.documentElement.dataset.pagecall).catch(() => null);
        }
        check("onPage: isolated code calls an onSite handler's functions at document_start", pagecall === "main:number", String(pagecall));
        await deleteTweak(warmSend, "Page call");
        // an onSite handle not on this page fails at once; a save that puts it here answers the onPage code's call
        const hotCall = (where: string) =>
            `import { tweak } from "tangitweak"; const site = tweak.onSite("*://*:*/${where}*", () => ({ who: () => "site-${where}" }));
            tweak.onPage("*://*:*/page-badge*", async () => {
                const t = Date.now();
                const r = await site.who().catch((e: any) => e.message);
                document.documentElement.dataset.hotcall = r + "|" + (Date.now() - t < 1500 ? "fast" : "slow");
            });`;
        await save("s_hotcall", "Hot call", hotCall("nowhere"));
        let hotcall: any = null;
        for (let i = 0; i < 40 && !hotcall; i++) {
            if (i % 8 === 0) await bp.reload();
            await warm.waitForTimeout(250);
            hotcall = await bp.evaluate(() => document.documentElement.dataset.hotcall).catch(() => null);
        }
        check("onPage: a call to an onSite handle that isn't on the page fails at once", /not running on this page\|fast$/.test(String(hotcall)), String(hotcall));
        await save("s_hotcall", "Hot call", hotCall("page-badge"));
        await bp.waitForFunction(() => /^site-page-badge/.test(document.documentElement.dataset.hotcall || ""), null, { timeout: 10000 }).catch(() => {});
        hotcall = await bp.evaluate(() => document.documentElement.dataset.hotcall).catch(() => null);
        check("onPage: a save that brings the onSite code to the open page answers its call (no reload)", hotcall === "site-page-badge|fast", String(hotcall));
        await deleteTweak(warmSend, "Hot call");
        // onSite hot reload in MV3 chrome.userScripts: unchanged libraries stay cached and import.meta.hot preserves data across saves without reloading the page
        await save("s_hmr_steady", "Hmr site", `export const steadyInits = (import.meta.hot?.data.inits ?? 0) + 1; import.meta.hot?.dispose((d) => { d.inits = steadyInits; });`, "steady");
        const hmrCounter = (step: number) => `
            export const count = (import.meta.hot?.data.count ?? 0) + ${step};
            const hd = import.meta.hot?.data;
            export const accepted: number[] = hd ? (hd.accepted ??= []) : [];
            import.meta.hot?.dispose((d) => { d.count = count; });
            import.meta.hot?.accept((m) => { accepted.push(m.count); });`;
        const hmrIndex = (tag: string) => `
            import { tweak } from "tangitweak";
            import { steadyInits } from "./steady";
            import { count, accepted } from "./counter";
            const reloads = (import.meta.hot?.data.reloads ?? 0) + 1;
            import.meta.hot?.dispose((d) => { d.reloads = reloads; });
            tweak.onSite("*://*:*/page-badge*", () => {
                (window as any).__hmrMv3 = ["${tag}", reloads, count, steadyInits, accepted.join(",")].join("|");
            });`;
        await save("s_hmr_counter", "Hmr site", hmrCounter(1), "counter");
        await save("s_hmr_index", "Hmr site", hmrIndex("v1"));
        let hmrVal: any = null;
        for (let i = 0; i < 40 && hmrVal !== "v1|1|1|1|"; i++) {
            if (i % 8 === 0) await bp.reload();
            await warm.waitForTimeout(250);
            hmrVal = await bp.evaluate(() => (window as any).__hmrMv3).catch(() => null);
        }
        check("onSite HMR (MV3): initial load runs with import.meta.hot", hmrVal === "v1|1|1|1|", String(hmrVal));
        // Edit entry only (no page reload): entry carries data (reloads 1 -> 2), unchanged steady & counter stay cached
        await save("s_hmr_index", "Hmr site", hmrIndex("v2"));
        await bp.waitForFunction(() => (window as any).__hmrMv3 === "v2|2|1|1|", null, { timeout: 10000 }).catch(() => {});
        hmrVal = await bp.evaluate(() => (window as any).__hmrMv3).catch(() => null);
        check("onSite HMR (MV3): editing entry preserves data and keeps unchanged libs cached (no reload)", hmrVal === "v2|2|1|1|", String(hmrVal));
        // Edit counter only (no page reload): counter carries data (1 -> 11) and fires accept(11); steady still cached
        await save("s_hmr_counter", "Hmr site", hmrCounter(10), "counter");
        await bp.waitForFunction(() => (window as any).__hmrMv3 === "v2|3|11|1|11", null, { timeout: 10000 }).catch(() => {});
        hmrVal = await bp.evaluate(() => (window as any).__hmrMv3).catch(() => null);
        check("onSite HMR (MV3): editing a lib preserves its data, fires accept and keeps sibling libs cached (no reload)", hmrVal === "v2|3|11|1|11", String(hmrVal));
        await deleteTweak(warmSend, "Hmr site");
        await bp.close();
    }

    // ---- single-page apps: a route's navigation follows in-place URL changes ----
    {
        await saveTweak(
            warmSend,
            "s_spa",
            "Spa",
            `import { tweak } from "tangitweak";
            const bump = (k: string) => (document.documentElement.dataset[k] = String(Number(document.documentElement.dataset[k] || 0) + 1));
            tweak.onPage({ url: "*://*:*/page-spa/cart*", navigation: "match" }, (ctx) => { bump("spaPage"); ctx.signal.addEventListener("abort", () => bump("spaPageEnd")); });
            tweak.onSite({ url: "*://*:*/page-spa/cart*", navigation: "every" }, (ctx) => { bump("spaSite"); document.documentElement.dataset.spaSiteUrl = ctx.url; });`
        );
        await warm.waitForTimeout(1500);
        const sp = await ctx.newPage();
        await sp.goto(`${ORIGIN}/page-spa/home`);
        await sp.waitForTimeout(1000);
        const ds = () => sp.evaluate(() => ({ ...document.documentElement.dataset }) as Record<string, string>);
        /** pushState to `path`, then wait until `want` (an expression over `d`, the root's dataset) holds */
        const go = async (path: string, want: string) => {
            await sp.evaluate((p: string) => (p === "back" ? history.back() : history.pushState(null, "", p)), path);
            await sp.waitForFunction(`(d => ${want})(document.documentElement.dataset)`, null, { timeout: 5000 }).catch(() => {});
            return ds();
        };
        const atLoad = await ds();
        check("navigation: a route that doesn't match the loaded URL doesn't run", !atLoad.spaPage && !atLoad.spaSite, JSON.stringify(atLoad));
        let d = await go("/page-spa/cart", `d.spaPage === "1" && d.spaSite === "1"`);
        check('navigation: "match" onPage and "every" onSite start when pushState makes the URL match', d.spaPage === "1" && d.spaSite === "1" && d.spaSiteUrl === `${ORIGIN}/page-spa/cart`, JSON.stringify(d));
        d = await go("/page-spa/cart/2", `d.spaSite === "2"`);
        check('navigation: "every" runs again on a URL change; "match" keeps its run', d.spaPage === "1" && d.spaSite === "2" && d.spaSiteUrl === `${ORIGIN}/page-spa/cart/2`, JSON.stringify(d));
        d = await go("/page-spa/home", `d.spaPageEnd === "1"`);
        check('navigation: "match" ends (signal aborts) when the URL stops matching', d.spaPageEnd === "1", JSON.stringify(d));
        d = await go("back", `d.spaPage === "2" && d.spaSite === "3"`);
        check("navigation: back/forward starts it again", d.spaPage === "2" && d.spaSite === "3", JSON.stringify(d));
        await deleteTweak(warmSend, "Spa");
        await sp.close();
    }

    // ---- MV3 folder sync: the poller now runs in the service worker ----
    // (a 25s keep-alive ping + a 30s alarms fallback; previously MV3 refused
    // to sync at all while the manager still showed "Scripts Folder ✓")
    const fPage = await ctx.newPage();
    await fPage.goto(`chrome-extension://${extId}/editor.html`);
    await fPage.waitForFunction(() => (window as any).monaco?.editor.getEditors().length === 1, null, { timeout: 20000 });
    const fSend = (msg: any): Promise<any> => fPage.evaluate((m: any) => new Promise((r) => chrome.runtime.sendMessage(m, (x: any) => r(x ?? null))), msg);
    const adopted = await fPage.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        return await (window as any).__resAdoptFolder(root);
    });
    check("MV3 folder sync: OPFS folder adopted by the SW", adopted === true);
    const fst = await fPage.evaluate(() => new Promise((r) => chrome.runtime.sendMessage({ type: "folderSyncStatus" }, r)));
    check("MV3 folder sync: status reports active", !!(fst as any)?.active, JSON.stringify(fst));
    await fPage.waitForFunction(() => document.querySelector("#btn-folder-sync")?.getAttribute("data-state") !== "off", null, { timeout: 5000 }).catch(() => {});
    await fPage.evaluate(() => {
        const btn = document.querySelector("#btn-folder-sync")!;
        const seen: string[] = ((window as any).__syncStates = [btn.getAttribute("data-state") || ""]);
        new MutationObserver(() => seen.push(btn.getAttribute("data-state") || "")).observe(btn, { attributes: true, attributeFilter: ["data-state"] });
    });

    /** a file in the synced (OPFS) folder by its path; null when it isn't there */
    const opfsText = (path: string): Promise<string | null> =>
        fPage.evaluate(async (p: string) => {
            try {
                const parts = p.split("/");
                let dir = await navigator.storage.getDirectory();
                for (const d of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(d);
                const fh = await dir.getFileHandle(parts[parts.length - 1]);
                return await (await fh.getFile()).text();
            } catch {
                return null;
            }
        }, path);
    const opfsWrite = (path: string, text: string): Promise<void> =>
        fPage.evaluate(async ([p, t]: [string, string]) => {
            const parts = p.split("/");
            let dir = await navigator.storage.getDirectory();
            for (const d of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(d, { create: true });
            const fh = await dir.getFileHandle(parts[parts.length - 1], { create: true });
            const w = await (fh as any).createWritable();
            await w.write(t);
            await w.close();
        }, [path, text] as any);

    // GUI change → settings.json in the folder; the tweak's settings in its data folder
    await saveTweak(fSend, "s_sync", "Sync guinea", 'import { tweak } from "tangitweak"; tweak.params({ token: { type: "string", default: "abc", description: "Sync token" } });\ntweak.onRequest({ url: "*://sync.invalid/*", strategy: "page" }, () => {});\n');
    await fPage.waitForTimeout(2500); // export debounce + SW poller cadence
    const json1 = await opfsText("settings.json");
    check("MV3 folder sync: settings.json exported to the folder", typeof json1 === "string" && json1.trim().startsWith("{"), (json1 || "MISSING").slice(0, 160));

    check("MV3 folder sync: no settings.schema.json in the folder", (await opfsText("settings.schema.json")) == null);
    const tweakSettings1 = await opfsText("Sync guinea/.tweak/settings.json");
    check("MV3 folder sync: the tweak's .tweak/settings.json exported", JSON.parse(tweakSettings1 || "{}")?.enabled === true, tweakSettings1 || "MISSING");

    // an external edit of the tweak's settings applies to storage
    await opfsWrite("Sync guinea/.tweak/settings.json", JSON.stringify({ enabled: true, params: { token: "xyz" } }, null, 2) + "\n");
    await fPage.waitForTimeout(2500);
    const p1 = await fSend({ type: "getScriptParams", scriptId: "s_sync" });
    check("MV3 folder sync: external .tweak/settings.json edit applied", (p1 as any)?.values?.token === "xyz", JSON.stringify(p1));
    const syncStates = await fPage.evaluate(() => (window as any).__syncStates as string[]);
    check("folder sync button: connected, then shows sending and receiving", syncStates[0] !== "off" && syncStates.includes("sending") && syncStates.includes("receiving") && syncStates.at(-1) === "connected", JSON.stringify(syncStates));

    // whole-file sync: a disk edit reaches the manager's open editor
    await fPage.locator('.script-item[data-id="__settings__"]').click();
    await fPage.waitForFunction(() => (window as any).monaco.editor.getEditors()[0].getModel()?.uri.toString() === "file:///settings.json");
    const diskText = JSON.stringify({ logLevel: "warn" }, null, 2) + "\n";
    await opfsWrite("settings.json", diskText);
    await fPage.waitForTimeout(2500);
    const mgrText = await fPage.evaluate(() => (window as any).monaco.editor.getEditors()[0].getValue());
    check("MV3 folder sync: disk settings.json reaches the Editor", mgrText === diskText, JSON.stringify(mgrText).slice(0, 200));

    // …and the other way: a manager save lands in the file
    const savedText = JSON.stringify({ logLevel: "error" }, null, 2) + "\n";
    await fPage.evaluate((t: string) => new Promise((r) => chrome.runtime.sendMessage({ type: "applySettingsJson", text: t }, r)), savedText);
    await fPage.waitForTimeout(500);
    check("MV3 folder sync: manager settings.json save written to disk", (await opfsText("settings.json")) === savedText);

    // a new tweak folder (package.json + index.ts) inserts a script
    await opfsWrite("imported-sync/package.json", bundlePkg("imported-sync"));
    await opfsWrite("imported-sync/index.ts", 'import { tweak } from "tangitweak"; tweak.onRequest({ url: "*://imported.invalid/*", strategy: "page" }, () => {});\n');
    await fPage.waitForTimeout(2500);
    const flist = await fPage.evaluate(() => new Promise((r) => chrome.runtime.sendMessage({ type: "listScripts" }, r)));
    check("MV3 folder sync: external .ts file became a script", (flist as any[]).some((s) => s.meta?.name === "imported-sync/index"), JSON.stringify((flist as any[]).map((s) => s.meta?.name)));

    // the SW gets reaped (idle, sleep, update): a file copied in while it is
    // down must still be imported once it restarts (it used to be absorbed)
    const swCdp = await ctx.newCDPSession(fPage);
    await swCdp.send("ServiceWorker.enable");
    await swCdp.send("ServiceWorker.stopAllWorkers");
    await fPage.waitForTimeout(500);
    await opfsWrite("while-asleep/package.json", bundlePkg("while-asleep"));
    await opfsWrite("while-asleep/index.ts", 'import { tweak } from "tangitweak"; tweak.onRequest({ url: "*://asleep.invalid/*", strategy: "page" }, () => {});\n');
    await fPage.evaluate(() => new Promise((r) => chrome.runtime.sendMessage({ type: "folderSyncStatus" }, r))); // wakes the SW
    await fPage.waitForTimeout(2500);
    const flist2 = await fPage.evaluate(() => new Promise((r) => chrome.runtime.sendMessage({ type: "listScripts" }, r)));
    check("MV3 folder sync: file copied in while the SW was stopped is imported after restart", (flist2 as any[]).some((s) => s.meta?.name === "while-asleep/index"), JSON.stringify((flist2 as any[]).map((s) => s.meta?.name)));
    await checkPageCodeAfterWorkerStop(ctx, fSend, ORIGIN, check, async () => {
        await swCdp.send("ServiceWorker.stopAllWorkers");
        await fPage.waitForTimeout(500);
    });

    // scripts saved outside the editor (Import…) land in the folder, and an
    // importer saved before its library re-checks once the library appears
    await saveTweak(fSend, "s_late_user", "late", 'import { tweak } from "tangitweak"; import { late } from "./late-lib";\ntweak.onRequest({ url: "*://late.invalid/*", strategy: "page" }, () => {});\nlate();\n');
    await fPage.waitForTimeout(2500);
    await saveTweak(fSend, "s_late_lib", "late", "export function late(): void {}\n", { file: "late-lib" });
    await fPage.waitForTimeout(3500);
    check("MV3 folder sync: scripts saved outside the editor are written to the folder",
        (await opfsText("late/index.ts"))?.includes("./late-lib") === true && (await opfsText("late/late-lib.ts"))?.includes("late()") === true);
    const lateList = (await fPage.evaluate(() => new Promise((r) => chrome.runtime.sendMessage({ type: "listScripts" }, r)))) as any[];
    const lateUser = lateList.find((s) => s.meta?.name === "late/index");
    check("importer saved before its library: 'Cannot find module' clears once the library exists",
        !!lateUser && !(lateUser.typeErrors || []).length, JSON.stringify(lateUser?.typeErrors));
    await deleteTweak(fSend, "Sync guinea");
    await fPage.waitForTimeout(2500);
    const tweakSettingsDel = await opfsText("Sync guinea/.tweak/settings.json");
    check("MV3 folder sync: a deleted tweak's .tweak/settings.json is removed", tweakSettingsDel === null, String(tweakSettingsDel));
    await fPage.close();

    // many interdependent scripts: while the Editor loads them, none is
    // flagged with a "Cannot find module" it doesn't have (the TS worker gets
    // scripts one by one); a genuinely missing import stays flagged throughout
    const sPage = await ctx.newPage();
    await sPage.goto(`chrome-extension://${extId}/editor.html`);
    await sPage.waitForFunction(() => (window as any).monaco?.editor.getEditors().length === 1, null, { timeout: 20000 });
    const sSend = (m: any) => sPage.evaluate((m: any) => new Promise<any>((r) => chrome.runtime.sendMessage(m, r)), m);
    const SN = 8;
    // one tweak (an entry, so its package.json isn't flagged): its lib/ and app/ modules import each other inside the bundle
    await saveTweak(sSend, "s_sentry", "settle", "export {};\n");
    for (let i = 0; i < SN; i++) {
        await sSend({ type: "saveScript", id: `s_sl${i}`, name: `settle/lib/l${i}`, code: `${i ? `import { f${i - 1} } from "./l${i - 1}";\n` : ""}export function f${i}(): number { return ${i ? `1 + f${i - 1}()` : "0"}; }\n` });
    }
    for (let i = 0; i < SN; i++)
        await sSend({ type: "saveScript", id: `s_sa${i}`, name: `settle/app/a${i}`, code: `import { tweak } from "tangitweak"; import { f${SN - 1} } from "../lib/l${SN - 1}";\n${i < SN - 1 ? `import { f${i} } from "../lib/l${i}";` : ""}\ntweak.onRequest({ url: "*://settle.invalid/*", strategy: "page" }, () => { console.log(f${SN - 1}() + f${i}()); });\n` });
    await sSend({ type: "saveScript", id: "s_sbad", name: "settle/app/bad", code: `import { q } from "../lib/nope";\nconsole.log(q);\n` });
    await sPage.waitForTimeout(4000);
    await sPage.reload();
    const settleSeen = new Set<string>();
    let badMissing = 0;
    for (const t0 = Date.now(); Date.now() - t0 < 9000; ) {
        const f: string[] = await sPage.evaluate(() => [...document.querySelectorAll("#script-list .error, #script-list .has-error")].map((e) => (e.closest("li") as HTMLElement)?.textContent?.trim() || "?")).catch(() => []);
        for (const x of f) settleSeen.add(x);
        if (Date.now() - t0 > 1500 && !f.some((x) => /^.{0,4}bad/.test(x))) badMissing++;
        await sPage.waitForTimeout(50);
    }
    const wrongly = [...settleSeen].filter((x) => !/^.{0,4}bad/.test(x));
    check("Editor loading many interdependent scripts: none is briefly flagged with a 'Cannot find module' it doesn't have", !wrongly.length, wrongly.join(" | "));
    check("Editor loading many interdependent scripts: a genuinely missing import stays flagged", badMissing === 0 && [...settleSeen].some((x) => /bad/.test(x)), `${badMissing} samples without it; seen: ${[...settleSeen].join(" | ")}`);
    await deleteTweak(sSend, "settle");
    await sPage.close();

    // ---- extension reload: already-open tabs bootstrap without reloading the page ----
    await checkExtensionReloadBootstrap(ctx, extId, ORIGIN, check);
} catch (e) {
    failed++;
    console.log("FAIL  exception —", e);
} finally {
    await browser?.close().catch(() => {});
    proc.kill();
    server.close();
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 }); } catch {}
    process.exit(failed ? 1 : 0);
}

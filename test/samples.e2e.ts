/**
 * Samples e2e (MV3 bundle, needs internet): installs each bundled sample on
 * its own, opens the URL from its "Try it" comment, and checks that the
 * visible effect is there — keeps the one-click samples working against the
 * real public sites they target.
 *
 * Usage: npm run build && E2E_CHROMIUM=/usr/bin/chromium npx tsx test/samples.e2e.ts
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { chromium, type Page } from "playwright-core";
import { resolveBrowser } from "./browserSetup";
import { SAMPLES } from "../src/ui/samples";
import { jsxElementAt } from "../src/shared/builtinSpecs";
import { deleteTweak, saveTweak } from "./e2eTweak";
import { chromeReady } from "./e2eChrome";

const EXT_ROOT = path.join(new URL("..", import.meta.url).pathname, "dist-chrome");
const EXT_ID = crypto.createHash("sha256").update(EXT_ROOT, "utf8").digest("hex").split("").map((c) => String.fromCharCode(parseInt(c, 16) + 97)).join("").slice(0, 32);

const text = (p: Page) => p.evaluate(() => document.body?.innerText || "");
// the first navigation in a fresh tab can beat the debugger attach (see
// README "MV3 readiness") — load once to warm it, then load for real
const open = async (p: Page, url: string) => {
    await p.goto(url).catch(() => {});
    await p.goto(url);
};

/** poll `get` until `ok` (or the timeout), returning the last value */
async function until<T>(get: () => Promise<T>, ok: (v: T) => boolean, ms = 15000): Promise<T> {
    const end = Date.now() + ms;
    let v = await get().catch(() => undefined as T);
    while (!ok(v) && Date.now() < end) {
        await new Promise((r) => setTimeout(r, 200));
        v = await get().catch(() => undefined as T);
    }
    return v;
}

/** the script's overlay frame, once it holds `sel` */
const overlayFrame = (p: Page, sel: string) =>
    until(
        async () => {
            for (const f of p.frames().filter((f) => f.url().includes("/overlay.html"))) if (await f.evaluate((s) => !!document.querySelector(s), sel).catch(() => false)) return f;
            return null;
        },
        (f) => !!f
    );

// sample name → how to see its effect (opens the page itself)
const VERIFY: Record<string, (p: Page) => Promise<[boolean, string]>> = {
    "Overlay panel (React + tweak.globalStore)": async (p) => {
        await open(p, "https://dummyjson.com/");
        const f = await overlayFrame(p, "#tt-fetch");
        if (!f) return [false, "no overlay panel"];
        const fetchUser = async (prev: string) => {
            await f.evaluate(() => (document.getElementById("tt-fetch") as HTMLButtonElement).click());
            return until(() => f.evaluate(() => document.getElementById("tt-user")?.textContent || ""), (v) => !!v && v !== prev);
        };
        const mocked = await fetchUser("");
        await f.evaluate(() => (document.getElementById("tt-mock") as HTMLInputElement).click());
        const real = await fetchUser(mocked);
        return [mocked === "Mocked User" && !!real && real !== "Mocked User", `${mocked} → ${real}`];
    },
    "Watch and mock the site's fetch (tweak.siteStore)": async (p) => {
        await open(p, "https://dummyjson.com/");
        const f = await overlayFrame(p, "#tt-site-fetch");
        if (!f) return [false, "no overlay panel"];
        const fetchUser = async (prev: string) => {
            await f.evaluate(() => (document.getElementById("tt-site-fetch") as HTMLButtonElement).click());
            return until(() => f.evaluate(() => document.getElementById("tt-site-user")?.textContent || ""), (v) => !!v && v !== prev);
        };
        const real = await fetchUser("");
        const last = await until(() => f.evaluate(() => document.getElementById("tt-site-last")?.textContent || ""), (v) => v.includes("/users/1"));
        await f.evaluate(() => (document.getElementById("tt-site-mock") as HTMLInputElement).click());
        const mocked = await fetchUser(real);
        return [!!real && real !== "Mocked User" && mocked === "Mocked User" && !!last, `${real} → ${mocked} (${last})`];
    },
    "Overlay outline (calls + shortcut)": async (p) => {
        await open(p, "https://en.wikipedia.org/wiki/Cat");
        const f = await overlayFrame(p, "#tt-outline a");
        if (!f) return [false, "no outline"];
        const links = await f.evaluate(() => document.querySelectorAll("#tt-outline a").length);
        await f.evaluate(() => (document.querySelectorAll("#tt-outline a")[3] as HTMLElement).click());
        const scrolled = await until(() => p.evaluate(() => scrollY), (y) => y > 500);
        await p.keyboard.press("Alt+Shift+O");
        const hidden = await until(() => f.evaluate(() => (document.getElementById("tt-outline") as HTMLElement).hidden === true), (h) => h);
        return [links > 3 && scrolled > 500 && hidden, JSON.stringify({ links, scrolled, hidden })];
    },
    "Redirect a URL": async (p) => {
        await open(p, "https://en.wikipedia.org/wiki/Cat");
        const h1 = await p.evaluate(() => document.querySelector("h1")?.textContent || "");
        return [h1 === "Dog", h1];
    },
    "Block requests": async (p) => {
        await open(p, "https://en.wikipedia.org/wiki/Cat");
        const loaded = await p.evaluate(() => [...document.images].filter((i) => i.src.includes("upload.wikimedia.org") && i.complete && i.naturalWidth > 0).length);
        return [loaded === 0, `${loaded} images loaded`];
    },
    "Modify request headers": async (p) => {
        await open(p, "https://postman-echo.com/headers");
        const t = await text(p);
        return [t.includes("hello from TangiTweak"), t.slice(0, 120)];
    },
    "CORS unlock": async (p) => {
        await open(p, "https://example.org/");
        const r = await p.evaluate(() => fetch("https://example.com/").then((r) => r.text()).catch((e) => "ERR " + e));
        return [r.includes("Example Domain"), r.slice(0, 80)];
    },
    "Replace a fetch/XHR response": async (p) => {
        await open(p, "https://dummyjson.com/");
        const t = await p.waitForFunction(() => /\/users\/1"\) → \{/.test(document.body?.innerText || "") && document.body.innerText, null, { timeout: 15000 }).then((h) => h.jsonValue() as Promise<string>);
        return [t.includes("Mocked User"), t.slice(0, 120)];
    },
    "Transform an API response": async (p) => {
        await open(p, "https://dummyjson.com/");
        const t = await p.waitForFunction(() => /\/todos\/1"\) → \{/.test(document.body?.innerText || "") && document.body.innerText, null, { timeout: 15000 }).then((h) => h.jsonValue() as Promise<string>);
        return [t.includes("Transformed by TangiTweak") && t.includes('"completed":true'), t.slice(0, 160)];
    },
    "Rewrite page HTML": async (p) => {
        await open(p, "https://example.com/");
        const t = await text(p);
        return [t.includes("Rewritten by TangiTweak") && (await p.title()) === "Rewritten Domain", await p.title()];
    },
    "DOM / title changes": async (p) => {
        await open(p, "https://en.wikipedia.org/wiki/Cat");
        await p.waitForTimeout(1000);
        const h1 = await p.evaluate(() => document.querySelector("h1")?.textContent || "");
        return [h1 === "Hello from TangiTweak" && (await p.title()).startsWith("🎯"), h1];
    },
    "Serve a local file": async (p) => {
        await open(p, "https://en.wikipedia.org/robots.txt");
        const t = await text(p);
        return [t.includes("Served by TangiTweak"), t.slice(0, 80)];
    },
    "Per-script storage": async (p) => {
        const hits = async () => Number(((await p.waitForSelector("#tt-visits", { timeout: 15000 }).then((e) => e?.textContent())) || "").match(/(\d+)$/)?.[1] || 0);
        await open(p, "https://en.wikipedia.org/wiki/Cat");
        const a = await hits();
        await p.reload();
        const b = await hits();
        return [a > 0 && b === a + 1, `${a} → ${b}`];
    },
    "Parameters (tweak.params)": async (p) => {
        await open(p, "https://postman-echo.com/headers");
        const t = await text(p);
        return [/"x-mode":\s*"dev"/.test(t) && /"x-retries":\s*"3"/.test(t) && /"x-tags":\s*"tangitweak"/.test(t), t.slice(0, 200)];
    },
};

let failed = 0;
const check = (name: string, ok: boolean, extra = ""): void => {
    if (!ok) failed++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? " — " + extra : ""}`);
};

const profile = mkdtempSync(path.join(tmpdir(), "reso-samples-"));
const proc = spawn(await resolveBrowser(), ["--headless=new", `--user-data-dir=${profile}`, `--load-extension=${EXT_ROOT}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", "about:blank"], { stdio: "ignore" });
await chromeReady(profile);
const watchdog = setTimeout(() => {
    console.log("FAIL  global watchdog timeout");
    process.exit(1);
}, 300000);

let browser: any;
try {
    const [port] = readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n");
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 90000 });
    const ctx = browser.contexts()[0];
    const mgr = await ctx.newPage();
    await mgr.goto(`chrome-extension://${EXT_ID}/editor.html`);
    const send = (msg: any) => mgr.evaluate((m: any) => new Promise<any>((r) => chrome.runtime.sendMessage(m, r)), msg);

    for (const n of SAMPLES.map((s) => s.name)) check(`"${n}" has a verifier`, n in VERIFY);
    for (const s of SAMPLES) check(`"${s.name}" names a URL to try`, /Try it: .*https:\/\//.test(s.code));
    for (const s of SAMPLES) check(`"${s.name}" needs no local helper`, !/strategy:[^,}]*"helper"/.test(s.code));

    // onboarding: the welcome page lists every sample on a fresh profile, and
    // Try it adds the sample, waits until it runs and opens its page already changed
    await mgr.waitForSelector("#welcome:not([hidden]) .welcome-card", { timeout: 15000 }).catch(() => {});
    check("welcome page shows every sample", (await mgr.locator(".welcome-card").count()) === SAMPLES.length);
    try {
        const opened = ctx.waitForEvent("page", { timeout: 20000 });
        await mgr.click('.welcome-card[data-sample="Redirect a URL"] .welcome-try');
        const tab = await opened;
        await tab.waitForLoadState("domcontentloaded");
        const h1 = await tab.evaluate(() => document.querySelector("h1")?.textContent || "");
        check("welcome: Try it opens the page with the sample running", h1 === "Dog" && (await mgr.locator("#welcome").isHidden()), h1);
        await tab.close();
    } catch (e) {
        check("welcome: Try it opens the page with the sample running", false, String(e).split("\n")[0]);
    }
    // the tweak Try it added: its whole folder
    for (const s of await send({ type: "listScripts" })) await send(s.meta.name.includes("/") ? { type: "deleteFolder", path: s.meta.name.split("/")[0] } : { type: "deleteScript", id: s.id });

    for (const sample of SAMPLES) {
        const verify = VERIFY[sample.name];
        if (!verify) continue;
        const id = "sample_" + sample.name.replace(/\W+/g, "_");
        // a tweak of its own, as Use this adds it (.tsx when it has JSX)
        const saved = await saveTweak(send, id, id, sample.code, jsxElementAt(sample.code) >= 0 ? { file: "index.tsx" } : {});
        await new Promise((r) => setTimeout(r, 1500)); // pipeline reload → tiers armed
        const page = await ctx.newPage();
        try {
            const [ok, detail] = await verify(page);
            check(sample.name, ok && !saved?.error, saved?.error || detail.replace(/\s+/g, " "));
        } catch (e) {
            check(sample.name, false, String(e).split("\n")[0]);
        }
        await page.close();
        await deleteTweak(send, id);
        await new Promise((r) => setTimeout(r, 300));
    }
} catch (e) {
    check("run", false, String(e));
} finally {
    clearTimeout(watchdog);
    await browser?.close().catch(() => {});
    proc.kill();
    await new Promise((r) => setTimeout(r, 500));
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 5 }); } catch { /* best effort */ }
}
console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
process.exit(failed ? 1 : 0);

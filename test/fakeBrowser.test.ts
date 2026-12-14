/**
 * The extension's built bundles (dist-chrome) in the in-process fake browser
 * (test/fakeBrowser): the service worker, offscreen sandbox, content
 * scripts and user script worlds wired as in Chrome, in milliseconds.
 * Run `npm run build` first.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { FakeBrowser, type FakeBrowserOptions, type Tab } from "./fakeBrowser/browser";
import { ensureBuilt } from "./fakeBrowser/ensureBuilt";
import { saveTweak } from "./e2eTweak";

beforeAll(() => ensureBuilt(), 180_000);

const ORIGIN = "http://site.test";

/** a test site: pages are small HTML documents that mark the page's own world; /api/* answers JSON */
const web: FakeBrowserOptions["web"] = ({ url }) => {
    if (url.pathname.startsWith("/api/")) return { headers: { "content-type": "application/json" }, body: JSON.stringify({ from: "server", path: url.pathname }) };
    // a page with one same-origin iframe
    if (url.pathname === "/framed") return { headers: { "content-type": "text/html" }, body: '<!doctype html><title>framed</title><iframe src="/framed-child"></iframe>' };
    return { headers: { "content-type": "text/html" }, body: `<!doctype html><html><head><title>Shop</title><script>window.__pageMark = "page"</script></head><body><h1>${url.pathname}</h1></body></html>` };
};

let browser: FakeBrowser | undefined;
afterEach(async () => {
    await browser?.close();
    browser = undefined;
});

async function launch(opts: FakeBrowserOptions = {}) {
    browser = await FakeBrowser.launch({ web, ...opts });
    const editor = browser.extensionClient();
    return { b: browser, send: editor.send, idle: () => editor.send({ type: "whenIdle" }) };
}

/** polls `read` until `ok` (or `ms` pass); returns the last value */
async function waitFor<T>(read: () => T, ok: (v: T) => boolean, ms = 5000): Promise<T> {
    const end = Date.now() + ms;
    let v = read();
    while (!ok(v) && Date.now() < end) {
        await new Promise((r) => setTimeout(r, 10));
        v = read();
    }
    return v;
}

const dataset = (tab: Tab) => ({ ...tab.document.documentElement.dataset }) as Record<string, string>;

/** onSite and onPage code that marks the page with version `v` (and which world onSite ran in) */
const hotCode = (v: string) => `import { tweak } from "tangitweak";
tweak.onSite({ url: "${ORIGIN}/hot*", when: "document_end" }, () => {
    const d = document.documentElement.dataset;
    d.siteV = "${v}";
    d.siteRuns = String(Number(d.siteRuns || 0) + 1);
    d.siteWorld = (window as any).__pageMark === "page" ? "site" : "isolated";
});
tweak.onPage({ url: "${ORIGIN}/hot*", when: "document_end" }, () => {
    document.documentElement.dataset.pageV = "${v}";
});`;

describe("fake browser: the extension boots", () => {
    it("starts the service worker without errors", async () => {
        const { b, idle } = await launch();
        await idle();
        expect(b.errors).toEqual([]);
        expect(b.consoleLines.some((l) => l.text.includes("background ready"))).toBe(true);
    });

    it("saves a tweak and lists it (compiled in the offscreen sandbox)", async () => {
        const { b, send, idle } = await launch();
        await saveTweak(send, "s_api", "Api", `import { tweak } from "tangitweak";\ntweak.onRequest({ url: "${ORIGIN}/api/*", strategy: "page" }, () => ({ replaceResponse: { body: "MOCKED" } }));\n`);
        await idle();
        const s = (await send({ type: "listScripts" })).find((x: any) => x.id === "s_api");
        expect(s?.meta?.routes?.length).toBe(1);
        expect(s?.error ?? null).toBe(null);
        expect(b.errors).toEqual([]);
    });
});

describe("fake browser: network handlers", () => {
    it("a page strategy handler answers the page's fetch (hook → bridge → worker → sandbox)", async () => {
        const { b, send, idle } = await launch();
        await saveTweak(send, "s_api", "Api", `import { tweak } from "tangitweak";\ntweak.onRequest({ url: "${ORIGIN}/api/items", strategy: "page" }, () => ({ replaceResponse: { body: "MOCKED" } }));\n`);
        await idle();
        const tab = await b.openTab(`${ORIGIN}/shop`);
        expect((await tab.fetch("/api/items")).text).toBe("MOCKED");
        // a request no handler matches goes to the server
        expect(JSON.parse((await tab.fetch("/api/other")).text)).toEqual({ from: "server", path: "/api/other" });
        expect(b.errors).toEqual([]);
    });
});

describe("fake browser: page code (user scripts)", () => {
    it("onSite runs in the page's world and onPage beside it, at load", async () => {
        const { b, send, idle } = await launch({ userScripts: "on" });
        await saveTweak(send, "s_hot", "hot", hotCode("v1"));
        await idle();
        const tab = await b.openTab(`${ORIGIN}/hot`);
        const d = await waitFor(() => dataset(tab), (d) => d.siteV === "v1" && d.pageV === "v1");
        expect(d).toMatchObject({ siteV: "v1", pageV: "v1", siteRuns: "1", siteWorld: "site" });
        expect(b.errors).toEqual([]);
    });

    it("a save applies to the open page in place (no reload)", async () => {
        const { b, send, idle } = await launch({ userScripts: "on" });
        await saveTweak(send, "s_hot", "hot", hotCode("v1"));
        await idle();
        const tab = await b.openTab(`${ORIGIN}/hot`);
        await waitFor(() => dataset(tab), (d) => d.pageV === "v1");
        tab.eval(`window.__sameDocument = true`);
        await saveTweak(send, "s_hot", "hot", hotCode("v2"));
        await idle();
        const d = await waitFor(() => dataset(tab), (d) => d.siteV === "v2" && d.pageV === "v2");
        expect(d).toMatchObject({ siteV: "v2", pageV: "v2", siteRuns: "2" });
        expect(tab.eval(`window.__sameDocument`)).toBe(true);
        expect(b.errors).toEqual([]);
    });

    it("a save after the worker was stopped still reaches the open page", async () => {
        const { b, send, idle } = await launch({ userScripts: "on" });
        await saveTweak(send, "s_hot", "hot", hotCode("w1"));
        await idle();
        const tab = await b.openTab(`${ORIGIN}/hot`);
        await waitFor(() => dataset(tab), (d) => d.pageV === "w1");
        b.stopWorker();
        await saveTweak(send, "s_hot", "hot", hotCode("w2"));
        await idle();
        const d = await waitFor(() => dataset(tab), (d) => d.siteV === "w2" && d.pageV === "w2");
        expect(d).toMatchObject({ siteV: "w2", pageV: "w2" });
        expect(b.errors).toEqual([]);
    });

    it("without the user scripts permission, page code doesn't run and the status says why", async () => {
        const { b, send, idle } = await launch({ userScripts: "no-permission" });
        await saveTweak(send, "s_hot", "hot", hotCode("v1"));
        await idle();
        const tab = await b.openTab(`${ORIGIN}/hot`);
        await new Promise((r) => setTimeout(r, 100));
        expect(dataset(tab).siteV).toBeUndefined();
        expect((await send({ type: "userScriptsStatus" }))?.status).toBe("no-permission");
    });
});

describe("fake browser: the page hook", () => {
    it("runs once per frame (top and iframe); a page can't load it, only what the manifest exposes", async () => {
        const { b } = await launch();
        let hookLoads = 0;
        const file = b.file.bind(b);
        (b as any).file = (p: string) => (/(^|\/)hook\.js$/.test(p.split(/[?#]/)[0]) && hookLoads++, file(p));
        const tab = await b.openTab(`${ORIGIN}/framed`);
        await waitFor(() => tab.docs.length, (n) => n === 2);
        await new Promise((r) => setTimeout(r, 200));
        expect({ frames: tab.docs.length, hookLoads }).toEqual({ frames: 2, hookLoads: 2 });
        const load = (path: string) => tab.window.fetch(`${b.origin}/${path}`).then((r: any) => r.status, () => "blocked");
        expect(await load("hook.js")).toBe("blocked");
        expect(await load("overlay.js")).toBe(200);
        expect(b.errors).toEqual([]);
    });
});

describe("fake browser: the toolbar button", () => {
    it("its tooltip names a tweak whose code doesn't compile", async () => {
        const { b, send, idle } = await launch();
        const tab = await b.openTab(`${ORIGIN}/shop`);
        await saveTweak(send, "s_broken", "Broken", "const = ;");
        await idle();
        const title = await waitFor(() => b.badge.get(tab.id)?.title ?? "", (t) => t.includes("Broken"));
        expect(title).toContain("✖ Broken/index has errors");
    });
});

describe("fake browser: onPage switched off and on", () => {
    it("starts in an open page without a reload; off it stops, on it runs again in the same document", async () => {
        const { b, send, idle } = await launch({ userScripts: "on" });
        const tab = await b.openTab(`${ORIGIN}/badge`);
        tab.eval(`window.__sameDocument = true`);
        await saveTweak(send, "s_iso", "iso", `import { tweak } from "tangitweak"; tweak.onPage({ url: "${ORIGIN}/badge*", when: "document_start" }, (ctx) => { const el = document.documentElement; el.dataset.iso = String(Number(el.dataset.iso || 0) + 1); ctx.signal.addEventListener("abort", () => { el.dataset.isoOff = String(Number(el.dataset.isoOff || 0) + 1); }); });`);
        await idle();
        expect((await waitFor(() => dataset(tab), (d) => d.iso === "1")).iso).toBe("1");
        let active: string[] = [];
        for (const end = Date.now() + 5000; Date.now() < end && !active.includes("s_iso"); await new Promise((r) => setTimeout(r, 20))) active = await send({ type: "activeScripts", tabId: tab.id });
        expect(active).toContain("s_iso");
        await send({ type: "setEnabled", id: "s_iso", enabled: false });
        expect((await waitFor(() => dataset(tab), (d) => d.isoOff === "1")).isoOff).toBe("1");
        await send({ type: "setEnabled", id: "s_iso", enabled: true });
        expect((await waitFor(() => dataset(tab), (d) => d.iso === "2")).iso).toBe("2");
        expect(await send({ type: "tabStatus", tabId: tab.id })).toBe("ok");
        expect(tab.eval(`window.__sameDocument`)).toBe(true);
        expect(b.errors).toEqual([]);
    });

    it("switched off after the worker stopped, it still stops", async () => {
        const { b, send, idle } = await launch({ userScripts: "on" });
        await saveTweak(send, "s_iso", "iso", `import { tweak } from "tangitweak"; tweak.onPage({ url: "${ORIGIN}/badge*", when: "document_start" }, (ctx) => { const el = document.documentElement; el.dataset.iso = String(Number(el.dataset.iso || 0) + 1); ctx.signal.addEventListener("abort", () => { el.dataset.isoOff = String(Number(el.dataset.isoOff || 0) + 1); }); });`);
        await idle();
        const tab = await b.openTab(`${ORIGIN}/badge`);
        await waitFor(() => dataset(tab), (d) => d.iso === "1");
        b.stopWorker();
        await send({ type: "setEnabled", id: "s_iso", enabled: false });
        await idle();
        expect((await waitFor(() => dataset(tab), (d) => d.isoOff === "1")).isoOff).toBe("1");
        expect(b.errors).toEqual([]);
    });

    it("user scripts allowed after a page loaded: its onPage code starts there", async () => {
        const { b, send, idle } = await launch({ userScripts: "no-permission" });
        await saveTweak(send, "s_iso", "iso", `import { tweak } from "tangitweak"; tweak.onPage({ url: "${ORIGIN}/badge*", when: "document_start" }, () => { const el = document.documentElement; el.dataset.iso = String(Number(el.dataset.iso || 0) + 1); });`);
        await idle();
        const tab = await b.openTab(`${ORIGIN}/badge`);
        await new Promise((r) => setTimeout(r, 100));
        expect(dataset(tab).iso).toBeUndefined();
        tab.eval(`window.__sameDocument = true`);
        b.grantUserScripts();
        await idle();
        const d = await waitFor(() => dataset(tab), (d) => d.iso === "1");
        expect(d.iso).toBe("1");
        expect(tab.eval(`window.__sameDocument`)).toBe(true);
        expect(b.errors).toEqual([]);
    });
});

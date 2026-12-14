/**
 * Hot-apply: a saved change reaching the open tabs, in the fake browser
 * (test/fakeBrowser). A tab on screen gets it right away, a hidden one when
 * it's shown; neither may be skipped, whatever comes in between.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { FakeBrowser, type Tab } from "./fakeBrowser/browser";
import { ensureBuilt } from "./fakeBrowser/ensureBuilt";
import { saveTweak } from "./e2eTweak";

beforeAll(() => ensureBuilt(), 180_000);

const ORIGIN = "http://site.test";
const web = ({ url }: { url: URL }) =>
    url.pathname.startsWith("/api/") || url.pathname.startsWith("/new/") ? { headers: { "content-type": "text/plain" }, body: "REAL" } : { headers: { "content-type": "text/html" }, body: "<!doctype html><title>Shop</title><h1>shop</h1>" };

let browser: FakeBrowser | undefined;
afterEach(async () => {
    await browser?.close();
    browser = undefined;
});

/** a tweak answering the page's requests to `path`/… with `body` (the page's hook claims only its routes' URLs) */
const api = (body: string, path = "/api/") => `import { tweak } from "tangitweak";\ntweak.onRequest({ url: "${ORIGIN}${path}*", strategy: "page" }, () => ({ replaceResponse: { body: "${body}" } }));\n`;

async function launch() {
    browser = await FakeBrowser.launch({ web, userScripts: "on" });
    const editor = browser.extensionClient();
    return { b: browser, send: editor.send, idle: () => editor.send({ type: "whenIdle" }) };
}

/** what the tab's request to `path`x gets, once it's `want` (or after `ms`) */
async function apiText(tab: Tab, want: string, ms = 5000, path = "/api/"): Promise<string> {
    const end = Date.now() + ms;
    let text = "";
    while (Date.now() < end) {
        text = (await tab.fetch(`${path}x`)).text;
        if (text === want) break;
        await new Promise((r) => setTimeout(r, 50));
    }
    return text;
}

describe("fake browser: hot-apply reaches every tab", () => {
    it("a tab shown while an update waits for the tab list gets it (the list may still have it hidden)", async () => {
        const { b, send, idle } = await launch();
        await saveTweak(send, "s_api", "Api", api("V1"));
        await idle();
        const tab = await b.openTab(`${ORIGIN}/shop`);
        expect(await apiText(tab, "V1")).toBe("V1");
        // another tab in front: the shop is hidden
        await b.openTab(`${ORIGIN}/other`);
        // the worker's tab list comes back late, from before the user switches back to the shop
        const tabs = b.worker!.chrome.tabs;
        const query = tabs.query;
        tabs.query = (q: unknown, cb: (r: unknown) => void) => {
            // (the hot update's list: the worker lists tabs for its toolbar badges too)
            if (!new Error().stack?.includes("pushHotUpdate")) return query.call(tabs, q, cb);
            tabs.query = query;
            return query.call(tabs, q, (r: unknown) => {
                const listed = JSON.parse(JSON.stringify(r));
                b.activate(tab.id);
                setTimeout(() => cb(listed), 100);
            });
        };
        // the update moves the tweak to another URL: the shop's hook has to learn it
        await send({ type: "saveScript", id: "s_api", code: api("V2", "/new/") });
        await idle();
        expect(await apiText(tab, "V2", 3000, "/new/")).toBe("V2");
    });

    it("a hidden tab that missed an update gets it when shown, also after the worker restarted in between", async () => {
        const { b, send, idle } = await launch();
        await saveTweak(send, "s_api", "Api", api("V1"));
        await idle();
        const tab = await b.openTab(`${ORIGIN}/shop`);
        expect(await apiText(tab, "V1")).toBe("V1");
        await b.openTab(`${ORIGIN}/other`);
        // saved while the shop is hidden: it's only marked
        await send({ type: "saveScript", id: "s_api", code: api("V2", "/new/") });
        await idle();
        // Chrome stops the idle worker; a message starts it again
        b.stopWorker();
        await idle();
        b.activate(tab.id);
        expect(await apiText(tab, "V2", 3000, "/new/")).toBe("V2");
    });

    it("a user script registration that failed is tried again, without waiting for another change", async () => {
        const { b, send, idle } = await launch();
        const us = b.worker!.chrome.userScripts;
        const register = us.register;
        let failing = true;
        let calls = 0;
        us.register = (...a: unknown[]) => (calls++, failing ? Promise.reject(new Error("Chrome is busy")) : register.apply(us, a));
        await saveTweak(send, "s_site", "Site", `import { tweak } from "tangitweak";\ntweak.onSite({ url: "${ORIGIN}/shop*", when: "document_end" }, () => { document.documentElement.dataset.site = "ran"; });\n`);
        await idle();
        expect(calls).toBeGreaterThan(0);
        failing = false;
        // registered on a retry (seconds later): a page opened then runs it
        const end = Date.now() + 5000;
        while (![...b.userScripts.keys()].some((id) => id.includes("s_site")) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
        const tab = await b.openTab(`${ORIGIN}/shop`);
        expect(tab.document.documentElement.dataset.site).toBe("ran");
    }, 15_000);
});

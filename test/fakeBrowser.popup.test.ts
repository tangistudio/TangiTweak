/**
 * The toolbar popup (popup.html, its real api.ts) against the real worker in
 * the fake browser: what it shows for the tab under it, and its switches.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { FakeBrowser } from "./fakeBrowser/browser";
import { ensureBuilt } from "./fakeBrowser/ensureBuilt";
import { saveTweak } from "./e2eTweak";

beforeAll(() => ensureBuilt(), 180_000);

const ORIGIN = "http://site.test";
const web = ({ url }: { url: URL }) =>
    url.pathname.startsWith("/api/") || url.pathname.startsWith("/kaboom")
        ? { headers: { "content-type": "text/plain" }, body: "REAL" }
        : { headers: { "content-type": "text/html" }, body: "<!doctype html><title>Shop</title><h1>shop</h1>" };

let browser: FakeBrowser | undefined;
afterEach(async () => {
    await browser?.close();
    browser = undefined;
});

async function waitFor<T>(read: () => T, ok: (v: T) => boolean, ms = 5000): Promise<T> {
    const end = Date.now() + ms;
    let v = read();
    while (!ok(v) && Date.now() < end) {
        await new Promise((r) => setTimeout(r, 20));
        v = read();
    }
    return v;
}

/** the popup's rows: name, whether it's on, active on this tab, its error mark */
const rowsOf = (doc: any) =>
    [...doc.querySelectorAll("#script-list li.script-item")].map((li: any) => ({
        name: li.querySelector(".script-name")?.textContent?.trim(),
        on: li.querySelector('[role="switch"]')?.getAttribute("aria-checked") === "true",
        active: li.querySelector(".active-ind")?.getAttribute("aria-label") === "active on this tab",
        error: li.querySelector(".err-ind")?.getAttribute("aria-label") ?? null,
    }));

describe("fake browser: the popup", () => {
    it("lists the tweaks, which ran on the tab under it and which failed; its switch turns one off", async () => {
        browser = await FakeBrowser.launch({ web });
        const b = browser;
        const editor = b.extensionClient();
        await saveTweak(editor.send, "s_api", "Api", `import { tweak } from "tangitweak";\ntweak.onRequest({ url: "${ORIGIN}/api/*", strategy: "page" }, () => ({ replaceResponse: { body: "MOCKED" } }));\n`);
        await saveTweak(editor.send, "s_boom", "Thrower", `import { tweak } from "tangitweak";\ntweak.onRequest({ url: "${ORIGIN}/kaboom*", strategy: "page" }, () => { throw new Error("kaboom"); });\n`);
        await saveTweak(editor.send, "s_idle", "Elsewhere", `import { tweak } from "tangitweak";\ntweak.onRequest({ url: "https://other.test/*", strategy: "page" }, () => undefined);\n`);
        await editor.send({ type: "whenIdle" });
        const tab = await b.openTab(`${ORIGIN}/shop`);
        expect((await tab.fetch("/api/items")).text).toBe("MOCKED");
        await tab.fetch("/kaboom").catch(() => {});
        await editor.send({ type: "whenIdle" });

        const popup = await b.openPopup();
        const rows = await waitFor(
            () => rowsOf(popup.document),
            (r) => r.length === 3 && r.some((x) => x.name === "thrower" && x.error)
        );
        expect(rows).toEqual([
            { name: "api", on: true, active: true, error: null },
            { name: "elsewhere", on: true, active: false, error: null },
            { name: "thrower", on: true, active: true, error: "runtime error" },
        ]);
        expect(popup.document.querySelector("#active-summary")?.textContent).toContain("2 active on this tab");

        // its switch turns the tweak off: the page's request reaches the server again
        popup.document.querySelector('#script-list li.script-item [role="switch"]').click();
        await waitFor(
            () => rowsOf(popup.document)[0]?.on,
            (on) => on === false
        );
        await editor.send({ type: "whenIdle" });
        const after = await waitFor(
            () => tab.fetch("/api/items").then((r) => r.text),
            () => true
        );
        expect(await after).toBe("REAL");
        await popup.close();
        expect(b.errors).toEqual([]);
    }, 30_000);
});

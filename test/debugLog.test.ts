import { beforeEach, describe, expect, it } from "vitest";
import { clearDebugBuffer, dlogLevel, entryText, getDebugBuffer, logger, receivedEntry, tagText } from "../src/shared/debugLog";

beforeEach(() => clearDebugBuffer());

describe("debug log context", () => {
    it("a scoped logger puts its tags on every line, and .with adds more", () => {
        const L = logger("pipeline", { tabId: 812, frameId: 0, url: "https://mail.example/inbox#msg" });
        L.debug("getHookBundle responding", { routes: 3, kb: 41, skipped: undefined });
        L.with({ tweak: "Dark mode", tweakId: "s1" }).warn("onSite code didn't run", { error: new Error("boom") });
        const [a, b] = getDebugBuffer();
        expect(a).toMatchObject({ src: "pipeline", level: "debug", msg: "getHookBundle responding", tags: { tabId: 812, frameId: 0, url: "https://mail.example/inbox" }, data: { routes: 3, kb: 41 } });
        expect(a.data).not.toHaveProperty("skipped");
        expect(b).toMatchObject({ level: "warn", tags: { tabId: 812, frameId: 0, tweak: "Dark mode", tweakId: "s1" }, data: { error: "boom" } });
    });

    it("writes tags in a fixed order, quoting values with spaces, and data after the message", () => {
        expect(tagText({ url: "https://a/", tweak: "Dark mode", op: "reload#4", tabId: 812, frameId: 0, documentId: "0123456789ABCDEF", bundle: "9f3ac2d1e0" })).toBe('tab=812 frame=0 doc=01234567 tweak="Dark mode" bundle=9f3ac2d1 op=reload#4 url=https://a/');
        expect(tagText({ tweakId: "s1" })).toBe("tweakId=s1");
        expect(logger("pipeline", { tabId: -1, requestId: "77" }).tags).toEqual({ requestId: "77" });
        expect(tagText(undefined)).toBe("");
        expect(entryText({ msg: "synced", data: { files: 3, note: "two words" } })).toBe('synced  files=3 note="two words"');
    });

    it("an entry from a page gets the sender's tab, frame and document, keeping its own url", () => {
        const sender = { tab: { id: 7 }, frameId: 2, documentId: "DOC1", url: "https://page.example/" };
        const e = receivedEntry({ at: 5, src: "bridge", msg: "bridge ready", level: "debug", tags: { tabId: 99, tweak: "Ads", url: "https://cdn.example/x.js", bogus: 1 }, data: { n: 1, o: { deep: true } } }, sender);
        expect(e).toEqual({ at: 5, src: "bridge", msg: "bridge ready", level: "debug", tags: { tabId: 7, frameId: 2, documentId: "DOC1", url: "https://cdn.example/x.js", tweak: "Ads" }, data: { n: 1, o: '{"deep":true}' } });
        expect(receivedEntry({ at: 1, src: "bridge", msg: "x" }, sender).tags).toEqual({ tabId: 7, frameId: 2, documentId: "DOC1", url: "https://page.example/" });
        // extension pages (editor, offscreen) aren't about a tab; junk levels are dropped
        expect(receivedEntry({ at: 1, src: "editor", msg: "saved", level: "loud" }, { url: "chrome-extension://x/editor.html" })).toEqual({ at: 1, src: "editor", msg: "saved" });
    });

    it("the old free-form calls still work, and an Error still makes an error line", () => {
        dlogLevel("sync", "info", "Folder sync:", { files: 2 }, new Error("disk gone"));
        expect(getDebugBuffer()[0]).toEqual({ at: expect.any(Number), src: "sync", msg: 'Folder sync: {"files":2} disk gone', level: "error" });
    });
});

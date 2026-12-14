import { describe, it, expect } from "vitest";
import { createBadgeCounter, toolbarLook, folderSyncIssue, BADGE_OK, BADGE_WARN, BADGE_ERROR } from "../src/background/badgeCounter";

const net = (url: string, exclude: string[] = []) => ({ kind: "onRequest", url: [url], exclude });
const page = (url: string, kind = "onDocument") => ({ kind, url: [url], exclude: [], when: "document_start" });
const script = (id: string, routes: any[], enabled = true, active = true) => ({ id, enabled, meta: { name: id.toUpperCase(), routes, active } }) as any;

describe("badge counter", () => {
    it("counts enabled scripts whose network routes match the page or its requests", () => {
        const scripts = [script("a", [net("*://site.test/*")]), script("b", [net("*://api.test/*")]), script("c", [net("*://other.test/*")])];
        const b = createBadgeCounter(() => scripts);
        expect(b.note(1, "https://site.test/", true)).toBe(1);
        expect(b.note(1, "https://api.test/x")).toBe(2);
        expect(b.note(1, "https://api.test/y")).toBe(2);
    });

    it("honors a route's exclude", () => {
        const b = createBadgeCounter(() => [script("a", [net("*://site.test/*", ["*://site.test/skip*"])])]);
        expect(b.note(1, "https://site.test/skip", true)).toBe(0);
        expect(b.note(1, "https://site.test/x")).toBe(1);
    });

    it("counts onPage code only once it ran on the tab, not when its URL matches", () => {
        const scripts = [script("p", [page("*://site.test/*")]), script("o", [page("*://site.test/*", "onOverlay")])];
        const b = createBadgeCounter(() => scripts);
        expect(b.note(1, "https://site.test/", true)).toBe(0);
        expect(b.ran(1, "p")).toBe(1);
        expect(b.ran(1, "p")).toBe(1);
        expect(b.ran(1, "o")).toBe(2);
        // the next page load starts over until the code runs again
        expect(b.note(1, "https://site.test/next", true)).toBe(0);
    });

    it("never counts a disabled or route-less script", () => {
        const b = createBadgeCounter(() => [script("a", [net("*://site.test/*")], false), script("b", [net("*://site.test/*")], true, false), script("c", [page("*://site.test/*")], false)]);
        expect(b.note(1, "https://site.test/", true)).toBe(0);
        expect(b.note(1, "https://site.test/x")).toBe(0);
        expect(b.ran(1, "c")).toBe(0);
        expect(b.ran(1, "unknown")).toBe(0);
    });

    it("drops a script disabled after it matched", () => {
        const scripts = [script("a", [net("*://site.test/*")]), script("b", [net("*://site.test/*")])];
        const b = createBadgeCounter(() => scripts);
        expect(b.note(1, "https://site.test/", true)).toBe(2);
        scripts[0].enabled = false;
        expect(b.count(1)).toBe(1);
        expect(b.note(1, "https://site.test/")).toBe(1);
        scripts.splice(1, 1);
        expect(b.count(1)).toBe(0);
    });

    it("lists the ids it counts", () => {
        const scripts = [script("a", [net("*://site.test/*")]), script("b", [net("*://api.test/*")]), script("c", [net("*://other.test/*")])];
        const b = createBadgeCounter(() => scripts);
        b.note(1, "https://site.test/", true);
        b.note(1, "https://api.test/x");
        expect(b.ids(1).sort()).toEqual(["a", "b"]);
        scripts[0].enabled = false;
        expect(b.ids(1)).toEqual(["b"]);
        expect(b.ids(9)).toEqual([]);
    });

    it("starts over on a new page load and forgets closed tabs", () => {
        const b = createBadgeCounter(() => [script("a", [net("*://one.test/*")]), script("b", [net("*://two.test/*")])]);
        b.note(1, "https://one.test/", true);
        expect(b.note(1, "https://two.test/", true)).toBe(1);
        expect(b.note(1, "chrome://newtab/", true)).toBe(0);
        b.note(2, "https://one.test/", true);
        b.forget(2);
        expect(b.count(2)).toBe(0);
    });

    it("saves and restores its counts (merging what was recorded since)", () => {
        const scripts = [script("a", [net("*://site.test/*")]), script("p", [page("*://site.test/*")])];
        const b = createBadgeCounter(() => scripts);
        b.note(1, "https://site.test/", true);
        b.ran(1, "p");
        const saved = JSON.parse(JSON.stringify(b.save()));
        const b2 = createBadgeCounter(() => scripts);
        b2.note(2, "https://site.test/", true);
        b2.restore(saved);
        b2.restore({ 3: "junk", 4: [1, "a"] });
        expect(b2.ids(1).sort()).toEqual(["a", "p"]);
        expect(b2.ids(2)).toEqual(["a"]);
        expect(b2.ids(4)).toEqual(["a"]);
    });
});

describe("toolbar look", () => {
    const none = { names: [], problems: [], notices: [], scriptProblems: [], waiting: [] };

    it("is the usual color with a list of the active scripts", () => {
        expect(toolbarLook(none)).toEqual({ text: "", color: BADGE_OK, title: "TangiTweak", warn: false });
        expect(toolbarLook({ ...none, names: ["One"], problems: [undefined] })).toEqual({ text: "1", color: BADGE_OK, title: "TangiTweak — 1 active script\n• One", warn: false });
    });

    it("turns amber for warnings and red for errors; the tooltip lists the scripts with problems first", () => {
        expect(toolbarLook({ ...none, names: ["A", "B"], problems: [undefined, "warning"], scriptProblems: [{ name: "B", problem: "warning" }] }).color).toBe(BADGE_WARN);
        const look = toolbarLook({
            ...none,
            names: ["A", "B", "C"],
            problems: ["error", "warning", undefined],
            scriptProblems: [
                { name: "B", problem: "warning" },
                { name: "A", problem: "error" },
                { name: "elsewhere", problem: "error" },
            ],
        });
        expect(look).toMatchObject({ text: "3", color: BADGE_ERROR, warn: false });
        expect(look.title).toBe(
            [
                "TangiTweak — 3 issues",
                "✖ A has errors",
                "✖ elsewhere has errors",
                "⚠ B has warnings",
                "  See Problems in the Editor.",
                "",
                "3 active scripts here:",
                "✖ A",
                "⚠ B",
                "• C",
            ].join("\n")
        );
    });

    it("lists every issue: the tab's notice, folder sync, code problems; the triangle keeps the count", () => {
        const sync = folderSyncIssue({ active: false, paused: true, path: "TangiTweak", activity: "idle" })!;
        const look = toolbarLook({
            names: ["tangiray/index"],
            problems: ["error"],
            notices: ["A tweak needs this tab to reload.", sync],
            scriptProblems: [{ name: "tangiray/index", problem: "error" }],
            waiting: [],
        });
        expect(look).toMatchObject({ text: "1", color: BADGE_ERROR, warn: true });
        expect(look.title.split("\n").slice(0, 4)).toEqual([
            "TangiTweak — 3 issues",
            "⚠ A tweak needs this tab to reload.",
            '⚠ Folder sync paused for "TangiTweak". Open the Editor and click Reconnect in Settings → Synced folder.',
            "✖ tangiray/index has errors",
        ]);
    });

    it("names every script with problems", () => {
        const scriptProblems = Array.from({ length: 7 }, (_, k) => ({ name: `s${k}`, problem: "warning" as const }));
        const title = toolbarLook({ ...none, scriptProblems }).title;
        expect(title).toContain("TangiTweak — 7 issues");
        expect(title).toContain("⚠ s4 has warnings\n⚠ s5 has warnings\n⚠ s6 has warnings");
        expect(title).not.toContain("more");
    });

    it("warns about a paused folder, not an idle watcher or an intentionally disconnected folder", () => {
        const off = { active: false, paused: false, path: "", activity: "idle" as const };
        expect(folderSyncIssue(off)).toBeUndefined();
        expect(folderSyncIssue({ ...off, active: true, path: "Tweaks" })).toBeUndefined();
        expect(folderSyncIssue({ ...off, paused: true, path: "Tweaks" })).toContain('Folder sync paused for "Tweaks"');
    });

    it("adds a dot in the newest waiting toast's color and says where", () => {
        expect(toolbarLook({ ...none, names: ["a", "b"], problems: [undefined, undefined], waiting: ["#111", "#222"] })).toMatchObject({ text: "2•", color: "#222" });
        expect(toolbarLook({ ...none, waiting: ["#111"] })).toEqual({ text: "•", color: "#111", title: "TangiTweak\n\nA toast is waiting in another tab.", warn: false });
    });
});

import { describe, expect, it } from "vitest";
import { contentHash } from "../src/shared/folderSync";
import { createEchoTracker } from "../src/background/folderSync/fsAdapter";
import {
    classifyThreeWay,
    findCaseClash,
    findDataOwner,
    findScriptOwner,
    isIgnoredObserverPath,
    isTweakDataPath,
    planObserverBatch,
} from "../src/background/folderSync/reconcilePlanner";

describe("classifyThreeWay", () => {
    it("reports in-sync when both sides have the same hash", () => {
        expect(classifyThreeWay("h1", "h1", "h0", 10, 20)).toEqual({ kind: "in-sync" });
    });

    it("pulls when only disk diverged from merge base", () => {
        expect(classifyThreeWay("h-disk", "h-base", "h-base", 10, 999)).toEqual({ kind: "pull", conflict: false });
    });

    it("pushes when only storage diverged from merge base", () => {
        expect(classifyThreeWay("h-base", "h-store", "h-base", 999, 10)).toEqual({ kind: "push", conflict: false });
    });

    it("resolves two-sided divergence by newer mtime", () => {
        expect(classifyThreeWay("h-disk", "h-store", "h-base", 200, 100)).toEqual({ kind: "conflict", winner: "file" });
        expect(classifyThreeWay("h-disk", "h-store", "h-base", 100, 200)).toEqual({ kind: "conflict", winner: "script" });
        expect(classifyThreeWay("h-disk", "h-store", null, 100, 100)).toEqual({ kind: "conflict", winner: "script" });
    });
});

describe("FileSystemObserver path & batch planning", () => {
    it("ignores editor swap, VCS, backup, and generated support files", () => {
        expect(isIgnoredObserverPath("foo.ts.crswap")).toBe(true);
        expect(isIgnoredObserverPath(".DS_Store")).toBe(true);
        expect(isIgnoredObserverPath("sub/.DS_Store")).toBe(true);
        expect(isIgnoredObserverPath(".git/index")).toBe(true);
        expect(isIgnoredObserverPath(".tangitweak/types/index.d.ts")).toBe(true);
        expect(isIgnoredObserverPath(".tangitweak-backup/foo.bak")).toBe(true);
        expect(isIgnoredObserverPath("node_modules/x/index.js")).toBe(true);
        expect(isIgnoredObserverPath("tsconfig.json")).toBe(true);
        expect(isIgnoredObserverPath("my-tweak/index.ts")).toBe(false);
        expect(isIgnoredObserverPath("settings.json")).toBe(false);
    });

    it("detects tweak data folder paths at root and nested bundles", () => {
        expect(isTweakDataPath(".tweak/settings.json", ".tweak")).toBe(true);
        expect(isTweakDataPath("jira/.tweak/stores/cache.json", ".tweak")).toBe(true);
        expect(isTweakDataPath("jira/index.ts", ".tweak")).toBe(false);
    });

    it("takes the targeted fast path for known modified files, settings, and data paths", () => {
        const known = new Set(["jira/index.ts", "jira/data.json"]);
        const plan = planObserverBatch(
            [
                { type: "modified", path: "jira/index.ts" },
                { type: "appeared", path: "jira/index.ts" },
                { type: "modified", path: "settings.json" },
                { type: "modified", path: "jira/.tweak/stores/s.json" },
            ],
            { forceFull: false, dataFolder: ".tweak", hasKnown: (p) => known.has(p) }
        );
        expect(plan).toEqual({
            kind: "targeted",
            checkSettings: true,
            modifiedFiles: ["jira/index.ts"],
            dataPaths: ["jira/.tweak/stores/s.json"],
        });
    });

    it("escalates to full-poll on new files, removals, or forceFull", () => {
        const known = new Set(["jira/index.ts"]);
        expect(
            planObserverBatch([{ type: "appeared", path: "jira/new.ts" }], {
                forceFull: false,
                dataFolder: ".tweak",
                hasKnown: (p) => known.has(p),
            })
        ).toEqual({ kind: "full-poll" });
        expect(
            planObserverBatch([{ type: "disappeared", path: "jira/index.ts" }], {
                forceFull: false,
                dataFolder: ".tweak",
                hasKnown: (p) => known.has(p),
            })
        ).toEqual({ kind: "full-poll" });
        expect(
            planObserverBatch([{ type: "modified", path: "jira/index.ts" }], {
                forceFull: true,
                dataFolder: ".tweak",
                hasKnown: (p) => known.has(p),
            })
        ).toEqual({ kind: "full-poll" });
    });
});

describe("createEchoTracker", () => {
    it("detects stale echoes within window and expires old entries", () => {
        const tracker = createEchoTracker(1000);
        tracker.note("a.ts", "v1", 100);
        tracker.note("a.ts", "v2", 200);
        expect(tracker.isStaleEcho("a.ts", contentHash("v1"), 500)).toBe(true);
        expect(tracker.isStaleEcho("a.ts", contentHash("v2"), 500)).toBe(true);
        expect(tracker.isStaleEcho("a.ts", contentHash("v3"), 500)).toBe(false);
        expect(tracker.isStaleEcho("a.ts", contentHash("v1"), 1500)).toBe(false);
        tracker.clear();
        expect(tracker.isStaleEcho("a.ts", contentHash("v2"), 500)).toBe(false);
    });
});

describe("ownership and case-clash helpers", () => {
    const scripts = [
        { id: "s1", meta: { name: "Alpha" } },
        { id: "s2", meta: { name: "Beta" } },
    ];

    it("resolves script owner by recorded ownership first, then canonical name", () => {
        const owned = new Map([["s2", { file: "Alpha.ts", hash: "h" }]]);
        expect(findScriptOwner("Alpha.ts", scripts, owned)?.id).toBe("s2");
        expect(findScriptOwner("Beta.ts", scripts, new Map())?.id).toBe("s2");
    });

    it("detects case-insensitive clashes excluding the script itself", () => {
        expect(findCaseClash("alpha.ts", scripts)?.id).toBe("s1");
        expect(findCaseClash("alpha.ts", scripts, "s1")).toBeUndefined();
    });

    it("resolves data owner by recorded ownership first, then case-insensitive path", () => {
        const files = [
            { id: "d1", path: "Bundle/Data.json" },
            { id: "d2", path: "Bundle/Other.json" },
        ];
        const ownedData = new Map([["d2", { file: "Bundle/Data.json", hash: "h" }]]);
        expect(findDataOwner("Bundle/Data.json", files, ownedData)?.id).toBe("d2");
        expect(findDataOwner("bundle/data.json", files, new Map())?.id).toBe("d1");
    });
});

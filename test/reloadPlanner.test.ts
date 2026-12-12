import { describe, it, expect } from "vitest";
import { computeReloadSignatures, planReloadDiff } from "../src/background/engine/reloadPlanner";
import type { Script } from "../src/background/engine/scriptStore";
import type { UserScriptsStatus } from "../src/shared/userScriptsStatus";

const US_READY: UserScriptsStatus = "ok";

function makeScript(id: string, name: string, routes: any[], extra: Partial<Script["meta"]> = {}): Script {
    return {
        id,
        enabled: true,
        code: "",
        error: null,
        createdAt: 0,
        updatedAt: 0,
        meta: {
            name,
            match: [],
            active: true,
            routes,
            ...extra,
        },
    };
}

describe("reloadPlanner", () => {
    it("the onSite registrations' signature names their units by key, not by code (held between builds, it was ~18 MB)", () => {
        const code = "x".repeat(100_000);
        const sigOf = (keys: string[], units = [code]) =>
            computeReloadSignatures({ scripts: [], graphSigs: new Map(), isoScripts: [], site: [{ id: "s1", units, keys, routes: [] }], usStatus: US_READY, debuggerOverlays: false, textTypes: [] });
        const a = sigOf(["s1\0k1"]);
        expect(a.userScriptsSig.length).toBeLessThan(200);
        expect(planReloadDiff(a, sigOf(["s1\0k1"], [code + " "])).userScriptsChanged).toBe(false);
        expect(planReloadDiff(a, sigOf(["s1\0k2"])).userScriptsChanged).toBe(true);
    });

    it("skips page-facing broadcast when only callback code of a page-strategy net script changes", () => {
        const netScript = makeScript("net", "Net", [{ kind: "onRequest", url: "https://api.example.com/*", strategy: "page" }]);
        const docScript = makeScript("doc", "Doc", [{ kind: "onDocument", url: "https://jira.example.com/*", world: "main" }]);

        const sig1 = computeReloadSignatures({
            scripts: [netScript, docScript],
            graphSigs: new Map([["net", "v1"], ["doc", "d1"]]),
            isoScripts: [],
            site: null,
            usStatus: US_READY,
            debuggerOverlays: false,
            textTypes: [],
        });
        // Edit callback body of `net` (graphSig changes), routes unchanged
        const sig2 = computeReloadSignatures({
            scripts: [netScript, docScript],
            graphSigs: new Map([["net", "v2"], ["doc", "d1"]]),
            isoScripts: [],
            site: null,
            usStatus: US_READY,
            debuggerOverlays: false,
            textTypes: [],
        });

        const diff = planReloadDiff(sig1, sig2);
        expect(diff.pageFacingChanged).toBe(false);
        expect(diff.broadcastAll).toBe(false);
        expect(diff.affectedPatterns).toEqual([]);
    });

    it("scopes reload strictly to affected URL patterns when a site-specific script changes", () => {
        const netScript = makeScript("net", "Net", [{ kind: "onRequest", url: "https://*/*", strategy: "page" }]);
        const jiraScript = makeScript("jira", "Jira", [{ kind: "onOverlay", url: "https://jira.example.com/*" }]);

        const base = computeReloadSignatures({
            scripts: [netScript, jiraScript],
            graphSigs: new Map([["net", "n1"], ["jira", "j1"]]),
            isoScripts: [],
            site: null,
            usStatus: US_READY,
            debuggerOverlays: false,
            textTypes: [],
        });
        const afterEdit = computeReloadSignatures({
            scripts: [netScript, jiraScript],
            graphSigs: new Map([["net", "n1"], ["jira", "j2"]]),
            isoScripts: [],
            site: null,
            usStatus: US_READY,
            debuggerOverlays: false,
            textTypes: [],
        });

        const diff = planReloadDiff(base, afterEdit);
        expect(diff.pageFacingChanged).toBe(true);
        expect(diff.broadcastAll).toBe(false);
        expect(diff.allFrames).toBe(false); // onOverlay is topOnly
        expect(diff.affectedPatterns).toEqual(["https://jira.example.com/*"]);
    });

    it("does not broadcast globally when an unrelated script is added above a broad page-net script", () => {
        const netScript = makeScript("net", "Net", [{ kind: "onRequest", url: "https://*/*", strategy: "page" }]);
        const newDoc = makeScript("new-doc", "NewDoc", [{ kind: "onOverlay", url: "https://app.example.com/*" }]);

        const before = computeReloadSignatures({
            scripts: [netScript],
            graphSigs: new Map([["net", "n1"]]),
            isoScripts: [],
            site: null,
            usStatus: US_READY,
            debuggerOverlays: false,
            textTypes: [],
        });
        const after = computeReloadSignatures({
            scripts: [newDoc, netScript],
            graphSigs: new Map([["new-doc", "x1"], ["net", "n1"]]),
            isoScripts: [],
            site: null,
            usStatus: US_READY,
            debuggerOverlays: false,
            textTypes: [],
        });

        const diff = planReloadDiff(before, after);
        expect(diff.pageFacingChanged).toBe(true);
        expect(diff.broadcastAll).toBe(false);
        expect(diff.affectedPatterns).toEqual(["https://app.example.com/*"]);
    });

    it("broadcasts globally when page-strategy net route metadata changes or a toast pane script changes", () => {
        const netV1 = makeScript("net", "Net", [{ kind: "onRequest", url: "https://a.example.com/*", strategy: "page" }]);
        const netV2 = makeScript("net", "Net", [{ kind: "onRequest", url: "https://b.example.com/*", strategy: "page" }]);
        const s1 = computeReloadSignatures({
            scripts: [netV1],
            graphSigs: new Map([["net", "n1"]]),
            isoScripts: [],
            site: null,
            usStatus: US_READY,
            debuggerOverlays: false,
            textTypes: [],
        });
        const s2 = computeReloadSignatures({
            scripts: [netV2],
            graphSigs: new Map([["net", "n1"]]),
            isoScripts: [],
            site: null,
            usStatus: US_READY,
            debuggerOverlays: false,
            textTypes: [],
        });
        expect(planReloadDiff(s1, s2).broadcastAll).toBe(true);

        const paneScript = makeScript("p", "Pane", [], { toast: { panes: ["card"] } });
        const p1 = computeReloadSignatures({
            scripts: [paneScript],
            graphSigs: new Map([["p", "v1"]]),
            isoScripts: [],
            site: null,
            usStatus: US_READY,
            debuggerOverlays: false,
            textTypes: [],
        });
        const p2 = computeReloadSignatures({
            scripts: [paneScript],
            graphSigs: new Map([["p", "v2"]]),
            isoScripts: [],
            site: null,
            usStatus: US_READY,
            debuggerOverlays: false,
            textTypes: [],
        });
        expect(planReloadDiff(p1, p2).broadcastAll).toBe(true);
    });
});

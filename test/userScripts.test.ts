import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { syncUserScripts, runSiteUnits, runIsoScriptsInTab, userScriptsStatus, onUserScriptsStatus, resetUserScripts, ISO_WORLD_CSP } from "../src/background/userScripts";
import { debuggerFriendly, debuggerPanesProblem, userScriptsProblem, USER_SCRIPTS_PROBLEM } from "../src/shared/userScriptsStatus";
import type { RouteMeta } from "../src/shared/route";

const route = (url: string, index = 0): RouteMeta => ({ kind: "onDocument", api: "onPage", index, url: [url], world: "isolated" }) as any;

/** a mocked chrome.userScripts (Chrome 133+ with per-script worlds unless `perWorld: false`) */
function mockChrome(o: { granted?: boolean; off?: "throw" | "reject" | "missing"; perWorld?: boolean } = {}) {
    const registered = new Map<string, any>();
    const worlds: any[] = [];
    const calls: string[] = [];
    const us: any = {
        getScripts: vi.fn(async () => {
            if (o.off === "reject") throw new Error("user scripts are disabled");
            return [...registered.values()].map((r) => structuredClone(r));
        }),
        register: vi.fn(async (list: any[]) => {
            calls.push(`register ${list.map((r) => r.id).join()}`);
            for (const r of list) registered.set(r.id, r);
        }),
        update: vi.fn(async (list: any[]) => {
            calls.push(`update ${list.map((r) => r.id).join()}`);
            for (const r of list) registered.set(r.id, r);
        }),
        unregister: vi.fn(async ({ ids }: { ids: string[] }) => {
            calls.push(`unregister ${ids.join()}`);
            for (const id of ids) registered.delete(id);
        }),
        configureWorld: vi.fn(async (w: any) => void worlds.push(w)),
        resetWorldConfiguration: vi.fn(async (id: string) => void calls.push(`reset ${id}`)),
    };
    if (o.perWorld !== false) us.getWorldConfigurations = vi.fn(async () => worlds);
    else delete us.resetWorldConfiguration;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => ({ ok: url === "chrome-extension://ext/isolated.js", status: 200, text: async () => "/*isolated runtime*/" })));
    const chromeMock: any = { runtime: { id: "ext", getURL: (p: string) => `chrome-extension://ext/${p}` }, permissions: { contains: vi.fn(async () => o.granted !== false) } };
    if (o.off === "throw")
        Object.defineProperty(chromeMock, "userScripts", {
            get() {
                throw new Error("The 'userScripts' API is only available for users in developer mode.");
            },
        });
    else if (o.off !== "missing") chromeMock.userScripts = us;
    vi.stubGlobal("chrome", chromeMock);
    return { us, registered, worlds, calls, chrome: chromeMock };
}

describe("chrome.userScripts (MV3 isolated onPage)", () => {
    beforeEach(() => {
        resetUserScripts();
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("without the optional permission: no-permission, nothing registered", async () => {
        const m = mockChrome({ granted: false });
        expect(await userScriptsStatus(true)).toBe("no-permission");
        await syncUserScripts([{ id: "s1", routes: [route("https://a.example/*")] }]);
        expect(m.us.register).not.toHaveBeenCalled();
        expect(m.us.configureWorld).not.toHaveBeenCalled();
    });

    it("granted but not allowed (the API throws, is missing, or refuses): off", async () => {
        mockChrome({ off: "throw" });
        expect(await userScriptsStatus(true)).toBe("off");
        mockChrome({ off: "missing" });
        expect(await userScriptsStatus(true)).toBe("off");
        const m = mockChrome({ off: "reject" });
        expect(await userScriptsStatus(true)).toBe("off");
        await syncUserScripts([{ id: "s1", routes: [route("https://a.example/*")] }]);
        expect(m.us.register).not.toHaveBeenCalled();
    });

    it("registers one USER_SCRIPT per script, in its own world with messaging and an eval CSP", async () => {
        const m = mockChrome();
        expect(await userScriptsStatus(true)).toBe("ok");
        await syncUserScripts([
            { id: "s1", routes: [route("https://a.example/*")] },
            { id: "s2", routes: [route("https://b.example/*")] },
        ]);
        expect(m.worlds).toEqual([
            { worldId: "s1", csp: ISO_WORLD_CSP, messaging: true },
            { worldId: "s2", csp: ISO_WORLD_CSP, messaging: true },
        ]);
        const r = m.registered.get("tt-iso-s1");
        expect(r).toMatchObject({ matches: ["<all_urls>"], allFrames: true, runAt: "document_start", world: "USER_SCRIPT", worldId: "s1" });
        // the prelude names the script and its routes; the code itself is fetched over L6
        expect(r.js[0].code).toContain('"s":"s1"');
        expect(r.js[0].code).toContain("https://a.example/*");
        // the runtime inlined: Chrome injects a file only once per document, whatever registrations name it
        expect(r.js).toHaveLength(1);
        expect(r.js[0].code.endsWith("\n/*isolated runtime*/")).toBe(true);
        expect(m.registered.get("tt-iso-s2").js[0].code).toContain("/*isolated runtime*/");
        expect([...m.registered.keys()]).toEqual(["tt-iso-s1", "tt-iso-s2"]);
    });

    it("before Chrome 133 (no per-script worlds): the default world is configured once, no worldId", async () => {
        const m = mockChrome({ perWorld: false });
        await syncUserScripts([
            { id: "s1", routes: [route("https://a.example/*")] },
            { id: "s2", routes: [route("https://b.example/*")] },
        ]);
        expect(m.worlds).toEqual([{ csp: ISO_WORLD_CSP, messaging: true }]);
        expect(m.registered.get("tt-iso-s1").worldId).toBeUndefined();
    });

    it("re-syncing on save: unchanged registrations stay, changed routes update, removed scripts go (and their worlds reset)", async () => {
        const m = mockChrome();
        await syncUserScripts([
            { id: "s1", routes: [route("https://a.example/*")] },
            { id: "s2", routes: [route("https://b.example/*")] },
        ]);
        m.calls.length = 0;
        // same scripts: nothing to (re)register — the code reaches open pages as iso.update
        await syncUserScripts([
            { id: "s1", routes: [route("https://a.example/*")] },
            { id: "s2", routes: [route("https://b.example/*")] },
        ]);
        expect(m.calls).toEqual([]);
        await syncUserScripts([{ id: "s1", routes: [route("https://c.example/*")] }, { id: "s3", routes: [route("https://d.example/*")] }]);
        expect(m.calls).toEqual(["unregister tt-iso-s2", "reset s2", "update tt-iso-s1", "register tt-iso-s3"]);
        expect(m.registered.get("tt-iso-s1").js[0].code).toContain("https://c.example/*");
        // other extensions' ids (or a user's) are never touched
        m.registered.set("other", { id: "other", js: [] });
        await syncUserScripts([]);
        expect([...m.registered.keys()]).toEqual(["other"]);
    });

    it("a status change (the user allowed user scripts) notifies listeners; sync without arguments retries the last list", async () => {
        const m = mockChrome({ granted: false });
        const seen: string[] = [];
        onUserScriptsStatus((s) => seen.push(s));
        await syncUserScripts([{ id: "s1", routes: [route("https://a.example/*")] }]);
        expect(m.registered.size).toBe(0);
        m.chrome.permissions.contains = vi.fn(async () => true);
        expect(await userScriptsStatus(true)).toBe("ok");
        expect(seen).toEqual(["ok"]);
        await syncUserScripts();
        expect([...m.registered.keys()]).toEqual(["tt-iso-s1"]);
    });

    it("onSite: one MAIN-world registration per script; a save updates it and runs nothing in open tabs", async () => {
        const m = mockChrome();
        m.us.execute = vi.fn(async () => []);
        await syncUserScripts([], [{ id: "s1", units: ["u1", "lib"] }]);
        const reg = m.registered.get("tt-main-s1");
        expect(reg).toMatchObject({ matches: ["*://*/*"], allFrames: true, runAt: "document_start", world: "MAIN", js: [{ code: "u1" }, { code: "lib" }] });
        await syncUserScripts([], [{ id: "s1", units: ["u2", "lib"] }, { id: "s2", units: ["v1"] }]);
        expect(m.calls).toEqual(["register tt-main-s1", "update tt-main-s1", "register tt-main-s2"]);
        // unchanged: nothing re-registered; undefined keeps the onSite list
        await syncUserScripts([{ id: "s1", routes: [route("https://a.example/*")] }]);
        expect(m.registered.has("tt-main-s1") && m.registered.has("tt-main-s2")).toBe(true);
        await syncUserScripts([], [{ id: "s2", units: ["v1"] }]);
        expect(m.registered.has("tt-main-s1")).toBe(false);
        // open pages ask for what they lack (runSiteUnits): a tab that can't run code now holds up no sync
        expect(m.us.execute).not.toHaveBeenCalled();
    });

    it("onSite: the units a page's hook asked for run in that document only", async () => {
        const m = mockChrome();
        m.us.execute = vi.fn(async () => []);
        await runSiteUnits({ tabId: 7, frameId: 3, documentId: "DOC" }, ["u1", "lib"]);
        await runSiteUnits({ tabId: 7, frameId: 3 }, ["u1"]);
        await runSiteUnits({ tabId: 7, frameId: 3, documentId: "DOC" }, []);
        expect(m.us.execute.mock.calls.map(([a]: any) => a)).toEqual([
            { target: { tabId: 7, documentIds: ["DOC"] }, world: "MAIN", injectImmediately: true, js: [{ code: "u1" }, { code: "lib" }] },
            { target: { tabId: 7, frameIds: [3] }, world: "MAIN", injectImmediately: true, js: [{ code: "u1" }] },
        ]);
        // a document that's gone: the caller hears of it
        m.us.execute = vi.fn(async () => Promise.reject(new Error("No document with id DOC")));
        await expect(runSiteUnits({ tabId: 7, frameId: 3, documentId: "DOC" }, ["u1"])).rejects.toThrow("No document");
        // before Chrome 135 (no `execute`): nothing to run, the page needs a reload
        delete m.us.execute;
        await expect(runSiteUnits({ tabId: 7, frameId: 3 }, ["u1"])).resolves.toBeUndefined();
    });

    it("onSite: the hook asking again doesn't run the same code twice in a document whose run is still under way", async () => {
        const m = mockChrome();
        const done: (() => void)[] = [];
        m.us.execute = vi.fn(() => new Promise<any[]>((r) => done.push(() => r([]))));
        const doc = { tabId: 7, frameId: 0, documentId: "DOC" };
        const first = runSiteUnits(doc, ["u1"]);
        await runSiteUnits(doc, ["u1"]);
        expect(m.us.execute).toHaveBeenCalledTimes(1);
        // other code, another document: their own runs
        const other = [runSiteUnits(doc, ["u2"]), runSiteUnits({ ...doc, documentId: "DOC2" }, ["u1"])];
        expect(m.us.execute).toHaveBeenCalledTimes(3);
        done.forEach((d) => d());
        await Promise.all([first, ...other]);
        // a run that failed is over too: the next ask runs it again
        m.us.execute = vi.fn(async () => Promise.reject(new Error("dropped")));
        await expect(runSiteUnits(doc, ["u1"])).rejects.toThrow("dropped");
        m.us.execute = vi.fn(async () => []);
        await runSiteUnits(doc, ["u1"]);
        expect(m.us.execute).toHaveBeenCalledTimes(1);
    });

    it("registrations under an older version's ids are removed", async () => {
        const m = mockChrome();
        m.registered.set("wt-iso-s1", { id: "wt-iso-s1" });
        m.registered.set("wt-main-s1", { id: "wt-main-s1" });
        await syncUserScripts([{ id: "s1", routes: [route("https://a.example/*")] }], []);
        expect([...m.registered.keys()]).toEqual(["tt-iso-s1"]);
    });

    it("runIsoScriptsInTab injects registered isolated runtimes into an already-open tab and tolerates per-script errors", async () => {
        const m = mockChrome();
        m.us.execute = vi
            .fn()
            .mockRejectedValueOnce(new Error("frame closed"))
            .mockResolvedValue([]);
        await syncUserScripts([
            { id: "s1", routes: [route("https://a.example/*")] },
            { id: "s2", routes: [route("https://b.example/*")] },
        ]);
        await runIsoScriptsInTab(42);
        expect(m.us.execute).toHaveBeenCalledTimes(2);
        expect(m.us.execute.mock.calls.map(([a]: any) => ({ target: a.target, world: a.world, worldId: a.worldId, injectImmediately: a.injectImmediately }))).toEqual([
            { target: { tabId: 42, allFrames: true }, world: "USER_SCRIPT", worldId: "s1", injectImmediately: true },
            { target: { tabId: 42, allFrames: true }, world: "USER_SCRIPT", worldId: "s2", injectImmediately: true },
        ]);
        expect(m.us.execute.mock.calls[1][0].js[0].code).toContain('"s":"s2"');
        expect(m.us.execute.mock.calls[1][0].js[0].code.endsWith("\n/*isolated runtime*/")).toBe(true);

        // pre-Chrome 133 (shared USER_SCRIPT world, no worldId) and missing execute (no-op)
        resetUserScripts();
        const old = mockChrome({ perWorld: false });
        old.us.execute = vi.fn(async () => []);
        await syncUserScripts([{ id: "s1", routes: [route("https://a.example/*")] }]);
        await runIsoScriptsInTab(7);
        expect(old.us.execute.mock.calls[0][0].worldId).toBeUndefined();
        delete old.us.execute;
        await expect(runIsoScriptsInTab(7)).resolves.toBeUndefined();
    });

    it("the Problems text says how to turn them on", () => {
        const p = userScriptsProblem("onPage #1", "no-permission", "abc");
        expect(p).toContain(USER_SCRIPTS_PROBLEM);
        expect(p).toContain("chrome://extensions/?id=abc");
        expect(p).toMatch(/Editor's banner/);
        expect(userScriptsProblem("onPage #1", "off", "abc")).not.toMatch(/banner/);
    });
});

describe("the Debugger-friendly overlays setting", () => {
    it("moves overlays while user scripts run and panes only when the browser can also run code on demand", () => {
        expect(debuggerFriendly(false, "ok", true)).toEqual({ overlays: false, panes: false });
        expect(debuggerFriendly(true, "ok", true)).toEqual({ overlays: true, panes: true });
        expect(debuggerFriendly(true, "ok", false)).toEqual({ overlays: true, panes: false });
        expect(debuggerFriendly(true, "off", true)).toEqual({ overlays: false, panes: false });
        expect(debuggerFriendly(true, "no-permission", true)).toEqual({ overlays: false, panes: false });
    });

    it("says why panes stay in their iframe, as a warning (not the user-scripts error)", () => {
        expect(debuggerPanesProblem("ok", "x")).toMatch(/Chrome 135/);
        expect(debuggerPanesProblem("off", "x")).toMatch(/Allow User Scripts/);
        expect(debuggerPanesProblem("off", "x")).not.toContain(USER_SCRIPTS_PROBLEM);
    });
});

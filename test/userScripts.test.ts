import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { busyNow } from "../src/background/engine/busy";
import { syncUserScripts, runSiteUnits, runIsoScriptsInTab, startIsoInFrame, userScriptsStatus, onUserScriptsStatus, resetUserScripts, ISO_WORLD_CSP } from "../src/background/userScripts";
import { debuggerFriendly, debuggerPanesProblem, userScriptsProblem, USER_SCRIPTS_PROBLEM } from "../src/shared/userScriptsStatus";
import type { RouteMeta } from "../src/shared/route";

const route = (url: string, index = 0): RouteMeta => ({ kind: "onDocument", api: "onPage", index, url: [url], world: "isolated" }) as any;
const siteRoute = (url: string): RouteMeta => ({ kind: "onDocument", api: "onSite", index: 0, url: [url] }) as any;
const anyHost = [siteRoute("https://*/*")];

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
        resetUserScripts();
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it("names the step a stuck sync waits on, and the syncs queued behind it (diagnostics)", async () => {
        const m = mockChrome();
        let release!: () => void;
        m.us.register.mockImplementationOnce(() => new Promise<void>((r) => (release = r)));
        const first = syncUserScripts([{ id: "s1", routes: [route("https://a.example/*")] }]);
        await vi.waitFor(() => expect(m.us.register).toHaveBeenCalled());
        const second = syncUserScripts([]);
        expect(busyNow().map((b) => b.label)).toEqual(["userScripts:sync (register)", "userScripts:sync (queued)"]);
        release();
        await Promise.all([first, second]);
        expect(busyNow()).toEqual([]);
    });

    it("toggles made while a sync runs wait as one sync of the latest scripts, not one each", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        const m = mockChrome();
        let release!: () => void;
        m.us.register.mockImplementationOnce(() => new Promise<void>((r) => (release = r)));
        const s1 = [{ id: "s1", routes: [route("https://a.example/*")] }];
        const first = syncUserScripts(s1);
        await vi.waitFor(() => expect(m.us.register).toHaveBeenCalled());
        // off, on, off while Chrome is still registering (seconds when it's busy)
        const later = [syncUserScripts([]), syncUserScripts(s1), syncUserScripts([])];
        expect(busyNow().map((b) => b.label)).toEqual(["userScripts:sync (register)", "userScripts:sync (queued)"]);
        m.calls.length = 0;
        release();
        await Promise.all([first, ...later]);
        expect(m.calls).toEqual([]);
        await vi.advanceTimersByTimeAsync(60_000);
        await vi.waitFor(() => expect(m.calls).toEqual(["unregister tt-iso-s1", "reset s1"]));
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

    it("registers one USER_SCRIPT per script, in its own world with messaging and an eval CSP; so is the default world, where Chrome runs the scripts past 10 worlds in a page", async () => {
        const m = mockChrome();
        expect(await userScriptsStatus(true)).toBe("ok");
        await syncUserScripts([
            { id: "s1", routes: [route("https://a.example/*")] },
            { id: "s2", routes: [route("https://b.example/*")] },
        ]);
        expect(m.worlds).toEqual([
            { csp: ISO_WORLD_CSP, messaging: true },
            { worldId: "s1", csp: ISO_WORLD_CSP, messaging: true },
            { worldId: "s2", csp: ISO_WORLD_CSP, messaging: true },
        ]);
        const r = m.registered.get("tt-iso-s1");
        expect(r).toMatchObject({ matches: ["*://a.example/*"], allFrames: false, runAt: "document_start", world: "USER_SCRIPT", worldId: "s1" });
        // the prelude names the script and its routes; the code itself is fetched over L6
        expect(r.js[0].code).toContain('"s":"s1"');
        expect(r.js[0].code).toContain("https://a.example/*");
        // the runtime inlined: Chrome injects a file only once per document, whatever registrations name it; then the code's hash
        expect(r.js).toHaveLength(2);
        expect(r.js[1].code).toMatch(/^\/\/ tt-sig:/);
        expect(r.js[0].code.endsWith("\n/*isolated runtime*/")).toBe(true);
        expect(m.registered.get("tt-iso-s2").js[0].code).toContain("/*isolated runtime*/");
        expect([...m.registered.keys()]).toEqual(["tt-iso-s1", "tt-iso-s2"]);
    });

    it("a script's code goes into iframes only when one of its handlers says frames: \"all\" (registered, and into open tabs)", async () => {
        const m = mockChrome();
        m.us.execute = vi.fn(async () => []);
        const all = (url: string, index = 0): RouteMeta => ({ ...route(url, index), frames: "all" }) as any;
        await syncUserScripts(
            [
                { id: "s1", routes: [route("https://a.example/*")] },
                { id: "s2", routes: [route("https://a.example/*"), all("https://a.example/*", 1)] },
            ],
            [{ id: "s3", units: ["u"], routes: anyHost }]
        );
        expect(m.registered.get("tt-iso-s1").allFrames).toBe(false);
        expect(m.registered.get("tt-iso-s2").allFrames).toBe(true);
        expect(m.registered.get("tt-main-s3").allFrames).toBe(false);
        await runIsoScriptsInTab(9);
        expect(m.us.execute.mock.calls.map(([a]: any) => a.target)).toEqual([{ tabId: 9, frameIds: [0] }, { tabId: 9, allFrames: true }]);
        // frames: "all" added later re-registers (Chrome keeps allFrames apart from the code)
        m.calls.length = 0;
        await syncUserScripts([{ id: "s1", routes: [route("https://a.example/*")] }, { id: "s2", routes: [route("https://a.example/*"), all("https://a.example/*", 1)] }], [{ id: "s3", units: ["u"], routes: [{ ...anyHost[0], frames: "all" } as any] }]);
        expect(m.calls).toEqual(["update tt-main-s3"]);
        expect(m.registered.get("tt-main-s3").allFrames).toBe(true);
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

    it("re-syncing on save: unchanged registrations stay, changed routes update, removed scripts go a minute later (and their worlds reset)", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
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
        expect(m.calls).toEqual(["update tt-iso-s1", "register tt-iso-s3"]);
        await vi.advanceTimersByTimeAsync(60_000);
        await vi.waitFor(() => expect(m.calls).toEqual(["update tt-iso-s1", "register tt-iso-s3", "unregister tt-iso-s2", "reset s2"]));
        expect(m.registered.get("tt-iso-s1").js[0].code).toContain("https://c.example/*");
        // other extensions' ids (or a user's) are never touched: a restarted worker reads Chrome's list
        m.registered.set("other", { id: "other", js: [] });
        resetUserScripts();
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
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        const m = mockChrome();
        m.us.execute = vi.fn(async () => []);
        await syncUserScripts([], [{ id: "s1", units: ["u1", "lib"], routes: anyHost }]);
        const reg = m.registered.get("tt-main-s1");
        expect(reg).toMatchObject({ matches: ["*://*/*"], allFrames: false, runAt: "document_start", world: "MAIN", js: [{ code: "u1" }, { code: "lib" }, { code: expect.stringMatching(/^\/\/ tt-sig:/) }] });
        await syncUserScripts([], [{ id: "s1", units: ["u2", "lib"], routes: anyHost }, { id: "s2", units: ["v1"], routes: anyHost }]);
        expect(m.calls).toEqual(["register tt-main-s1", "update tt-main-s1", "register tt-main-s2"]);
        // unchanged: nothing re-registered; undefined keeps the onSite list
        await syncUserScripts([{ id: "s1", routes: [route("https://a.example/*")] }]);
        expect(m.registered.has("tt-main-s1") && m.registered.has("tt-main-s2")).toBe(true);
        await syncUserScripts([], [{ id: "s2", units: ["v1"], routes: anyHost }]);
        await vi.advanceTimersByTimeAsync(60_000);
        await vi.waitFor(() => expect(m.registered.has("tt-main-s1")).toBe(false));
        // open pages ask for what they lack (runSiteUnits): a tab that can't run code now holds up no sync
        expect(m.us.execute).not.toHaveBeenCalled();
    });

    it("registrations compare by their units' keys, also when read back from Chrome after a restart, not by hashing their code", async () => {
        const m = mockChrome();
        const iso = [{ id: "s1", routes: [route("https://a.example/*")] }];
        const site = (code: string, key: string) => [{ id: "s1", units: [code], keys: [key], routes: anyHost }];
        await syncUserScripts(iso, site("u1", "k1"));
        m.calls.length = 0;
        // same keys: nothing to do, in this worker and in a restarted one (reading Chrome's list)
        await syncUserScripts(iso, site("u1 (same key)", "k1"));
        resetUserScripts();
        await syncUserScripts(iso, site("u1", "k1"));
        expect(m.calls).toEqual([]);
        await syncUserScripts(iso, site("u2", "k2"));
        expect(m.calls).toEqual(["update tt-main-s1"]);
        // one registered by an older version (no signature entry) is updated once
        m.registered.get("tt-main-s1").js.pop();
        resetUserScripts();
        m.calls.length = 0;
        await syncUserScripts(iso, site("u2", "k2"));
        await syncUserScripts(iso, site("u2", "k2"));
        expect(m.calls).toEqual(["update tt-main-s1"]);
    });

    it("isolated and onSite registrations change in one Chrome call per kind (each call re-sends every registered script to every renderer)", async () => {
        const m = mockChrome();
        m.registered.set("wt-main-old", { id: "wt-main-old" });
        await syncUserScripts([{ id: "s1", routes: [route("https://a.example/*")] }], [{ id: "s1", units: ["u1"], routes: anyHost }]);
        expect(m.calls).toEqual(["unregister wt-main-old", "register tt-iso-s1,tt-main-s1"]);
        m.calls.length = 0;
        await syncUserScripts(
            [{ id: "s1", routes: [route("https://b.example/*")] }, { id: "s2", routes: [route("https://a.example/*")] }],
            [{ id: "s1", units: ["u2"], routes: anyHost }, { id: "s2", units: ["v1"], routes: anyHost }]
        );
        expect(m.calls).toEqual(["update tt-iso-s1,tt-main-s1", "register tt-iso-s2,tt-main-s2"]);
        m.calls.length = 0;
        resetUserScripts(); // a restarted worker: removals go at once
        await syncUserScripts([], []);
        expect(m.calls).toEqual(["unregister tt-iso-s1,tt-main-s1,tt-iso-s2,tt-main-s2", "reset s1", "reset s2"]);
    });

    it("a switched-off script stays registered (its code inert) until a minute passes without a switch-off: switching it back on meanwhile asks Chrome for nothing", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        const m = mockChrome();
        const iso = [{ id: "s1", routes: [route("https://a.example/*")] }];
        const site = (u: string) => [{ id: "s1", units: [u], routes: anyHost }];
        await syncUserScripts(iso, site("u1"));
        m.calls.length = 0;
        m.us.configureWorld.mockClear();
        // off, and on again 30 s later
        await syncUserScripts([], []);
        await vi.advanceTimersByTimeAsync(30_000);
        await syncUserScripts(iso, site("u1"));
        expect(m.calls).toEqual([]);
        expect(m.us.configureWorld).not.toHaveBeenCalled();
        // each switch-off starts the minute over, then all go in one call: isolated off, onSite off 30 s later
        await syncUserScripts([], site("u1"));
        await vi.advanceTimersByTimeAsync(30_000);
        await syncUserScripts([], []);
        await vi.advanceTimersByTimeAsync(59_000);
        expect(m.calls).toEqual([]);
        await vi.advanceTimersByTimeAsync(1_000);
        await vi.waitFor(() => expect(m.calls).toEqual(["unregister tt-main-s1,tt-iso-s1", "reset s1"]));
        // back on with changed code while idle: updated in place, never registered twice
        m.calls.length = 0;
        await syncUserScripts([], site("u1"));
        await syncUserScripts([], []);
        await syncUserScripts([], site("u2"));
        expect(m.calls).toEqual(["register tt-main-s1", "update tt-main-s1"]);
    });

    it("registrations inject only on their routes' hosts (any-host routes: every page); an older version's every-page registration is narrowed once", async () => {
        const m = mockChrome();
        const iso = [
            { id: "s1", routes: [route("https://{:region.}?cloud.a.example/*"), route("https://b.example:8080/x", 1)] },
            { id: "s2", routes: [route("https://*/*")] },
        ];
        const site = [{ id: "s3", units: ["u"], routes: [siteRoute("https://c.example/*")] }];
        await syncUserScripts(iso, site);
        expect(m.registered.get("tt-iso-s1").matches).toEqual(["*://*.a.example/*", "*://b.example/*"]);
        expect(m.registered.get("tt-iso-s2").matches).toEqual(["<all_urls>"]);
        expect(m.registered.get("tt-main-s3").matches).toEqual(["*://c.example/*"]);
        // what an older version registered: the same code on every page
        m.registered.get("tt-iso-s1").matches = ["<all_urls>"];
        m.registered.get("tt-main-s3").matches = ["*://*/*"];
        resetUserScripts(); // a restarted worker reads Chrome's list
        m.calls.length = 0;
        await syncUserScripts(iso, site);
        expect(m.calls).toEqual(["update tt-iso-s1,tt-main-s3"]);
        expect(m.registered.get("tt-iso-s1").matches).toEqual(["*://*.a.example/*", "*://b.example/*"]);
        // Chrome keeps matches in a sorted set: listed in another order, the registration still counts as current
        m.registered.get("tt-iso-s1").matches.reverse();
        resetUserScripts();
        m.calls.length = 0;
        await syncUserScripts(iso, site);
        expect(m.calls).toEqual([]);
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
            { target: { tabId: 42, frameIds: [0] }, world: "USER_SCRIPT", worldId: "s1", injectImmediately: true },
            { target: { tabId: 42, frameIds: [0] }, world: "USER_SCRIPT", worldId: "s2", injectImmediately: true },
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

    it("startIsoInFrame starts one script in one document and reports when the browser can't", async () => {
        const m = mockChrome();
        m.us.execute = vi.fn(async () => []);
        await syncUserScripts([
            { id: "s1", routes: [route("https://a.example/*")] },
            { id: "s2", routes: [route("https://a.example/*")] },
        ]);
        const target = { tabId: 4, documentIds: ["doc-1"] };
        await expect(startIsoInFrame("s2", target)).resolves.toBe(true);
        expect(m.us.execute).toHaveBeenCalledTimes(1);
        expect(m.us.execute.mock.calls[0][0]).toMatchObject({ target, world: "USER_SCRIPT", worldId: "s2", injectImmediately: true });
        expect(m.us.execute.mock.calls[0][0].js[0].code).toContain('"s":"s2"');
        expect(m.us.execute.mock.calls[0][0].js[0].code).not.toContain('"s":"s1"');

        // turned off again meanwhile: nothing to start, nothing to reload
        await expect(startIsoInFrame("gone", target)).resolves.toBe(true);
        expect(m.us.execute).toHaveBeenCalledTimes(1);

        // no userScripts.execute (before Chrome 135): the tab must reload
        delete m.us.execute;
        await expect(startIsoInFrame("s1", target)).resolves.toBe(false);
    });

    it("userScriptsStatus probes with an id filter instead of fetching all registered scripts", async () => {
        const m = mockChrome();
        expect(await userScriptsStatus(true)).toBe("ok");
        expect(m.us.getScripts).toHaveBeenCalledWith({ ids: ["__tt_probe__"] });
    });

    it("syncUserScripts holds busy state until registration settles", async () => {
        const m = mockChrome();
        let finishRegister!: () => void;
        m.us.register = vi.fn(() => new Promise<void>((r) => (finishRegister = r)));
        const { onBusyChange } = await import("../src/background/engine/busy");
        const seen: boolean[] = [];
        const off = onBusyChange((b) => seen.push(b));
        const p = syncUserScripts([{ id: "s1", routes: [route("https://a.example/*")] }], []);
        expect(seen).toEqual([true]);
        await new Promise((r) => setTimeout(r, 10));
        expect(seen).toEqual([true]);
        finishRegister();
        await p;
        expect(seen).toEqual([true, false]);
        off();
    });

    it("runSiteUnits bounds concurrent execute calls and releases slots when a tab stalls", async () => {
        const m = mockChrome();
        let active = 0;
        let maxActive = 0;
        const release: (() => void)[] = [];
        m.us.execute = vi.fn(
            () =>
                new Promise<void>((r) => {
                    active++;
                    maxActive = Math.max(maxActive, active);
                    release.push(() => {
                        active--;
                        r();
                    });
                })
        );
        const jobs = Array.from({ length: 8 }, (_, i) => runSiteUnits({ tabId: i + 1, frameId: 0, documentId: `d${i}` }, [`/*u${i}*/`]));
        await Promise.resolve();
        expect(maxActive).toBe(4);
        expect(m.us.execute).toHaveBeenCalledTimes(4);
        // drain first batch; next batch starts and never exceeds 4
        while (release.length) release.shift()!();
        await Promise.resolve();
        await Promise.resolve();
        expect(m.us.execute).toHaveBeenCalledTimes(8);
        expect(maxActive).toBe(4);
        while (release.length) release.shift()!();
        await Promise.all(jobs);
    });

    it("runSiteUnits runs priority (active-tab) requests ahead of queued background tabs", async () => {
        const m = mockChrome();
        const order: number[] = [];
        const release: (() => void)[] = [];
        m.us.execute = vi.fn(
            (args: any) =>
                new Promise<void>((r) => {
                    order.push(args.target.tabId);
                    release.push(r);
                })
        );
        // fill all 4 slots with tabs 1..4
        const initial = [1, 2, 3, 4].map((tabId) => runSiteUnits({ tabId, frameId: 0, documentId: `d${tabId}` }, [`/*${tabId}*/`]));
        await Promise.resolve();
        // queue background tab 5, then priority active tab 99
        const bg = runSiteUnits({ tabId: 5, frameId: 0, documentId: "d5" }, ["/*5*/"], false);
        const active = runSiteUnits({ tabId: 99, frameId: 0, documentId: "d99" }, ["/*99*/"], true);
        // finish one slot: active tab 99 should run before background tab 5
        release.shift()!();
        await Promise.resolve();
        await Promise.resolve();
        expect(order).toEqual([1, 2, 3, 4, 99]);
        while (release.length) release.shift()!();
        await Promise.resolve();
        await Promise.resolve();
        while (release.length) release.shift()!();
        await Promise.all([...initial, bg, active]);
        expect(order).toEqual([1, 2, 3, 4, 99, 5]);
    });

    it("incremental syncs skip full getScripts() and redundant configureWorld() calls, and self-heal on drift", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        const m = mockChrome();
        const s1 = { id: "s1", routes: [route("https://a.example/*")] };
        const s2 = { id: "s2", routes: [route("https://b.example/*")] };
        const site1 = { id: "s1", units: ["u1"], routes: [siteRoute("https://a.example/*")] };
        await syncUserScripts([s1, s2], [site1]);
        expect(m.us.getScripts.mock.calls.filter((c: any[]) => c.length === 0)).toHaveLength(1);
        expect(m.us.configureWorld).toHaveBeenCalledTimes(3); // s1, s2 and the default world

        m.us.getScripts.mockClear();
        m.us.configureWorld.mockClear();
        m.calls.length = 0;

        // Disabling s2 uses the in-memory mirror: no full getScripts(), no configureWorld() for s1; its registration goes a minute later
        await syncUserScripts([s1], [site1]);
        await vi.advanceTimersByTimeAsync(60_000);
        await vi.waitFor(() => expect(m.calls).toEqual(["unregister tt-iso-s2", "reset s2"]));
        expect(m.us.getScripts.mock.calls.filter((c: any[]) => c.length === 0)).toHaveLength(0);
        expect(m.us.configureWorld).not.toHaveBeenCalled();

        // Re-enabling s2 once it went configures only s2's world (s1 stays cached)
        m.calls.length = 0;
        await syncUserScripts([s1, s2], [site1]);
        expect(m.us.configureWorld).toHaveBeenCalledTimes(1);
        expect(m.us.configureWorld).toHaveBeenCalledWith({ worldId: "s2", csp: ISO_WORLD_CSP, messaging: true });
        expect(m.calls).toEqual(["register tt-iso-s2"]);

        // If a cached update throws (external drift), doSync clears cache and retries via full getScripts()
        m.us.update.mockRejectedValueOnce(new Error("drifted"));
        await syncUserScripts([{ id: "s1", routes: [route("https://c.example/*")] }, s2], [site1]);
        expect(m.us.getScripts.mock.calls.filter((c: any[]) => c.length === 0)).toHaveLength(1);
        expect(m.registered.get("tt-iso-s1").js[0].code).toContain("https://c.example/*");
    });

    it("runSiteUnits deduplicates overlapping unit subsets per document and falls back to frameId when documentId is absent", async () => {
        const m = mockChrome();
        const release: (() => void)[] = [];
        m.us.execute = vi.fn(
            () =>
                new Promise<void>((r) => {
                    release.push(r);
                })
        );

        // First call sends u1 + u2 for tab 10 doc d1
        const p1 = runSiteUnits({ tabId: 10, frameId: 0, documentId: "d1" }, ["/*u1*/", "/*u2*/"]);
        await Promise.resolve();
        expect(m.us.execute).toHaveBeenCalledTimes(1);

        // Overlapping subset [u1] is completely skipped while p1 is in flight
        const p2 = runSiteUnits({ tabId: 10, frameId: 0, documentId: "d1" }, ["/*u1*/"]);
        await Promise.resolve();
        expect(m.us.execute).toHaveBeenCalledTimes(1);

        // Superset [u1, u3] executes ONLY u3 while p1 is still in flight
        const p3 = runSiteUnits({ tabId: 10, frameId: 0, documentId: "d1" }, ["/*u1*/", "/*u3*/"]);
        await Promise.resolve();
        expect(m.us.execute).toHaveBeenCalledTimes(2);
        expect(m.us.execute.mock.calls[1][0].js).toEqual([{ code: "/*u3*/" }]);

        // Without documentId, frameId fallback still deduplicates in-flight units
        const p4 = runSiteUnits({ tabId: 11, frameId: 7 }, ["/*u1*/", "/*u2*/"]);
        const p5 = runSiteUnits({ tabId: 11, frameId: 7 }, ["/*u2*/"]);
        await Promise.resolve();
        expect(m.us.execute).toHaveBeenCalledTimes(3);

        while (release.length) release.shift()!();
        await Promise.all([p1, p2, p3, p4, p5]);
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

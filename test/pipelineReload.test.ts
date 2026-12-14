import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Script } from "../src/background/engine/scriptStore";
import type { Analyzed } from "../src/background/compileHost";
import type { RouteMeta } from "../src/shared/route";

describe("pipeline hot-reload coalescing and route scoping", () => {
    let scriptsState: Script[];
    let analyzedState: Map<string, Analyzed>;
    let analyzeCalls: number;
    let analyzeGate: Promise<void> | null;
    let tabsState: { id: number; url: string; active?: boolean; frames: { frameId: number; url: string }[] }[];
    let onActivated: ((info: { tabId: number }) => void) | null;
    let msgListeners: ((msg: any, sender: any, reply: (r: any) => void) => any)[];
    let sentMessages: { tabId: number; msg: any; frameId?: number }[];
    let bridgeLinksState: { tabId: number; frameId: number; url?: string }[];
    let pushedTo: { tabId: number; frameId: number }[];
    let isoPushes: (string[] | null)[];
    let revalidations: number;
    let siteRuns: { tabId: number; frameId: number }[];
    let ranUnits: string[];
    let pkgsState: { aliases: Record<string, string>; modules: Record<string, { js: string; requires: Record<string, string> }>; failed: Record<string, string> };
    let syncGate: Promise<void> | null;
    let queryGate: Promise<void> | null;
    let scriptsChanged: (switches?: Record<string, boolean>) => void;
    let pipeline: { reload(): Promise<void>; ready: Promise<void>; dispose(): void } | null = null;

    function makeScript(id: string, name: string, code: string, routes: RouteMeta[], enabled = true): Script {
        return {
            id,
            code,
            enabled,
            createdAt: 1,
            updatedAt: 1,
            meta: { active: routes.length > 0, name, match: [], routes },
            paramDefs: {},
            error: null,
        };
    }

    function setScripts(list: Script[]) {
        scriptsState = list;
        analyzedState = new Map(
            list.map((s) => [
                s.id,
                { meta: s.meta, paramDefs: s.paramDefs || {}, error: null, deps: [] },
            ])
        );
    }

    beforeEach(() => {
        scriptsState = [];
        analyzedState = new Map();
        analyzeCalls = 0;
        analyzeGate = null;
        tabsState = [];
        onActivated = null;
        msgListeners = [];
        sentMessages = [];
        bridgeLinksState = [];
        pushedTo = [];
        isoPushes = [];
        revalidations = 0;
        siteRuns = [];
        ranUnits = [];
        pkgsState = { aliases: {}, modules: {}, failed: {} };
        syncGate = null;
        queryGate = null;
        pipeline = null;
        vi.resetModules();

        const storageLocal: Record<string, any> = {};
        vi.stubGlobal("chrome", {
            runtime: {
                id: "ext",
                lastError: undefined,
                getURL: (p: string) => "chrome-extension://ext/" + p,
                onMessage: { addListener: (fn: any) => msgListeners.push(fn), removeListener: () => {} },
                sendMessage: () => {},
            },
            storage: {
                local: {
                    onChanged: { addListener: () => {}, removeListener: () => {} },
                    get: (k: any, cb?: any) => {
                        const res = typeof k === "string" ? { [k]: storageLocal[k] } : { ...storageLocal };
                        cb?.(res);
                        return Promise.resolve(res);
                    },
                    set: (v: any, cb?: any) => {
                        Object.assign(storageLocal, v);
                        cb?.();
                        return Promise.resolve();
                    },
                },
            },
            tabs: {
                onRemoved: { addListener: () => {}, removeListener: () => {} },
                onUpdated: { addListener: () => {}, removeListener: () => {} },
                onReplaced: { addListener: () => {}, removeListener: () => {} },
                onActivated: { addListener: (fn: any) => (onActivated = fn), removeListener: () => {} },
                query: (_q: any, cb: (tabs: any[]) => void) => {
                    const answer = () => cb(tabsState.map((t) => ({ id: t.id, url: t.url, active: t.active })));
                    if (queryGate) void queryGate.then(answer);
                    else answer();
                },
                sendMessage: (tabId: number, msg: any, optsOrCb?: any, cb?: any) => {
                    const frameId = typeof optsOrCb === "object" ? optsOrCb.frameId : undefined;
                    sentMessages.push({ tabId, msg, frameId });
                    (typeof optsOrCb === "function" ? optsOrCb : cb)?.();
                },
            },
            webNavigation: {
                onBeforeNavigate: { addListener: () => {}, removeListener: () => {} },
                onCommitted: { addListener: () => {}, removeListener: () => {} },
                onHistoryStateUpdated: { addListener: () => {}, removeListener: () => {} },
                getAllFrames: ({ tabId }: { tabId: number }, cb: (frames: any[]) => void) => {
                    const tab = tabsState.find((t) => t.id === tabId);
                    cb(tab ? tab.frames : []);
                },
            },
        });
    });

    afterEach(() => {
        pipeline?.dispose();
        vi.restoreAllMocks();
    });

    async function bootPipeline() {
        vi.doMock("../src/background/engine/scriptStore", () => ({
            listScripts: async () => scriptsState,
            getScript: async (id: string) => scriptsState.find((s) => s.id === id),
            onScriptsChanged: (fn: typeof scriptsChanged) => { scriptsChanged = fn; return () => {}; },
            saveScript: async () => {},
            deleteScript: async () => {},
            setEnabled: async () => {},
            newId: () => "id",
            scriptStorageGet: async () => undefined,
            scriptStorageSet: async () => {},
            loadAllParamValues: vi.fn(async () => ({})),
            getParamValues: async () => ({}),
            setParamValue: async () => {},
            setParamFromCode: async () => {},
            loadScriptLayers: async () => ({}),
            setScriptLayer: async () => {},
            listDataFiles: async () => [],
            getDataFile: async () => undefined,
            saveDataFile: async () => {},
            deleteDataFile: async () => {},
            listFolders: async () => [],
            createFolder: async () => {},
            renameFolder: async () => {},
            deleteFolder: async () => {},
        }));
        vi.doMock("../src/background/engine/dataFiles", () => ({
            dataFilesSnapshot: () => [],
            ensureDataFiles: async () => [],
            loadDataFiles: vi.fn(async () => []),
        }));
        vi.doMock("../src/background/engine/packageImports", () => ({
            loadPackages: async () => pkgsState,
            packagesSig: () => "",
            packagesSnapshot: () => pkgsState,
            requestPackages: async () => {},
        }));
        vi.doMock("../src/background/engine/stores", () => ({
            prepareStores: async () => {},
            storeOwner: { retain: () => {}, onChange: () => () => {}, init: async () => ({}) },
        }));
        vi.doMock("../src/background/compileHost", () => ({
            analyzeScripts: async () => {
                analyzeCalls++;
                if (analyzeGate) await analyzeGate;
                return new Map(analyzedState);
            },
        }));
        vi.doMock("../src/background/userScripts", () => ({
            canRunPanes: async () => true,
            onUserScriptsStatus: () => () => {},
            runSiteUnits: async (target: { tabId: number; frameId: number }, units: string[]) => {
                siteRuns.push({ tabId: target.tabId, frameId: target.frameId });
                ranUnits.push(...units);
            },
            syncUserScripts: async () => {
                if (syncGate) await syncGate;
            },
            userScriptsStatus: async () => "ok",
        }));
        vi.doMock("../src/background/engine/bridgePorts", () => ({
            onBridgeConnect: () => () => {},
            bridgeLinks: () => [],
            hasBridgeLink: (tabId: number, frameId: number) =>
                bridgeLinksState.some((l) => l.tabId === tabId && l.frameId === frameId),
            pushBundleUpdate: (_scripts: any, match?: (link: any) => boolean) => {
                const links = bridgeLinksState.map((l) => ({
                    tabId: l.tabId,
                    frameId: l.frameId,
                    port: { sender: { url: l.url } },
                }));
                const targets = match ? links.filter(match) : links;
                for (const t of targets) pushedTo.push({ tabId: t.tabId, frameId: t.frameId });
                return targets.length;
            },
        }));
        vi.doMock("../src/background/engine/overlayLinks", () => ({
            pushIsoUpdate: (ids?: ReadonlySet<string>) => void isoPushes.push(ids ? [...ids] : null),
            pushPreviewUpdate: () => {},
            revalidateOverlayLinks: () => void revalidations++,
            setupOverlayLinks: () => {},
        }));
        vi.doMock("../src/background/engine/schedules", () => ({
            createSchedules: () => ({ reload: async () => {}, dispose: () => {}, list: async () => [], runNow: async () => {} }),
        }));
        vi.doMock("../src/background/engine/pages", () => ({ installPages: () => {} }));
        vi.doMock("../src/background/engine/busy", () => ({ beginBusy: () => () => {} }));

        const { createPipeline } = await import("../src/background/engine/pipeline");
        const noopStrategy: any = { reload: () => {}, dispose: () => {}, active: () => false, matchingNames: () => [] };
        const p = createPipeline(
            noopStrategy,
            { ...noopStrategy, handleRequest: async () => null },
            { ...noopStrategy, attach: async () => {}, detach: () => {}, isAttached: () => false },
            noopStrategy,
            { ...noopStrategy, reload: async () => {} }
        );
        pipeline = p;
        await p.ready;
        return p;
    }

    it("switches warm bundles without reloading data, analyzing sources or rebuilding the graph; an overlapping edit takes precedence", async () => {
        const url = "https://example.test/";
        const route: RouteMeta = { kind: "onDocument", index: 0, url: ["*://example.test/*"], exclude: [] };
        const script = makeScript("s1", "sample/index", "exports.v = 1", [route]);
        setScripts([script]);
        const p = await bootPipeline();
        const graph = vi.spyOn(await import("../src/shared/moduleGraph"), "scriptGraph");
        const { loadAllParamValues } = await import("../src/background/engine/scriptStore");
        const { loadDataFiles } = await import("../src/background/engine/dataFiles");
        const bundle = () => new Promise<any>((reply) => {
            for (const listener of msgListeners) listener({ type: "getHookBundle", url }, { frameId: 0 }, reply);
        });
        const original = (await bundle()).domHandlers[0].fk;
        for (const enabled of [false, true]) {
            setScripts([{ ...script, enabled }]);
            scriptsChanged({ s1: enabled });
            await vi.waitFor(async () => expect((await bundle()).domHandlers.map((h: any) => h.fk)).toEqual(enabled ? [original] : []));
        }
        expect(analyzeCalls).toBe(1);
        expect(loadAllParamValues).toHaveBeenCalledTimes(1);
        expect(loadDataFiles).toHaveBeenCalledTimes(1);
        expect(graph).not.toHaveBeenCalled();

        let release!: () => void;
        analyzeGate = new Promise((r) => { release = r; });
        setScripts([{ ...script, code: "exports.v = 2", enabled: false }]);
        const edited = p.reload();
        await vi.waitFor(() => expect(analyzeCalls).toBe(2));
        setScripts([{ ...script, code: "exports.v = 2", enabled: true }]);
        scriptsChanged({ s1: true });
        release();
        await edited;
        expect((await bundle()).domHandlers[0].fk).not.toBe(original);
        expect(graph).toHaveBeenCalledTimes(1);
    });

    it("coalesces overlapping reload() calls into the in-flight pass plus one trailing pass", async () => {
        setScripts([
            makeScript("s1", "jira/index", "v1", [{ kind: "onDocument", index: 0, url: ["*://jira.mongodb.org/*"], exclude: [] }]),
        ]);
        tabsState = [{ id: 1, url: "https://jira.mongodb.org/browse/A-1", frames: [{ frameId: 0, url: "https://jira.mongodb.org/browse/A-1" }] }];
        const p = await bootPipeline();
        analyzeCalls = 0;
        sentMessages = [];

        let releaseFirst!: () => void;
        analyzeGate = new Promise<void>((r) => (releaseFirst = r));

        setScripts([makeScript("s1", "jira/index", "v2", [{ kind: "onDocument", index: 0, url: ["*://jira.mongodb.org/*"], exclude: [] }])]);
        const r1 = p.reload();
        // Three more saves land while the first reload is still analyzing
        setScripts([makeScript("s1", "jira/index", "v3", [{ kind: "onDocument", index: 0, url: ["*://jira.mongodb.org/*"], exclude: [] }])]);
        const r2 = p.reload();
        setScripts([makeScript("s1", "jira/index", "v4", [{ kind: "onDocument", index: 0, url: ["*://jira.mongodb.org/*"], exclude: [] }])]);
        const r3 = p.reload();
        setScripts([makeScript("s1", "jira/index", "v5", [{ kind: "onDocument", index: 0, url: ["*://jira.mongodb.org/*"], exclude: [] }])]);
        const r4 = p.reload();

        expect(r2).toBe(r1);
        expect(r3).toBe(r1);
        expect(r4).toBe(r1);

        analyzeGate = null;
        releaseFirst();
        await r1;

        // 1 in-flight (discarded) + 1 trailing final pass = 2 total, NOT 4
        expect(analyzeCalls).toBe(2);
        // Only the final settled pass notified the tab
        expect(sentMessages).toEqual([{ tabId: 1, msg: { type: "bundleUpdate" }, frameId: 0 }]);
    });

    it("scopes hot-reload updates to frames matching changed scripts, including teardown and broad fallbacks", async () => {
        const jiraRoute: RouteMeta[] = [{ kind: "onDocument", index: 0, url: ["*://jira.mongodb.org/*"], exclude: [] }];
        const pageNetRoute: RouteMeta[] = [{ kind: "onRequest", index: 0, url: ["*://api.example.com/*"], exclude: [], strategy: "page" }];
        setScripts([
            makeScript("jira", "jira/index", "v1", jiraRoute),
            makeScript("net", "ray/index", "v1", pageNetRoute),
        ]);
        tabsState = [
            {
                id: 1,
                url: "https://jira.mongodb.org/browse/ABC-1",
                frames: [
                    { frameId: 0, url: "https://jira.mongodb.org/browse/ABC-1" },
                    { frameId: 7, url: "https://events.pagerduty.com/widget" },
                    { frameId: 8, url: "about:blank" },
                ],
            },
            {
                id: 2,
                url: "https://cloud.mongodb.com/",
                frames: [
                    { frameId: 0, url: "https://cloud.mongodb.com/" },
                    { frameId: 4, url: "https://js.stripe.com/v3/controller.html" },
                ],
            },
            {
                id: 3,
                url: "https://jira.mongodb.org/browse/ABC-2",
                frames: [{ frameId: 0, url: "https://jira.mongodb.org/browse/ABC-2" }],
            },
        ];
        // Tab 1 top frame + Tab 2 top frame have L2 ports; Tab 3 top frame does not
        bridgeLinksState = [
            { tabId: 1, frameId: 0, url: "https://jira.mongodb.org/browse/ABC-1" },
            { tabId: 2, frameId: 0, url: "https://cloud.mongodb.com/" },
        ];

        const p = await bootPipeline();

        // 1) Save Jira script: only Jira L2 port (tab 1) and Jira non-L2 frame (tab 3) are notified.
        // Atlas, Stripe, PagerDuty, about:blank, and tab 1's redundant sendMessage are all skipped.
        pushedTo = [];
        sentMessages = [];
        setScripts([
            makeScript("jira", "jira/index", "v2", jiraRoute),
            makeScript("net", "ray/index", "v1", pageNetRoute),
        ]);
        await p.reload();
        expect(pushedTo).toEqual([{ tabId: 1, frameId: 0 }]);
        expect(sentMessages).toEqual([{ tabId: 3, msg: { type: "bundleUpdate" }, frameId: 0 }]);

        // 2) Disable Jira script: Jira frames STILL get notified so they tear down; Atlas/Stripe still skipped.
        pushedTo = [];
        sentMessages = [];
        setScripts([
            makeScript("jira", "jira/index", "v2", jiraRoute, false),
            makeScript("net", "ray/index", "v1", pageNetRoute),
        ]);
        await p.reload();
        expect(pushedTo).toEqual([{ tabId: 1, frameId: 0 }]);
        expect(sentMessages).toEqual([{ tabId: 3, msg: { type: "bundleUpdate" }, frameId: 0 }]);

        // 3) Edit ONLY callback code of a pure page-strategy network script: no tab needs a reload
        // because route metadata sent to hooks didn't change (callbacks run in the background sandbox).
        pushedTo = [];
        sentMessages = [];
        setScripts([
            makeScript("jira", "jira/index", "v2", jiraRoute, false),
            makeScript("net", "ray/index", "v2", pageNetRoute),
        ]);
        await p.reload();
        expect(pushedTo).toEqual([]);
        expect(sentMessages).toEqual([]);

        // 4) Mixed script (Jira onDocument + page-strategy onRequest): editing its code only reloads Jira tabs.
        setScripts([
            makeScript("mixed", "bonsai/index", "v1", [jiraRoute[0], pageNetRoute[0]]),
            makeScript("net", "ray/index", "v2", pageNetRoute),
        ]);
        await p.reload();
        pushedTo = [];
        sentMessages = [];
        setScripts([
            makeScript("mixed", "bonsai/index", "v2", [jiraRoute[0], pageNetRoute[0]]),
            makeScript("net", "ray/index", "v2", pageNetRoute),
        ]);
        await p.reload();
        expect(pushedTo).toEqual([{ tabId: 1, frameId: 0 }]);
        expect(sentMessages).toEqual([{ tabId: 3, msg: { type: "bundleUpdate" }, frameId: 0 }]);

        // 5) Changing the page-strategy onRequest URL pattern DOES broadcast to all L2 ports and tabs.
        const pageNetRouteV2: RouteMeta[] = [
            { kind: "onRequest", index: 0, url: ["*://api2.example.com/*"], exclude: [], strategy: "page" },
        ];
        pushedTo = [];
        sentMessages = [];
        setScripts([
            makeScript("mixed", "bonsai/index", "v2", [jiraRoute[0], pageNetRoute[0]]),
            makeScript("net", "ray/index", "v2", pageNetRouteV2),
        ]);
        await p.reload();
        expect(pushedTo).toEqual([
            { tabId: 1, frameId: 0 },
            { tabId: 2, frameId: 0 },
        ]);
        expect(sentMessages.map((m) => m.tabId)).toEqual([1, 2, 3]);
    });
    it("updates hidden tabs only when they are shown again", async () => {
        const route: RouteMeta[] = [{ kind: "onDocument", index: 0, url: ["*://jira.mongodb.org/*"], exclude: [] }];
        setScripts([makeScript("jira", "jira/index", "v1", route)]);
        const frames = (u: string) => [{ frameId: 0, url: u }];
        tabsState = [
            { id: 1, url: "https://jira.mongodb.org/a", active: true, frames: frames("https://jira.mongodb.org/a") },
            { id: 2, url: "https://jira.mongodb.org/b", active: false, frames: frames("https://jira.mongodb.org/b") },
        ];
        bridgeLinksState = [
            { tabId: 1, frameId: 0, url: "https://jira.mongodb.org/a" },
            { tabId: 2, frameId: 0, url: "https://jira.mongodb.org/b" },
        ];
        const p = await bootPipeline();
        pushedTo = [];
        sentMessages = [];

        setScripts([makeScript("jira", "jira/index", "v2", route)]);
        await p.reload();
        expect(pushedTo).toEqual([{ tabId: 1, frameId: 0 }]);

        pushedTo = [];
        // (the catch-up reads the marks kept across worker restarts first)
        const shown = () => new Promise((r) => setTimeout(r, 0));
        onActivated!({ tabId: 2 });
        await shown();
        expect(pushedTo).toEqual([{ tabId: 2, frameId: 0 }]);
        // only once: showing it again sends nothing
        pushedTo = [];
        onActivated!({ tabId: 2 });
        await shown();
        expect(pushedTo).toEqual([]);
    });
    it("stops a turned-off tweak's page code in every tab, hidden ones too, without waiting on registration or the tab list", async () => {
        const url = ["*://jira.mongodb.org/*"];
        const routes: RouteMeta[] = [
            { kind: "onDocument", index: 0, url, exclude: [], world: "isolated" },
            { kind: "onOverlay", index: 0, url, exclude: [] },
        ];
        setScripts([makeScript("ray", "ray/index", "v1", routes)]);
        tabsState = [
            { id: 1, url: "https://jira.mongodb.org/a", active: true, frames: [{ frameId: 0, url: "https://jira.mongodb.org/a" }] },
            { id: 2, url: "https://jira.mongodb.org/b", active: false, frames: [{ frameId: 0, url: "https://jira.mongodb.org/b" }] },
        ];
        bridgeLinksState = [
            { tabId: 1, frameId: 0, url: "https://jira.mongodb.org/a" },
            { tabId: 2, frameId: 0, url: "https://jira.mongodb.org/b" },
        ];
        const p = await bootPipeline();
        isoPushes = [];
        revalidations = 0;
        pushedTo = [];
        // a busy Chrome: re-registering user scripts and listing tabs both stall
        let releaseSync!: () => void;
        syncGate = new Promise((r) => (releaseSync = r));
        let releaseQuery!: () => void;
        queryGate = new Promise((r) => (releaseQuery = r));

        setScripts([makeScript("ray", "ray/index", "v1", routes, false)]);
        await p.reload();
        expect(isoPushes).toEqual([["ray"]]);
        expect(revalidations).toBe(1);
        // a hidden tab's code would keep running (recording, writing stores) until it's shown
        expect(pushedTo).toEqual([
            { tabId: 1, frameId: 0 },
            { tabId: 2, frameId: 0 },
        ]);

        releaseSync();
        releaseQuery();
        await new Promise((r) => setTimeout(r, 0));
        expect(isoPushes).toEqual([["ray"]]);
        expect(revalidations).toBe(1);
        // it's up to date: showing it sends nothing
        onActivated!({ tabId: 2 });
        expect(pushedTo).toHaveLength(2);
    });
    it("runs onSite code in a frame only when its hook asks: a bundle ask never pushes what the hook may already hold", async () => {
        const url = "https://jira.mongodb.org/a";
        setScripts([makeScript("ray", "ray/index", "exports.x = 1;", [{ kind: "onDocument", index: 0, url: ["*://jira.mongodb.org/*"], exclude: [] }])]);
        await bootPipeline();
        const ask = (msg: any) =>
            new Promise<any>((r) => {
                for (const l of msgListeners) l(msg, { tab: { id: 1, active: true }, frameId: 0 }, r);
            });

        // a bridge injected after an extension reload hasn't heard from the revived hook, which holds every unit
        // (`pushUnits` is how bridges used to ask for the bundle's onSite code to come along)
        const bundle = await ask({ type: "getHookBundle", url, pushUnits: true });
        expect(bundle.domHandlers.map((d: any) => d.name)).toEqual(["ray/index"]);
        expect(siteRuns).toEqual([]);

        // the hook names what it lacks
        expect(await ask({ type: "siteUnits", url, rev: bundle.rev, keys: [bundle.domHandlers[0].fk] })).toEqual({ status: "ok" });
        expect(siteRuns).toEqual([{ tabId: 1, frameId: 0 }]);
    });
    it("an iframe's bundle leaves out the handlers that run in the top frame only (the default); frames: \"all\" ones stay", async () => {
        const url = "https://jira.mongodb.org/a";
        const site = (all: boolean): RouteMeta => ({ kind: "onDocument", api: "onSite", world: "page", index: 0, url: ["*://jira.mongodb.org/*"], exclude: [], ...(all ? { frames: "all" as const } : {}) });
        const page = (all: boolean): RouteMeta => ({ kind: "onDocument", api: "onPage", world: "isolated", index: 0, url: ["*://jira.mongodb.org/*"], exclude: [], ...(all ? { frames: "all" as const } : {}) });
        setScripts([
            makeScript("siteTop", "siteTop/index", "exports.a = 1;", [site(false)]),
            makeScript("siteAll", "siteAll/index", "exports.b = 1;", [site(true)]),
            makeScript("pageTop", "pageTop/index", "exports.c = 1;", [page(false)]),
            makeScript("pageAll", "pageAll/index", "exports.d = 1;", [page(true)]),
        ]);
        await bootPipeline();
        const ask = (frameId: number) =>
            new Promise<any>((r) => {
                for (const l of msgListeners) l({ type: "getHookBundle", url }, { tab: { id: 1, active: true }, frameId }, r);
            });
        const names = (b: any) => ({ site: b.domHandlers.map((d: any) => d.name).sort(), page: (b.isoHandlers || []).map((d: any) => d.name).sort() });
        expect(names(await ask(0))).toEqual({ site: ["siteAll/index", "siteTop/index"], page: ["pageAll/index", "pageTop/index"] });
        expect(names(await ask(5))).toEqual({ site: ["siteAll/index"], page: ["pageAll/index"] });
    });
    it("a frame's bundle names its onSite code without carrying it: every frame of every tab asks on each change", async () => {
        const url = "https://jira.mongodb.org/a";
        const pkgUrl = "https://unpkg.com/tiny@1.0.0/index.js";
        pkgsState = { aliases: { "https://unpkg.com/tiny@1": pkgUrl }, modules: { [pkgUrl]: { js: "module.exports = 'PKG_CODE';", requires: { fs: "!no fs" } } }, failed: {} };
        setScripts([
            makeScript("ray", "ray/index", "exports.x = 'SCRIPT_CODE';", [{ kind: "onDocument", index: 0, url: ["*://jira.mongodb.org/*"], exclude: [] }]),
            makeScript("lib", "ray/lib", "exports.y = 'LIB_CODE';", []),
        ]);
        analyzedState.get("ray")!.deps = ["ray/lib", "https://unpkg.com/tiny@1"];
        await bootPipeline();
        const ask = (msg: any) =>
            new Promise<any>((r) => {
                for (const l of msgListeners) l(msg, { tab: { id: 1, active: true }, frameId: 0 }, r);
            });
        const code = ["SCRIPT_CODE", "LIB_CODE", "PKG_CODE"];

        const bundle = await ask({ type: "getHookBundle", url });
        for (const c of code) expect(JSON.stringify(bundle)).not.toContain(c);
        // what the hook does need: each unit's key, and how the package modules require each other
        const keys = [bundle.domHandlers[0].fk, ...bundle.libs.filter((l: any) => !l.alias).map((l: any) => l.fk)];
        expect(keys).toHaveLength(3);
        expect(keys.every((k) => typeof k === "string")).toBe(true);
        expect(bundle.libs.find((l: any) => l.name === pkgUrl).pkg.requires).toEqual({ fs: "!no fs" });

        // the code goes as units, to a hook that lacks them
        expect(await ask({ type: "siteUnits", url, rev: bundle.rev, keys })).toEqual({ status: "ok" });
        for (const c of code) expect(ranUnits.join("\n")).toContain(c);

        // a hook behind a save gets the new bundle the same way
        const refresh = await ask({ type: "siteUnits", url, rev: "older", keys });
        expect(refresh.status).toBe("refresh");
        for (const c of code) expect(JSON.stringify(refresh)).not.toContain(c);
    });
    it("serves pages the last snapshot while a reload is still analyzing", async () => {
        const route: RouteMeta[] = [{ kind: "onDocument", index: 0, url: ["*://jira.mongodb.org/*"], exclude: [] }];
        setScripts([makeScript("jira", "jira/index", "v1", route)]);
        const p = await bootPipeline();

        let release!: () => void;
        analyzeGate = new Promise<void>((r) => (release = r));
        setScripts([makeScript("jira", "jira/index", "v2", route)]);
        const reloading = p.reload();

        const reply = new Promise<any>((r) => {
            for (const l of msgListeners) l({ type: "getHookBundle", url: "https://jira.mongodb.org/a" }, { frameId: 0 }, r);
        });
        const got = await Promise.race([reply, new Promise((r) => setTimeout(() => r("blocked"), 200))]);
        expect(got).not.toBe("blocked");
        expect(got.error).toBeUndefined();

        analyzeGate = null;
        release();
        await reloading;
    });
});

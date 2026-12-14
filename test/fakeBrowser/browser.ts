/**
 * An in-process Chrome for integration tests: the extension's real built
 * bundles (dist-chrome) run in it, wired the way Chrome wires them.
 *
 * - the service worker: background.js in a vm context of its own, with
 *   Node's timers and web APIs, a fake `chrome` (./chromeApi.ts) and its
 *   own IndexedDB; stop and restart it like Chrome reaps an idle worker
 * - pages: happy-dom windows. Web pages come from the test's `web` handler;
 *   extension pages (the offscreen document, its sandbox iframe, overlay
 *   frames) from dist-chrome, with their scripts run as a browser would
 * - content scripts: hook.js in the page's own (MAIN) world, bridge.js in an
 *   isolated world that shares the DOM but not its globals, at document_start
 *   in every frame; registered user scripts the same way (per world id)
 * - messaging: runtime/tab messages and ports JSON-copied on a later task,
 *   `lastError` set in callbacks, the worker woken by a message
 *
 * - the network: every request through webRequest events and the extension's
 *   declarativeNetRequest rules (./dnr.ts); an origin-private file system
 *   (./fileSystem.ts); the toolbar popup (openPopup)
 *
 * What it doesn't do: layout (sizes are 0), CSS, the debugger strategy, the
 * native helper, real network, a dialog blocking its page. Those stay in the
 * browser e2e suites (scripts/e2e.mjs).
 */
import vm from "node:vm";
import fs from "node:fs";
import path from "node:path";
import { webcrypto, randomBytes } from "node:crypto";
import { Browser, PropertySymbol, type BrowserPage } from "happy-dom";
import HappyURL from "happy-dom/lib/url/URL.js";
import BrowserWindowClass from "happy-dom/lib/window/BrowserWindow.js";
import WindowBrowserContext from "happy-dom/lib/window/WindowBrowserContext.js";
import JavaScriptCompiler from "happy-dom/lib/javascript/JavaScriptCompiler.js";
import BrowserFrameFactory from "happy-dom/lib/browser/utilities/BrowserFrameFactory.js";
import HTMLIFrameElement from "happy-dom/lib/nodes/html-iframe-element/HTMLIFrameElement.js";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { FakeEvent, StorageData, setListenerErrorHandler, type StorageChanges } from "./events";
import { FakeMessageChannel, FakePort, closeChannels, installPostMessage, jsonCopy, later, link, targetOf, viewOf } from "./ports";
import { matchesPattern, matchesScript } from "./match";
import { applyHeaderOps, decide, type DnrDecision, type ResourceType } from "./dnr";
import { makeChrome } from "./chromeApi";
import { cloneInto, jsonInto, realmOf, type Realm } from "./realm";
import { coverageDist, coverageSnapshot, coverageWrite, noteScript } from "./coverage";
import { MemoryFs, keepHandlesInClones, observerClass } from "./fileSystem";
import { idbInRealm } from "./idbRealm";

const ROOT = path.resolve(new URL("../..", import.meta.url).pathname);
/** Chrome on a Mac (the extension reads the platform for Mod = ⌘) */
export const CHROME_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const NO_RECEIVER = "Could not establish connection. Receiving end does not exist.";
const PORT_CLOSED = "The message port closed before a response was received.";

// ---- happy-dom, made a bit more like Chrome (once per process) ----

// Chrome's URL gives an extension URL its origin; WHATWG (Node) says "null"
const nodeOrigin = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(HappyURL.prototype), "origin")!;
Object.defineProperty(HappyURL.prototype, "origin", {
    configurable: true,
    get(this: URL) {
        return this.protocol === "chrome-extension:" ? `chrome-extension://${this.host}` : nodeOrigin.get!.call(this);
    },
});
export class ChromeURL extends URL {
    get origin(): string {
        return this.protocol === "chrome-extension:" ? `chrome-extension://${this.host}` : super.origin;
    }
}

declare class WeakRef<T extends object> {
    constructor(target: T);
    deref(): T | undefined;
}

/** windows by id: scripts run with `#ttw<id>` on their filename, so a stack names the window calling */
const windows = new Map<number, WeakRef<any>>();
const windowIds = new WeakMap<object, number>();
let windowSeq = 0;
function windowId(win: any): number {
    let id = windowIds.get(win);
    if (!id) {
        windowIds.set(win, (id = ++windowSeq));
        windows.set(id, new WeakRef(win));
    }
    return id;
}
/** the window whose code is running now (the innermost tagged frame on the stack) */
function callerWindow(): any {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 80;
    const stack = new Error().stack ?? "";
    Error.stackTraceLimit = limit;
    const m = /#ttw(\d+)/.exec(stack);
    return m ? windows.get(Number(m[1]))?.deref() : undefined;
}

// compiled once per process: V8's code cache keyed by the source
const codeCache = new Map<string, Buffer>();
function script(code: string, filename: string): vm.Script {
    noteScript(filename, code);
    const cachedData = codeCache.get(code);
    const s = new vm.Script(code, { filename, cachedData });
    if (!cachedData && code.length > 50_000) codeCache.set(code, s.createCachedData());
    return s;
}
const evaluateScript = PropertySymbol.evaluateScript;
(BrowserWindowClass.prototype as any)[evaluateScript] = function (this: any, code: string, options?: { filename?: string }) {
    return script(code, `${options?.filename ?? "script"}#ttw${windowId(this)}`).runInContext(this);
};
// happy-dom wraps a page script in a function: a last-line comment (`//# sourceMappingURL=…`) would swallow its end
const compile = JavaScriptCompiler.prototype.compile;
JavaScriptCompiler.prototype.compile = function (this: unknown, url: string, code: string) {
    return compile.call(this, url, code + "\n");
};

/** the fake browser a happy-dom Browser belongs to */
const owners = new WeakMap<object, FakeBrowser>();

// An unhandled rejection or uncaught error in a page or a world (Chrome logs
// "Uncaught (in promise)" to its console) would fail the whole Vitest run:
// while fake browsers are open, those land in their `uncaught` list instead.
// Anything else still reaches the listeners that were there.
const open = new Set<FakeBrowser>();
const fromFake = (e: unknown): boolean => /#ttw|userscript:/.test(String((e as any)?.stack ?? ""));
let saved: { rejection: Function[]; exception: Function[] } | null = null;
const onRejection = (reason: unknown, p: unknown) => {
    if (fromFake(reason)) for (const b of open) b.uncaught.push(reason);
    else for (const l of saved?.rejection ?? []) l(reason, p);
};
const onException = (err: unknown, origin: unknown) => {
    if (fromFake(err)) for (const b of open) b.uncaught.push(err);
    else for (const l of saved?.exception ?? []) l(err, origin);
};
function opened(b: FakeBrowser): void {
    if (!open.size) {
        saved = { rejection: process.listeners("unhandledRejection"), exception: process.listeners("uncaughtException") };
        process.removeAllListeners("unhandledRejection").on("unhandledRejection", onRejection);
        process.removeAllListeners("uncaughtException").on("uncaughtException", onException);
    }
    open.add(b);
    keepHandlesInClones(true);
}
function closed(b: FakeBrowser): void {
    if (!open.delete(b)) return;
    keepHandlesInClones(false);
    if (open.size || !saved) return;
    process.off("unhandledRejection", onRejection).off("uncaughtException", onException);
    for (const l of saved.rejection) process.on("unhandledRejection", l as any);
    for (const l of saved.exception) process.on("uncaughtException", l as any);
    saved = null;
}

// an iframe without a src is about:blank (happy-dom would load the parent's URL again)
const iframeSrc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "src")!;
Object.defineProperty(HTMLIFrameElement.prototype, "src", {
    ...iframeSrc,
    get(this: any) {
        return iframeSrc.get!.call(this) || "about:blank";
    },
});
// a cross-origin iframe's contentWindow: the same view of that window its own frames see
const contentWindow = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "contentWindow")!;
Object.defineProperty(HTMLIFrameElement.prototype, "contentWindow", {
    ...contentWindow,
    get(this: any) {
        const w = contentWindow.get!.call(this);
        if (!w || w.constructor?.name !== "CrossOriginBrowserWindow") return w;
        const target = targetOf(w);
        return target ? viewOf(target) : w;
    },
});
// a srcdoc frame gets its document written in place (no navigation): its first open() is its document_start
const createChildFrame = BrowserFrameFactory.createChildFrame;
BrowserFrameFactory.createChildFrame = function (this: unknown, parent: any) {
    const frame = createChildFrame.call(this, parent);
    const doc: any = frame.window?.document;
    if (doc)
        doc.open = function (this: any, ...args: unknown[]) {
            delete doc.open;
            owners.get(frame.page.context.browser)?.onWindow(frame.window);
            return doc.open(...args);
        };
    return frame;
};

/** the language's own globals: each world has its own */
const JS_GLOBALS = new Set<string>(vm.runInNewContext("Object.getOwnPropertyNames(globalThis)"));

function namesOf(obj: object): Set<string> {
    const out = new Set<string>();
    for (let o: object | null = obj; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) for (const k of Object.getOwnPropertyNames(o)) out.add(k);
    return out;
}

// ---- the web ----

export interface WebRequest {
    url: URL;
    method: string;
    headers: Record<string, string>;
    body?: string;
    /** -1: the extension's own request (service worker, offscreen) */
    tabId: number;
    frameId: number;
}
export interface WebReply {
    status?: number;
    headers?: Record<string, string>;
    body?: string | Uint8Array;
}
/** a request on the network (what webRequest and declarativeNetRequest see) */
export interface NetRequest {
    url: string;
    method: string;
    headers: Record<string, string>;
    body?: string;
    type: ResourceType;
    tabId: number;
    frameId: number;
    parentFrameId: number;
    documentId?: string;
    initiator?: string;
}
export interface NetResult {
    reply: WebReply;
    /** where it ended (after the rules' redirects) */
    url: string;
    redirected: boolean;
}

/** answers a request; undefined → 404. Script loads (`<script src>`) need an answer without awaiting */
export type WebHandler = (req: WebRequest) => WebReply | undefined | Promise<WebReply | undefined>;

const MIME: Record<string, string> = { ".js": "text/javascript", ".html": "text/html", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".wasm": "application/wasm" };

// ---- contexts ----

export type ContextKind = "background" | "extension" | "offscreen" | "content" | "userScript";

/** a place the extension's code runs with its own `chrome`: the worker, a page, a content/user script world */
export class Context {
    readonly id: number;
    alive = true;
    readonly ports = new Set<FakePort>();
    readonly events = new Map<string, FakeEvent>();
    readonly timers = new Set<any>();
    /** chrome.webRequest listeners: event → each listener with its filter and extra info options */
    readonly webRequestListeners = new Map<string, { fn: (d: any) => void; filter: any; extra: string[] }[]>();
    private readonly deathWatch = new Set<() => void>();
    lastError: { message: string } | undefined;
    lastErrorChecked = false;
    chrome: any;
    /** the vm global its code runs in */
    global: any;
    static seq = 0;

    constructor(
        readonly browser: FakeBrowser,
        readonly kind: ContextKind,
        readonly opts: { url: () => string; doc?: Doc; tab?: () => Tab | undefined; worldId?: string; win?: any }
    ) {
        this.id = ++Context.seq;
    }

    get url(): string {
        return this.opts.url();
    }
    get tab(): Tab | undefined {
        return this.opts.doc?.tab ?? this.opts.tab?.();
    }

    /** this context's `chrome.x.onY`, made on first use */
    event(name: string): FakeEvent {
        let e = this.events.get(name);
        if (!e) this.events.set(name, (e = new FakeEvent()));
        return e;
    }

    /** the built-ins of its vm context: what it receives is made with them */
    get realm(): Realm | undefined {
        return this.global ? realmOf(this.global) : undefined;
    }

    /** a JSON value (a message, an API result) as this context's own */
    own<T>(v: T): T {
        return v !== null && typeof v === "object" && (Array.isArray(v) || Object.getPrototypeOf(v) === Object.prototype) ? jsonInto(v, this.realm) : v;
    }

    /** dispatch `name` here if anything listens */
    emit(name: string, ...args: any[]): void {
        if (this.alive) this.events.get(name)?.dispatch(...args.map((a) => this.own(a)));
    }

    withLastError(message: string | undefined, fn: () => void): void {
        if (!this.alive) return;
        this.lastError = message ? { message } : undefined;
        this.lastErrorChecked = false;
        try {
            fn();
        } catch (e) {
            this.browser.reportError(this, e);
        } finally {
            if (message && !this.lastErrorChecked) this.browser.uncheckedLastErrors.push(`${this.kind}: ${message}`);
            this.lastError = undefined;
        }
    }

    /** what `sender` says about this context to the one it messages */
    sender(): chrome.runtime.MessageSender {
        const url = this.url;
        const s: any = { id: this.browser.extId, url, origin: new ChromeURL(url).origin };
        const doc = this.opts.doc;
        const tab = this.tab;
        if (tab) s.tab = tab.info();
        if (doc) {
            s.frameId = doc.frameId;
            s.documentId = doc.documentId;
            s.documentLifecycle = "active";
        } else if (tab) s.frameId = 0;
        if (this.kind === "userScript") s.userScriptWorldId = this.opts.worldId ?? "";
        return s;
    }

    onDeath(fn: () => void): void {
        if (!this.alive) fn();
        else this.deathWatch.add(fn);
    }

    destroy(): void {
        if (!this.alive) return;
        this.alive = false;
        for (const t of this.timers) clearTimeout(t), clearInterval(t);
        this.timers.clear();
        for (const p of [...this.ports]) p.disconnect();
        for (const fn of this.deathWatch) fn();
        this.deathWatch.clear();
        this.browser.contexts.delete(this);
    }
}

/** one document in a frame (a navigation makes a new one) and the worlds the extension runs in it */
export class Doc {
    readonly documentId = randomBytes(16).toString("hex").toUpperCase();
    /** bridge.js's world (the content scripts') */
    isolated?: Context;
    /** user script worlds by world id ("" is the default world) */
    readonly worlds = new Map<string, Context>();
    /** the page's functions as they were before any script ran (an isolated world doesn't see the page's patches) */
    readonly pristine = new Map<string, unknown>();
    /** the window's own names before any script ran (an isolated world doesn't see what the page adds) */
    names = new Set<string>();
    alive = true;

    constructor(
        readonly tab: Tab,
        readonly frameId: number,
        readonly parentFrameId: number,
        readonly win: any
    ) {}

    get url(): string {
        return this.win.location.href;
    }
    /** about:blank / srcdoc: its URL is local; scripts match it by its parent's */
    local = false;
    parentUrl: string | undefined;
    get matchUrl(): string {
        return this.parentUrl ?? this.url;
    }

    destroy(): void {
        if (!this.alive) return;
        this.alive = false;
        this.orphan();
    }

    /** the extension's worlds here die (extension reload); the page stays, a later injection gets new worlds */
    orphan(): void {
        this.isolated?.destroy();
        this.isolated = undefined;
        for (const c of this.worlds.values()) c.destroy();
        this.worlds.clear();
    }
}

/** a browser tab: a happy-dom page */
export class Tab {
    /** the active tab of its window (on screen) */
    active = true;
    status: "loading" | "complete" = "loading";
    windowId = 1;
    /** run in the page's own world first thing in each new document (Playwright's addInitScript) */
    readonly initScripts: string[] = [];
    /** answers the page's alert / confirm / prompt (default: dismissed) */
    onDialog?: (d: { type: "alert" | "confirm" | "prompt"; message: string; defaultValue?: string }) => unknown;

    constructor(
        readonly browser: FakeBrowser,
        readonly id: number,
        readonly page: BrowserPage
    ) {}

    get window(): any {
        return this.page.mainFrame.window;
    }
    get document(): any {
        return this.page.mainFrame.document;
    }
    get url(): string {
        return this.page.mainFrame.url;
    }
    get index(): number {
        return [...this.browser.tabs.values()].indexOf(this);
    }
    /** the documents in it: the top frame's and its iframes' */
    get docs(): Doc[] {
        return [...this.browser.docs].filter((d) => d.tab === this);
    }
    doc(frameId = 0): Doc | undefined {
        return this.docs.find((d) => d.frameId === frameId);
    }

    info(): chrome.tabs.Tab {
        return {
            id: this.id,
            index: this.index,
            windowId: this.windowId,
            active: this.active,
            highlighted: this.active,
            pinned: false,
            incognito: false,
            discarded: false,
            autoDiscardable: true,
            groupId: -1,
            selected: this.active,
            url: this.url,
            title: this.document?.title || this.url,
            status: this.status,
            frozen: false,
        } as chrome.tabs.Tab;
    }

    /** runs `code` in the page's own (MAIN) world, like a page script; returns its value */
    eval<T = any>(code: string): T {
        return this.browser.runIn(this.window, code, `${this.url}#eval`);
    }

    /** a `fetch` from the page (through the extension's hook, as the page's own code would) */
    fetch(url: string, init?: RequestInit): Promise<{ status: number; text: string; headers: Record<string, string> }> {
        const w = this.window;
        return w.fetch(url, init).then(async (r: any) => ({ status: r.status, text: await r.text(), headers: Object.fromEntries(r.headers) }));
    }

    async navigate(url: string): Promise<void> {
        this.status = "loading";
        await this.page.goto(url);
        await this.browser.settle();
    }

    async reload(): Promise<void> {
        await this.navigate(this.url);
    }

    async close(): Promise<void> {
        await this.browser.closeTab(this.id);
    }
}

export interface FakeBrowserOptions {
    /** the built extension; default dist-chrome */
    dist?: string;
    /** the web (page navigations, fetch, XHR, scripts); unanswered → 404 */
    web?: WebHandler;
    /** user scripts: "on" (permission and the extension's toggle), "off" (toggle off), "no-permission" */
    userScripts?: "on" | "off" | "no-permission";
}

export interface UserScriptReg {
    id: string;
    matches?: string[];
    excludeMatches?: string[];
    allFrames?: boolean;
    runAt?: "document_start" | "document_end" | "document_idle";
    world?: "MAIN" | "USER_SCRIPT";
    worldId?: string;
    js: { code?: string; file?: string }[];
}

export class FakeBrowser {
    readonly dist: string;
    readonly manifest: any;
    readonly extId = "fakebrowserextensionidaaaaaaaaaaa".slice(0, 32);
    readonly origin: string;
    readonly contexts = new Set<Context>();
    readonly docs = new Set<Doc>();
    readonly tabs = new Map<number, Tab>();
    readonly storage: { local: StorageData; session: StorageData; sync: StorageData };
    readonly idb = new IDBFactory();
    /** the extension's origin-private file system (OPFS): the worker's and its pages' navigator.storage.getDirectory() */
    readonly fs = new MemoryFs();
    readonly userScripts = new Map<string, UserScriptReg>();
    readonly worldConfigs = new Map<string, any>();
    readonly sessionRules: any[] = [];
    readonly dynamicRules: any[] = [];
    proxy: unknown = { mode: "system" };
    /** chrome.permissions.request: the user accepts */
    acceptPermissionRequests = true;
    private readonly pending = new Set<Promise<unknown>>();
    private requestSeq = 0;
    /** windows that have their document (a navigation's request comes from one that doesn't yet) */
    private readonly committed = new WeakSet<object>();
    /** the worker registered webRequest listeners: a request wakes it, as in Chrome */
    workerHadWebRequest = false;
    /** what the rules decided for each request (newest last): for tests and debugging */
    readonly ruleMatches: { url: string; tabId: number; decision: DnrDecision }[] = [];
    readonly badge = new Map<number | "all", { text: string; color?: string; title?: string }>();
    readonly alarms = new Map<string, { name: string; scheduledTime: number; periodInMinutes?: number; timer: any }>();
    readonly granted: Set<string>;
    userScriptsToggle: boolean;
    /** errors thrown in the extension's code (any context), and pages' uncaught errors */
    readonly errors: { where: string; error: unknown }[] = [];
    readonly uncheckedLastErrors: string[] = [];
    /** unhandled rejections and uncaught errors in pages and worlds (what Chrome logs as "Uncaught") */
    readonly uncaught: unknown[] = [];
    /** told about every new tab (the test's and the extension's) */
    readonly tabCreated = new Set<(tab: Tab) => void>();
    /** what the extension logged (background and pages), newest last */
    readonly consoleLines: { where: string; level: string; text: string }[] = [];
    worker?: Context;
    offscreen?: { page: BrowserPage; ctx?: Context; url: string };
    private workerStarts = 0;
    private tabSeq = 0;
    private frameIds = new WeakMap<object, number>();
    private frameSeq = 0;
    private frameDocs = new Map<any, Doc>();
    private framePages = new Map<any, Context>();
    private readonly happy: Browser;
    private readonly files = new Map<string, Buffer>();
    readonly web: WebHandler;

    private constructor(opts: FakeBrowserOptions) {
        this.dist = path.resolve(ROOT, opts.dist ?? "dist-chrome");
        this.manifest = JSON.parse(fs.readFileSync(path.join(this.dist, "manifest.json"), "utf8"));
        this.origin = `chrome-extension://${this.extId}`;
        this.web = opts.web ?? (() => undefined);
        const changed = (area: string, changes: StorageChanges) => later(() => this.emitAll((c) => c.kind !== "userScript", ["storage.onChanged", changes, area], [`storage.${area}.onChanged`, changes]));
        this.storage = { local: new StorageData("local", changed), session: new StorageData("session", changed), sync: new StorageData("sync", changed) };
        this.granted = new Set([...(this.manifest.permissions ?? []), ...(opts.userScripts && opts.userScripts !== "no-permission" ? ["userScripts"] : [])]);
        this.userScriptsToggle = opts.userScripts === "on";
        setListenerErrorHandler((e) => this.reportError(undefined, e));
        this.happy = new Browser({
            console: this.pageConsole() as any,
            settings: {
                enableJavaScriptEvaluation: true,
                enableIframePageLoading: true,
                suppressInsecureJavaScriptEnvironmentWarning: true,
                suppressCodeGenerationFromStringsWarning: true,
                disableComputedStyleRendering: true,
                navigator: { userAgent: CHROME_UA, maxTouchPoints: 0 },
                fetch: {
                    disableSameOriginPolicy: true,
                    interceptor: {
                        beforeAsyncRequest: async ({ request, window }: any) => this.answerAsync(request, window),
                        beforeSyncRequest: ({ request, window }: any) => this.answerSync(request, window),
                    },
                },
                navigation: { beforeContentCallback: (win: any) => this.onWindow(win) },
            },
        });
        owners.set(this.happy, this);
        coverageDist(this.dist);
        opened(this);
    }

    /** starts the browser with the extension installed (its worker runs) */
    static async launch(opts: FakeBrowserOptions = {}): Promise<FakeBrowser> {
        const b = new FakeBrowser(opts);
        b.startWorker();
        await b.settle();
        return b;
    }

    // ---- files and the network ----

    /** a file of the extension (dist-chrome), cached */
    file(p: string): Buffer | undefined {
        const rel = p.replace(/^\/+/, "").split(/[?#]/)[0];
        if (rel === BLANK_PAGE) return Buffer.from("<!doctype html><html><head><title>TangiTweak</title></head><body></body></html>");
        if (!this.files.has(rel)) {
            const abs = path.join(this.dist, rel);
            this.files.set(rel, abs.startsWith(this.dist) && fs.existsSync(abs) && fs.statSync(abs).isFile() ? fs.readFileSync(abs) : (undefined as any));
        }
        return this.files.get(rel);
    }

    /** a request's tab and frame (a navigation's: the frame it loads into, no document yet) */
    private where(win: any, navigation: boolean): Omit<NetRequest, "url" | "method" | "headers" | "type" | "body"> {
        let frame: any;
        try {
            frame = this.frameOf(win);
        } catch {}
        const tab = frame && this.tabOfPage(frame.page);
        if (!tab) return { tabId: -1, frameId: -1, parentFrameId: -1, initiator: this.origin };
        const doc = navigation ? undefined : this.frameDocs.get(frame);
        return {
            tabId: tab.id,
            frameId: this.frameId(frame),
            parentFrameId: frame.parentFrame ? this.frameId(frame.parentFrame) : -1,
            documentId: doc?.documentId,
            initiator: navigation ? undefined : this.originOf(win),
        };
    }

    /** a window's request as the network sees it */
    private netRequestOf(request: any, win: any, sync: boolean, body?: string): NetRequest {
        // a navigation's request comes from the window it loads into, before that window has a document
        const navigation = !sync && !this.committed.has(win) && request.url.split("#")[0] === String(win.location.href).split("#")[0];
        let type: ResourceType = sync ? "script" : "xmlhttprequest";
        if (navigation) {
            let frame: any;
            try {
                frame = this.frameOf(win);
            } catch {}
            type = frame?.parentFrame ? "sub_frame" : "main_frame";
        }
        return { url: request.url, method: request.method, headers: Object.fromEntries(request.headers), body, type, ...this.where(win, navigation) };
    }

    /** an extension file, or undefined for a web URL */
    private extensionFile(url: string): { status: number; headers: Record<string, string>; body: Buffer | null } | undefined {
        if (!url.startsWith(this.origin + "/")) return undefined;
        const p = new URL(url).pathname;
        const f = this.file(p);
        return { status: f ? 200 : 404, headers: { "content-type": MIME[path.extname(p)] ?? "application/octet-stream" }, body: f ?? null };
    }

    /**
     * may `win` load this extension file? The extension's own pages may load any;
     * a web page only what web_accessible_resources lists for its URL (an
     * iframe's navigation: for the page around it)
     */
    private extensionAccess(url: string, win: any, sync: boolean): boolean {
        let from = win;
        const navigation = !sync && !this.committed.has(win) && url.split("#")[0] === String(win.location.href).split("#")[0];
        if (navigation) {
            let frame: any;
            try {
                frame = this.frameOf(win);
            } catch {}
            // a top-level navigation (the test's goto, a typed URL) may open any extension page
            if (!frame?.parentFrame) return true;
            from = frame.parentFrame.window;
        }
        const pageUrl = String(from?.location?.href ?? "");
        if (pageUrl.startsWith(this.origin + "/")) return true;
        // an about:blank or srcdoc frame: its creator's URL
        let matchUrl = pageUrl;
        if (/^about:(blank|srcdoc)/.test(pageUrl)) {
            try {
                matchUrl = this.frameDocs.get(this.frameOf(from))?.matchUrl ?? pageUrl;
            } catch {}
        }
        const path = new URL(url).pathname.replace(/^\//, "");
        const glob = (g: string) => new RegExp("^" + g.replace(/^\//, "").split("*").map(escapeRe).join(".*") + "$");
        return (this.manifest.web_accessible_resources ?? []).some(
            (w: any) => (w.resources ?? []).some((r: string) => glob(r).test(path)) && (w.matches ?? []).some((m: string) => matchesPattern(m, matchUrl))
        );
    }

    private async answerAsync(request: any, win: any): Promise<any> {
        const ext = this.extensionFile(request.url);
        if (ext) {
            // Chrome: net::ERR_BLOCKED_BY_CLIENT
            if (!this.extensionAccess(request.url, win, false)) throw new win.TypeError("Failed to fetch");
            return new win.Response(ext.body ?? "", { status: ext.status, headers: ext.headers });
        }
        if (!/^https?:/.test(request.url)) return undefined;
        const body = request.body ? await request.text().catch(() => undefined) : undefined;
        let res: NetResult;
        try {
            res = await this.network(this.netRequestOf(request, win, false, body), false);
        } catch (e: any) {
            throw new win.TypeError(e?.message ?? "Failed to fetch");
        }
        const out = new win.Response(res.reply.body ?? "", { status: res.reply.status ?? 200, headers: res.reply.headers ?? {} });
        out.url = res.url;
        out.redirected = res.redirected;
        return out;
    }

    private answerSync(request: any, win: any): any {
        const respond = (status: number, headers: Record<string, string>, body: Buffer | null, url = request.url, redirected = false) => ({ status, statusText: status === 200 ? "OK" : "", ok: status >= 200 && status < 300, url, redirected, headers: new win.Headers(headers), body });
        const ext = this.extensionFile(request.url);
        if (ext) return this.extensionAccess(request.url, win, true) ? respond(ext.status, ext.headers, ext.body) : respond(0, {}, null);
        if (!/^https?:/.test(request.url)) return undefined;
        let res: NetResult;
        try {
            res = this.network(this.netRequestOf(request, win, true), true) as NetResult;
        } catch {
            // a blocked script: a network error, as an empty failed load
            return respond(0, {}, null);
        }
        return respond(res.reply.status ?? 200, res.reply.headers ?? {}, Buffer.from(res.reply.body ?? ""), res.url, res.redirected);
    }

    /**
     * A request through the network: webRequest events, the extension's
     * declarativeNetRequest rules (block, redirect, header changes), the web.
     * `sync`: the web must answer without awaiting (a `<script src>` load).
     */
    network(req: NetRequest, sync: true): NetResult;
    network(req: NetRequest, sync: false): Promise<NetResult>;
    network(req: NetRequest, sync: boolean): NetResult | Promise<NetResult> {
        const requestId = String(++this.requestSeq);
        let r = req;
        let redirected = false;
        let d: DnrDecision;
        for (let hops = 0; ; hops++) {
            this.webRequest("onBeforeRequest", r, requestId);
            d = decide([...this.sessionRules, ...this.dynamicRules], { url: r.url, method: r.method, type: r.type, tabId: r.tabId, initiator: r.initiator }, this.origin);
            this.ruleMatches.push({ url: r.url, tabId: r.tabId, decision: d });
            if (d.block) {
                this.webRequest("onErrorOccurred", r, requestId, { error: "net::ERR_BLOCKED_BY_CLIENT" });
                throw new TypeError("Failed to fetch");
            }
            if (d.redirect && d.redirect !== r.url && hops < 10) {
                this.webRequest("onBeforeRedirect", r, requestId, { redirectUrl: d.redirect, statusCode: 307, statusLine: "HTTP/1.1 307 Internal Redirect" });
                r = { ...r, url: d.redirect };
                redirected = true;
                continue;
            }
            break;
        }
        const headers = applyHeaderOps(Object.fromEntries(Object.entries(r.headers).map(([k, v]) => [k.toLowerCase(), v])), d.requestHeaders);
        this.webRequest("onBeforeSendHeaders", r, requestId, { requestHeaders: headers });
        this.webRequest("onSendHeaders", r, requestId, { requestHeaders: headers });
        const web: WebRequest = { url: new URL(r.url), method: r.method, headers, body: r.body, tabId: r.tabId, frameId: r.frameId };
        const done = (reply: WebReply | undefined): NetResult => {
            const got = reply ?? { status: 404, headers: { "content-type": "text/plain" }, body: "not found" };
            const out = { ...got, headers: applyHeaderOps(Object.fromEntries(Object.entries(got.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])), d.responseHeaders) };
            const status = out.status ?? 200;
            const info = { statusCode: status, statusLine: `HTTP/1.1 ${status}`, responseHeaders: out.headers };
            this.webRequest("onHeadersReceived", r, requestId, info);
            this.webRequest("onResponseStarted", r, requestId, info);
            this.webRequest("onCompleted", r, requestId, info);
            return { reply: out, url: r.url, redirected };
        };
        const reply = this.web(web);
        if (sync) {
            if (reply && typeof (reply as any).then === "function") throw new Error(`fake browser: answer ${r.url} without awaiting (a script load is synchronous)`);
            return done(reply as WebReply | undefined);
        }
        return Promise.resolve(reply).then(done);
    }

    /** dispatches a webRequest event to the listeners whose filter takes it (a task later; the worker wakes for it) */
    private webRequest(name: string, r: NetRequest, requestId: string, extra: Record<string, unknown> = {}): void {
        const listening = [...this.contexts].some((c) => c.alive && c.webRequestListeners.get(name)?.length);
        if (!listening && !this.worker?.alive && this.workerHadWebRequest) this.ensureWorker();
        const details: any = {
            requestId,
            url: r.url,
            method: r.method,
            frameId: r.frameId,
            parentFrameId: r.parentFrameId,
            tabId: r.tabId,
            type: r.type,
            timeStamp: Date.now(),
            ...(r.initiator ? { initiator: r.initiator } : {}),
            ...(r.documentId ? { documentId: r.documentId, documentLifecycle: "active" } : {}),
            ...(r.frameId >= 0 ? { frameType: r.frameId === 0 ? "outermost_frame" : "sub_frame" } : {}),
            ...extra,
        };
        const headerList = (h: unknown) => Object.entries((h ?? {}) as Record<string, string>).map(([name, value]) => ({ name, value }));
        later(() => {
            for (const c of [...this.contexts]) {
                if (!c.alive) continue;
                for (const l of c.webRequestListeners.get(name) ?? []) {
                    const f = l.filter ?? {};
                    if (f.urls && !f.urls.some((p: string) => matchesPattern(p, r.url))) continue;
                    if (f.types && !f.types.includes(r.type)) continue;
                    if (f.tabId !== undefined && f.tabId !== r.tabId) continue;
                    const d = { ...details };
                    if (!l.extra.includes("requestHeaders")) delete d.requestHeaders;
                    else d.requestHeaders = headerList(d.requestHeaders);
                    if (!l.extra.includes("responseHeaders")) delete d.responseHeaders;
                    else d.responseHeaders = headerList(d.responseHeaders);
                    if (name === "onBeforeRequest" && l.extra.includes("requestBody") && r.body != null) d.requestBody = { raw: [{ bytes: new TextEncoder().encode(r.body).buffer }] };
                    try {
                        l.fn(c.own(d));
                    } catch (e) {
                        this.reportError(c, e);
                    }
                }
            }
        });
    }

    /** `fetch` for the worker: the extension's files, and the web (through the extension's rules, as tab -1) */
    workerFetch = async (input: any, init?: any): Promise<Response> => {
        const req = new Request(input, init);
        const ext = this.extensionFile(req.url);
        if (ext) {
            if (ext.status === 404) throw new TypeError("Failed to fetch");
            return new Response(ext.body as any, { headers: ext.headers });
        }
        if (!/^https?:/.test(req.url)) throw new TypeError("Failed to fetch");
        const body = req.body ? await req.text() : undefined;
        const res = await this.network({ url: req.url, method: req.method, headers: Object.fromEntries(req.headers), body, type: "xmlhttprequest", tabId: -1, frameId: -1, parentFrameId: -1, initiator: this.origin }, false);
        const out = new Response((res.reply.body ?? "") as any, { status: res.reply.status ?? 200, headers: res.reply.headers ?? {} });
        Object.defineProperty(out, "url", { value: res.url });
        Object.defineProperty(out, "redirected", { value: res.redirected });
        return out;
    };

    // ---- contexts and messaging ----

    reportError(ctx: Context | undefined, error: unknown): void {
        this.errors.push({ where: ctx ? `${ctx.kind} ${ctx.url}` : "listener", error });
    }

    /** dispatch events in every live context `which` picks: `[name, ...args]` per event */
    emitAll(which: (c: Context) => boolean, ...events: [string, ...any[]][]): void {
        for (const c of [...this.contexts]) if (c.alive && which(c)) for (const [name, ...args] of events) c.emit(name, ...args);
    }

    /** the extension's own contexts (worker, pages, offscreen) */
    extensionContexts(): Context[] {
        return [...this.contexts].filter((c) => c.alive && (c.kind === "background" || c.kind === "extension" || c.kind === "offscreen"));
    }

    /** delivers a one-time message to `targets`' `eventName` listeners; resolves with the first response */
    deliver(targets: Context[], eventName: string, message: unknown, sender: chrome.runtime.MessageSender): Promise<{ response?: any; error?: string }> {
        const text = JSON.stringify(message);
        return new Promise((resolve) =>
            later(() => {
                let settled = false;
                let waiting = 0;
                let heard = false;
                const settle = (r: { response?: any; error?: string }) => {
                    if (!settled) (settled = true), resolve(r);
                };
                for (const t of targets) {
                    const ev = t.alive ? t.events.get(eventName) : undefined;
                    if (!ev) continue;
                    for (const fn of [...ev.listeners]) {
                        heard = true;
                        let keep: unknown;
                        try {
                            keep = fn(text === undefined ? undefined : (t.realm ?? globalThis).JSON.parse(text), jsonInto(sender, t.realm), (r: unknown) => later(() => settle({ response: jsonCopy(r) })));
                        } catch (e) {
                            this.reportError(t, e);
                        }
                        if (keep === true) {
                            waiting++;
                            t.onDeath(() => later(() => settle({ error: PORT_CLOSED })));
                        }
                    }
                }
                if (!heard) settle({ error: NO_RECEIVER });
                else if (!waiting) later(() => settle({ error: PORT_CLOSED }));
            })
        );
    }

    /** `chrome.runtime.sendMessage` from `from` */
    sendRuntimeMessage(from: Context, message: unknown): Promise<{ response?: any; error?: string }> {
        this.ensureWorker();
        this.trace(`${from.kind} → runtime`, message);
        return this.deliver(this.extensionContexts().filter((c) => c !== from), "runtime.onMessage", message, from.sender());
    }

    /** FAKE_BROWSER_TRACE=1: messages and connections on the console */
    trace(what: string, message?: unknown): void {
        if (!process.env.FAKE_BROWSER_TRACE) return;
        const m: any = message;
        console.log(`[trace ${(performance.now() | 0).toString().padStart(6)}] ${what} ${m?.type ?? m?.op ?? ""}`.trimEnd());
    }

    /** `chrome.tabs.sendMessage`: the tab's content scripts (one frame, or all) */
    sendTabMessage(from: Context, tabId: number, message: unknown, opts: { frameId?: number; documentId?: string } = {}): Promise<{ response?: any; error?: string }> {
        const targets = [...this.docs]
            .filter((d) => d.alive && d.tab.id === tabId && (opts.frameId === undefined || d.frameId === opts.frameId) && (!opts.documentId || d.documentId === opts.documentId))
            .map((d) => d.isolated)
            .filter((c): c is Context => !!c?.alive);
        this.trace(`${from.kind} → tab ${tabId}${opts.frameId === undefined ? "" : `/${opts.frameId}`} (${targets.length} listening)`, message);
        return this.deliver(targets, "runtime.onMessage", message, from.sender());
    }

    /** `chrome.runtime.connect` from `from`: one end per listening extension context */
    connect(from: Context, name: string): FakePort {
        this.ensureWorker();
        const eventName = from.kind === "userScript" ? "runtime.onUserScriptConnect" : "runtime.onConnect";
        const opener = new FakePort(name, undefined, from);
        const listening = this.extensionContexts().filter((c) => c !== from && c.events.get(eventName)?.hasListeners());
        this.trace(`${from.kind} connect "${name}" (${listening.length} listening)`);
        const ends = listening.map((c) => new FakePort(name, c.own(from.sender()), c));
        link(opener, ends);
        ends.forEach((end, i) => later(() => listening[i].alive && end.connected && listening[i].emit(eventName, end.api)));
        return opener;
    }

    // ---- the service worker ----

    /** a port nothing answers: it disconnects with `error` */
    deadPort(from: Context, name: string, error: string): FakePort {
        const port = new FakePort(name, undefined, from);
        port.peerGone(port, error);
        return port;
    }

    /** work started by an API call that `settle` should wait for (a tab loading) */
    track(p: Promise<unknown>): void {
        const tracked = p.catch((e) => this.reportError(undefined, e)).finally(() => this.pending.delete(tracked));
        this.pending.add(tracked);
    }

    /** the documents an injection targets (`{tabId, frameIds | documentIds | allFrames}`) */
    targetDocs(target: { tabId: number; frameIds?: number[]; documentIds?: string[]; allFrames?: boolean }): Doc[] {
        if (!this.tabs.has(target.tabId)) throw new Error(`No tab with id: ${target.tabId}`);
        const docs = [...this.docs].filter((d) => d.alive && d.tab.id === target.tabId);
        if (target.documentIds) return docs.filter((d) => target.documentIds!.includes(d.documentId));
        if (target.allFrames) return docs;
        const ids = target.frameIds ?? [0];
        return docs.filter((d) => ids.includes(d.frameId));
    }

    createAlarm(name: string, info: { when?: number; delayInMinutes?: number; periodInMinutes?: number }): void {
        this.clearAlarm(name);
        const first = info.when ?? Date.now() + (info.delayInMinutes ?? info.periodInMinutes ?? 0) * 60_000;
        const fire = () => {
            const a = this.alarms.get(name);
            if (!a) return;
            this.ensureWorker();
            this.emitAll((c) => c.kind === "background", ["alarms.onAlarm", this.alarmInfo(name)]);
            if (a.periodInMinutes) {
                a.scheduledTime = Date.now() + a.periodInMinutes * 60_000;
                a.timer = setTimeout(fire, a.periodInMinutes * 60_000).unref();
            } else this.alarms.delete(name);
        };
        this.alarms.set(name, { name, scheduledTime: first, periodInMinutes: info.periodInMinutes, timer: setTimeout(fire, Math.max(0, first - Date.now())).unref() });
    }

    alarmInfo(name: string): chrome.alarms.Alarm | undefined {
        const a = this.alarms.get(name);
        return a && { name: a.name, scheduledTime: a.scheduledTime, ...(a.periodInMinutes ? { periodInMinutes: a.periodInMinutes } : {}) };
    }

    clearAlarm(name: string): boolean {
        const a = this.alarms.get(name);
        if (a) clearTimeout(a.timer);
        return this.alarms.delete(name);
    }

    /** fires an alarm now (as if its time came) */
    fireAlarm(name: string): void {
        const a = this.alarms.get(name);
        if (!a) throw new Error(`no alarm ${name}`);
        clearTimeout(a.timer);
        a.timer = setTimeout(() => {}, 0);
        this.ensureWorker();
        this.emitAll((c) => c.kind === "background", ["alarms.onAlarm", this.alarmInfo(name)]);
        if (!a.periodInMinutes) this.alarms.delete(name);
    }

    /** chrome.runtime.reload(): the extension's pages close, its worker restarts; tabs stay (their content scripts are orphaned) */
    async reloadExtension(): Promise<void> {
        this.stopWorker();
        for (const c of this.extensionContexts()) c.destroy();
        for (const d of this.docs) d.orphan();
        if (this.offscreen) {
            const o = this.offscreen;
            this.offscreen = undefined;
            await o.page.close().catch(() => {});
        }
        this.userScripts.clear();
        this.worldConfigs.clear();
        this.sessionRules.splice(0);
        this.storage.session.data.clear();
        this.startWorker();
    }

    ensureWorker(): Context {
        if (!this.worker?.alive) this.startWorker();
        return this.worker!;
    }

    /** runs background.js in a fresh worker context (Chrome starting the service worker) */
    startWorker(): Context {
        this.trace("worker starts");
        const file = this.manifest.background.service_worker as string;
        const ctx = new Context(this, "background", { url: () => `${this.origin}/${file}` });
        this.contexts.add(ctx);
        this.worker = ctx;
        ctx.chrome = makeChrome(this, ctx);
        const g = this.workerGlobals(ctx);
        ctx.global = vm.createContext(g);
        try {
            script(this.file(file)!.toString("utf8"), `${this.origin}/${file}#ttw-bg`).runInContext(ctx.global);
        } catch (e) {
            this.reportError(ctx, e);
        }
        if (this.workerStarts++ === 0) later(() => ctx.emit("runtime.onInstalled", { reason: "install" }));
        return ctx;
    }

    /** stops the worker (Chrome reaping an idle one): its ports disconnect, its timers stop, its memory is gone */
    stopWorker(): void {
        this.trace("worker stops");
        void coverageSnapshot();
        this.worker?.destroy();
        this.worker = undefined;
    }

    private workerGlobals(ctx: Context): Record<string, unknown> {
        const self = new EventTarget();
        const track = (h: any) => (ctx.timers.add(h), h);
        const guard =
            (fn: any) =>
            (...a: any[]) => {
                if (!ctx.alive) return;
                try {
                    return fn(...a);
                } catch (e) {
                    this.reportError(ctx, e);
                }
            };
        const g: Record<string, unknown> = {
            chrome: ctx.chrome,
            console: this.contextConsole("worker"),
            setTimeout: (fn: any, ms?: number, ...a: any[]) => track(setTimeout(guard(fn), ms, ...a)),
            clearTimeout: (h: any) => (ctx.timers.delete(h), clearTimeout(h)),
            setInterval: (fn: any, ms?: number, ...a: any[]) => track(setInterval(guard(fn), ms, ...a)),
            clearInterval: (h: any) => (ctx.timers.delete(h), clearInterval(h)),
            queueMicrotask: (fn: any) => queueMicrotask(guard(fn)),
            structuredClone,
            TextEncoder,
            TextDecoder,
            URL: ChromeURL,
            URLSearchParams,
            URLPattern: (globalThis as any).URLPattern,
            crypto: webcrypto,
            fetch: this.workerFetch,
            Request,
            Response,
            Headers,
            FormData,
            Blob,
            File,
            AbortController,
            AbortSignal,
            Event,
            EventTarget,
            CustomEvent: (globalThis as any).CustomEvent,
            MessageChannel: FakeMessageChannel,
            DOMException,
            ReadableStream,
            WritableStream,
            TransformStream,
            CompressionStream,
            DecompressionStream,
            performance,
            atob,
            btoa,
            indexedDB: idbInRealm(this.idb, () => realmOf(ctx.global)),
            IDBKeyRange,
            navigator: { userAgent: CHROME_UA, platform: "MacIntel", language: "en-US", languages: ["en-US"], hardwareConcurrency: 8, onLine: true, storage: this.storageManager() },
            location: new ChromeURL(ctx.url),
            addEventListener: self.addEventListener.bind(self),
            removeEventListener: self.removeEventListener.bind(self),
            dispatchEvent: self.dispatchEvent.bind(self),
            registration: { scope: this.origin + "/", active: {} },
            clients: { matchAll: async () => [], claim: async () => {} },
            skipWaiting: async () => {},
        };
        g.self = g;
        return g;
    }

    /** navigator.storage for the extension's worker and pages */
    private storageManager(): unknown {
        return { estimate: async () => ({ usage: 0, quota: 1e10 }), persisted: async () => true, persist: async () => true, getDirectory: async () => this.fs.rootHandle() };
    }

    // ---- pages ----

    private frameOf(win: any): any {
        return new WindowBrowserContext(win).getBrowserFrame();
    }

    private frameId(frame: any): number {
        if (!frame.parentFrame) return 0;
        let id = this.frameIds.get(frame);
        if (!id) this.frameIds.set(frame, (id = ++this.frameSeq));
        return id;
    }

    private tabOfPage(page: any): Tab | undefined {
        for (const t of this.tabs.values()) if (t.page === page) return t;
        return undefined;
    }

    /** runs `code` in `win`'s own world; returns its value */
    runIn(win: any, code: string, filename: string): any {
        return script(code, `${filename}#ttw${windowId(win)}`).runInContext(win);
    }

    /**
     * a world over `doc`'s DOM with its own globals (an isolated world or a
     * user script world): `window` is its own global, as in Chrome, so what
     * the page sets on its window isn't seen here (nor the other way)
     */
    private world(doc: Doc, ctx: Context): any {
        const win = doc.win;
        const sb: any = {};
        let inner: any;
        /** the page's window seen from here is this world's own */
        const mine = (v: unknown) => (v === win ? inner : v);
        // message listeners: an event from this window has this world's window as its source
        const wrapped = new WeakMap<object, (e: any) => void>();
        // and its data made in this world's realm (one copy per event)
        const copies = new WeakMap<object, unknown>();
        const dataOf = (e: any) => {
            if (!copies.has(e)) copies.set(e, cloneInto(e.data, realmOf(sb)));
            return copies.get(e);
        };
        const wrap = (type: string, fn: any) => {
            if (type !== "message" || !fn) return fn;
            let w = wrapped.get(fn);
            if (!w) {
                const call = typeof fn === "function" ? fn : (e: any) => fn.handleEvent(e);
                wrapped.set(fn, (w = (e: any) => call(Object.create(e, { source: { value: e?.source === win ? inner : e?.source }, data: { value: dataOf(e) } }))));
            }
            return w;
        };
        const listen = {
            addEventListener: (type: string, fn: any, o?: unknown) => win.addEventListener(type, wrap(type, fn), o),
            removeEventListener: (type: string, fn: any, o?: unknown) => win.removeEventListener(type, (fn && wrapped.get(fn)) ?? fn, o),
        };
        for (const k of doc.names) {
            if (JS_GLOBALS.has(k) || k === "chrome" || k === "browser") continue;
            const pristine = k in listen ? listen[k as keyof typeof listen] : doc.pristine.has(k) ? doc.pristine.get(k) : undefined;
            const self = k === "window" || k === "self" || k === "frames" || k === "globalThis";
            Object.defineProperty(sb, k, {
                configurable: true,
                enumerable: true,
                get: () => (self ? inner : pristine !== undefined ? pristine : mine(win[k])),
                set: (v) => Object.defineProperty(sb, k, { value: v, writable: true, configurable: true, enumerable: true }),
            });
        }
        for (const k of ["window", "self", "frames"]) Object.defineProperty(sb, k, { configurable: true, enumerable: true, get: () => inner });
        sb.chrome = ctx.chrome;
        sb.console = this.contextConsole(`${ctx.kind} ${doc.url}`);
        vm.createContext(sb);
        inner = vm.runInContext("globalThis", sb);
        return sb;
    }

    /** runs `code` in one of `doc`'s worlds ("MAIN", the content scripts', or a user script world) */
    runInWorld(doc: Doc, world: "MAIN" | "ISOLATED" | "USER_SCRIPT", code: string, file: string, worldId = ""): any {
        try {
            if (world === "MAIN") return this.runIn(doc.win, code, `${file}`);
            const ctx = world === "ISOLATED" ? this.isolatedOf(doc) : this.userScriptWorld(doc, worldId);
            return script(code, `${file}#ttw${windowId(doc.win)}`).runInContext(ctx.global);
        } catch (e) {
            this.reportError(undefined, e);
            return undefined;
        }
    }

    private isolatedOf(doc: Doc): Context {
        if (!doc.isolated) {
            const ctx = new Context(this, "content", { url: () => doc.url, doc });
            this.contexts.add(ctx);
            ctx.chrome = makeChrome(this, ctx);
            ctx.global = this.world(doc, ctx);
            doc.isolated = ctx;
        }
        return doc.isolated;
    }

    private userScriptWorld(doc: Doc, worldId: string): Context {
        let ctx = doc.worlds.get(worldId);
        if (!ctx) {
            ctx = new Context(this, "userScript", { url: () => doc.url, doc, worldId });
            this.contexts.add(ctx);
            ctx.chrome = makeChrome(this, ctx);
            ctx.global = this.world(doc, ctx);
            doc.worlds.set(worldId, ctx);
        }
        return ctx;
    }

    private isSandboxPage(url: string): boolean {
        const p = new URL(url).pathname.replace(/^\//, "");
        return (this.manifest.sandbox?.pages ?? []).includes(p);
    }

    private originOf = (win: any): string => {
        const href = win?.location?.href ?? "";
        if (href.startsWith(this.origin + "/") && this.isSandboxPage(href)) return "null";
        // about:blank and srcdoc documents have their creator's origin
        if (/^about:(blank|srcdoc)/.test(href)) {
            let parent: any;
            try {
                parent = this.frameOf(win)?.parentFrame?.window;
            } catch {}
            if (parent && parent !== win) return this.originOf(parent);
        }
        return win?.location?.origin ?? "null";
    };

    /** a new document in a frame (navigation.beforeContentCallback): Chrome's document_start */
    onWindow(win: any): void {
        windowId(win);
        this.committed.add(win);
        installPostMessage(win, callerWindow, this.originOf);
        win.MessageChannel = FakeMessageChannel;
        // web APIs Chrome has and happy-dom doesn't
        if (!win.URLPattern) win.URLPattern = (globalThis as any).URLPattern;
        win.addEventListener("error", (e: any) => this.errors.push({ where: `page ${win.location.href}`, error: e.error ?? e.message }));
        const frame = this.frameOf(win);
        // happy-dom takes `top`/`parent` before it makes the new window: a navigated top frame's would be the old one.
        // Another origin's window is seen through its cross-origin view (its document isn't reachable)
        const view = (w: any) => (w === win || this.originOf(w) === this.originOf(win) ? w : viewOf(w));
        win[PropertySymbol.parent] = frame.parentFrame ? view(frame.parentFrame.window) : win;
        win[PropertySymbol.top] = frame.parentFrame ? view(frame.page.mainFrame.window) : win;
        this.frameDocs.get(frame)?.destroy();
        this.frameDocs.delete(frame);
        this.framePages.get(frame)?.destroy();
        this.framePages.delete(frame);
        const url: string = win.location.href;
        const tabOfFrame = this.tabOfPage(frame.page);
        if (tabOfFrame) this.tabWindow(win, tabOfFrame);
        if (url.startsWith(this.origin + "/")) return this.extensionPage(win, frame);
        const tab = tabOfFrame;
        // about:blank and srcdoc frames match by their parent's URL (match_about_blank, match_origin_as_fallback)
        const parentDoc = frame.parentFrame ? this.frameDocs.get(frame.parentFrame) : undefined;
        const local = /^about:(blank|srcdoc)/.test(url);
        const matchUrl = local ? parentDoc?.matchUrl : url;
        if (!tab || !matchUrl || !/^https?:/.test(matchUrl)) return;
        const frameId = this.frameId(frame);
        const doc = new Doc(tab, frameId, frame.parentFrame ? this.frameId(frame.parentFrame) : -1, win);
        doc.local = local;
        doc.parentUrl = local ? matchUrl : undefined;
        doc.names = namesOf(win);
        for (const k of doc.names) {
            if (JS_GLOBALS.has(k) || !/^[a-z]/.test(k)) continue;
            const v = win[k];
            if (typeof v === "function") doc.pristine.set(k, v.bind(win));
        }
        this.docs.add(doc);
        this.frameDocs.set(frame, doc);
        const nav = { tabId: tab.id, frameId, parentFrameId: doc.parentFrameId, url, documentId: doc.documentId, timeStamp: Date.now(), documentLifecycle: "active", frameType: frameId ? "sub_frame" : "outermost_frame" };
        this.emitAll((c) => c.kind === "background", ["webNavigation.onBeforeNavigate", nav], ["webNavigation.onCommitted", { ...nav, transitionType: "link", transitionQualifiers: [] }]);
        if (frameId === 0) {
            tab.status = "loading";
            this.emitAll((c) => c.kind === "background" || c.kind === "extension", ["tabs.onUpdated", tab.id, { status: "loading", url }, tab.info()]);
        }
        for (const code of tab.initScripts) this.runInWorld(doc, "MAIN", code, "init-script");
        this.inject(doc, "document_start");
        win.document.addEventListener("DOMContentLoaded", () => {
            if (!doc.alive) return;
            this.emitAll((c) => c.kind === "background", ["webNavigation.onDOMContentLoaded", nav]);
            this.inject(doc, "document_end");
        });
        win.addEventListener("load", () => {
            if (!doc.alive) return;
            this.inject(doc, "document_idle");
            this.emitAll((c) => c.kind === "background", ["webNavigation.onCompleted", nav]);
            if (frameId === 0) {
                tab.status = "complete";
                this.emitAll((c) => c.kind === "background" || c.kind === "extension", ["tabs.onUpdated", tab.id, { status: "complete" }, tab.info()]);
            }
        });
    }

    private extensionPage(win: any, frame: any): void {
        if (this.isSandboxPage(win.location.href)) return;
        const isOffscreen = this.offscreen?.page === frame.page && !frame.parentFrame;
        const tab = this.tabOfPage(frame.page);
        const ctx = new Context(this, isOffscreen ? "offscreen" : "extension", { url: () => win.location.href, tab: () => tab, win });
        this.contexts.add(ctx);
        ctx.chrome = makeChrome(this, ctx);
        ctx.global = win;
        win.chrome = ctx.chrome;
        win.indexedDB = idbInRealm(this.idb, () => realmOf(win));
        win.IDBKeyRange = IDBKeyRange;
        Object.defineProperty(win.navigator, "storage", { configurable: true, value: this.storageManager() });
        win.FileSystemObserver = observerClass(this.fs);
        if (isOffscreen) this.offscreen!.ctx = ctx;
        this.framePages.set(frame, ctx);
    }

    /** a tab's document: hidden unless its tab is the active one; its dialogs go to the tab's handler */
    private tabWindow(win: any, tab: Tab): void {
        const doc = win.document;
        Object.defineProperty(doc, "hidden", { configurable: true, get: () => !tab.active });
        Object.defineProperty(doc, "visibilityState", { configurable: true, get: () => (tab.active ? "visible" : "hidden") });
        const ask = (type: "alert" | "confirm" | "prompt", dflt: unknown) => (message?: unknown, defaultValue?: string) => {
            const answer = tab.onDialog?.({ type, message: String(message ?? ""), defaultValue });
            return answer === undefined ? dflt : answer;
        };
        win.alert = ask("alert", undefined);
        win.confirm = ask("confirm", false);
        win.prompt = ask("prompt", null);
    }

    /** the manifest's content scripts and the registered user scripts that match `doc`, for one `runAt` */
    private inject(doc: Doc, runAt: "document_start" | "document_end" | "document_idle"): void {
        const top = doc.frameId === 0;
        for (const cs of this.manifest.content_scripts ?? []) {
            if ((cs.run_at ?? "document_idle") !== runAt || (!top && !cs.all_frames) || !matchesScript({ matches: cs.matches, excludeMatches: cs.exclude_matches }, doc.matchUrl)) continue;
            if (doc.local && !cs.match_about_blank && !cs.match_origin_as_fallback) continue;
            for (const f of cs.js ?? []) this.runInWorld(doc, cs.world === "MAIN" ? "MAIN" : "ISOLATED", this.file(f)!.toString("utf8"), `${this.origin}/${f}`);
        }
        if (!this.userScriptsOn()) return;
        for (const us of this.userScripts.values()) {
            if ((us.runAt ?? "document_idle") !== runAt || (!top && !us.allFrames) || !matchesScript(us, doc.matchUrl)) continue;
            this.runUserScript(doc, us.world ?? "USER_SCRIPT", us.js, us.worldId ?? "", us.id);
        }
    }

    /** runs user script sources (`{code}` / `{file}`) in one of `doc`'s worlds; the last one's value */
    runUserScript(doc: Doc, world: "MAIN" | "USER_SCRIPT", js: { code?: string; file?: string }[], worldId: string, label: string): any {
        let result: any;
        for (const [i, src] of js.entries()) {
            const code = src.code ?? this.file(src.file!)?.toString("utf8") ?? "";
            result = this.runInWorld(doc, world, code, src.file ? `${this.origin}/${src.file}` : `userscript:${label}/${i}`, worldId);
        }
        return result;
    }

    userScriptsOn(): boolean {
        return this.granted.has("userScripts") && this.userScriptsToggle;
    }

    /** the user grants the userScripts permission and turns the extension's "Allow User Scripts" on */
    grantUserScripts(): void {
        const had = this.granted.has("userScripts");
        this.granted.add("userScripts");
        this.userScriptsToggle = true;
        if (!had) this.emitAll((c) => c.kind === "background" || c.kind === "extension", ["permissions.onAdded", { permissions: ["userScripts"], origins: [] }]);
    }

    /** a new tab at `url`, loaded (its content scripts ran) */
    async openTab(url: string, opts: { active?: boolean } = {}): Promise<Tab> {
        const tab = this.createTab(opts.active ?? true);
        await tab.page.goto(url);
        await this.settle();
        return tab;
    }

    /** the browser windows (each has its own active tab, on screen) and the focused one */
    readonly windows = new Set<number>([1]);
    focusedWindow = 1;

    /** a new window (chrome.windows.create): its id */
    createWindow(focused: boolean): number {
        const id = Math.max(...this.windows) + 1;
        this.windows.add(id);
        if (focused) this.focusedWindow = id;
        return id;
    }

    createTab(active: boolean, windowId = this.focusedWindow): Tab {
        const page = this.happy.newPage();
        const tab = new Tab(this, ++this.tabSeq, page);
        tab.windowId = windowId;
        tab.active = false;
        this.tabs.set(tab.id, tab);
        this.emitAll((c) => c.kind === "background" || c.kind === "extension", ["tabs.onCreated", tab.info()]);
        if (active) this.activate(tab.id);
        for (const fn of this.tabCreated) fn(tab);
        return tab;
    }

    /** makes `tabId` its window's active tab (the user switching to it): the one before it gets hidden */
    activate(tabId: number): void {
        const tab = this.tabs.get(tabId);
        if (!tab || tab.active) return;
        const peers = [...this.tabs.values()].filter((t) => t.windowId === tab.windowId);
        const changed = peers.filter((t) => t.active !== (t === tab));
        for (const t of peers) t.active = t === tab;
        for (const t of changed) for (const f of allFrames(t.page.mainFrame)) f.window?.document?.dispatchEvent(new f.window.Event("visibilitychange"));
        this.emitAll((c) => c.kind === "background" || c.kind === "extension", ["tabs.onActivated", { tabId, windowId: tab.windowId }]);
    }

    async closeTab(tabId: number): Promise<void> {
        const tab = this.tabs.get(tabId);
        if (!tab) return;
        await coverageSnapshot();
        for (const d of tab.docs) {
            d.destroy();
            this.docs.delete(d);
        }
        for (const [frame, ctx] of this.framePages) if (frame.page === tab.page) ctx.destroy(), this.framePages.delete(frame);
        this.tabs.delete(tabId);
        await tab.page.close();
        this.emitAll((c) => c.kind === "background" || c.kind === "extension", ["tabs.onRemoved", tabId, { windowId: tab.windowId, isWindowClosing: false }]);
        const next = [...this.tabs.values()].filter((t) => t.windowId === tab.windowId).pop();
        if (tab.active && next) this.activate(next.id);
        if (!next && tab.windowId !== 1) {
            this.windows.delete(tab.windowId);
            if (this.focusedWindow === tab.windowId) this.focusedWindow = 1;
        }
    }

    /** opens the offscreen document (chrome.offscreen.createDocument) */
    async openOffscreen(url: string): Promise<void> {
        if (this.offscreen) throw new Error("Only a single offscreen document may be created.");
        const page = this.happy.newPage();
        this.offscreen = { page, url };
        await page.goto(new URL(url, this.origin + "/").href);
    }

    async closeOffscreen(): Promise<void> {
        const o = this.offscreen;
        if (!o) throw new Error("No current offscreen document.");
        this.offscreen = undefined;
        for (const [frame, ctx] of this.framePages) if (frame.page === o.page) ctx.destroy(), this.framePages.delete(frame);
        await o.page.close();
    }

    /**
     * the toolbar popup (action.default_popup): an extension page that isn't a
     * tab, so "the active tab" is still the page under it. `close()` it like a
     * user clicking away.
     */
    async openPopup(): Promise<{ window: any; document: any; close(): Promise<void> }> {
        const page = this.happy.newPage();
        await page.goto(`${this.origin}/${this.manifest.action?.default_popup ?? "popup.html"}`);
        await this.loaded(page.mainFrame.window);
        return {
            get window() {
                return page.mainFrame.window;
            },
            get document() {
                return page.mainFrame.document;
            },
            close: async () => {
                for (const [frame, ctx] of this.framePages) if (frame.page === page) ctx.destroy(), this.framePages.delete(frame);
                await page.close();
            },
        };
    }

    /**
     * a context like an extension page (the Editor, the popup) without a
     * window: `send` messages the worker as that page would
     */
    extensionClient(page = "editor.html"): { ctx: Context; chrome: any; send: (msg: unknown) => Promise<any>; close: () => void } {
        const ctx = new Context(this, "extension", { url: () => `${this.origin}/${page}` });
        this.contexts.add(ctx);
        ctx.chrome = makeChrome(this, ctx);
        const send = (msg: unknown) =>
            this.sendRuntimeMessage(ctx, msg).then((r) => {
                if (r.error) throw new Error(r.error);
                return r.response;
            });
        return { ctx, chrome: ctx.chrome, send, close: () => ctx.destroy() };
    }

    /** waits until tabs have loaded and the messages in flight are delivered (not for page timers) */
    async settle(): Promise<void> {
        for (let i = 0; i < 3; i++) {
            await new Promise((r) => setImmediate(r));
            await Promise.all([...this.pending]);
            await Promise.all([...this.tabs.values()].map((t) => this.loaded(t.window)));
        }
    }

    /** `win`'s load event (its readyState "complete") */
    private loaded(win: any, ms = 10_000): Promise<void> {
        if (!win?.document || win.document.readyState === "complete") return Promise.resolve();
        return new Promise((resolve) => {
            const t = setTimeout(resolve, ms);
            win.addEventListener("load", () => (clearTimeout(t), resolve()), { once: true });
        });
    }

    private contextConsole(where: string): Console {
        const out = Object.create(console);
        for (const level of ["log", "info", "warn", "error", "debug"]) {
            out[level] = (...args: unknown[]) => {
                const text = args.map((a) => (typeof a === "string" ? a : a instanceof Error ? a.stack ?? a.message : safeJson(a))).join(" ");
                this.consoleLines.push({ where, level, text });
                if (process.env.FAKE_BROWSER_CONSOLE) console.log(`[${where}] ${level}: ${text}`);
            };
        }
        return out;
    }

    private pageConsole(): Console {
        return this.contextConsole("page");
    }

    async close(): Promise<void> {
        await coverageSnapshot();
        coverageWrite();
        for (const c of [...this.contexts]) c.destroy();
        for (const d of this.docs) d.destroy();
        for (const a of this.alarms.values()) clearTimeout(a.timer);
        await this.happy.close().catch(() => {});
        closeChannels();
        closed(this);
    }
}

function safeJson(v: unknown): string {
    try {
        return JSON.stringify(v) ?? String(v);
    } catch {
        return String(v);
    }
}

/** a happy-dom frame and its descendants */
export function allFrames(frame: any): any[] {
    return [frame, ...frame.childFrames.flatMap((f: any) => allFrames(f))];
}

/** an empty extension page (`chrome-extension://<id>/__blank.html`): a stand-in Editor tab for messaging */
export const BLANK_PAGE = "__blank.html";

const escapeRe = (s: string): string => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");

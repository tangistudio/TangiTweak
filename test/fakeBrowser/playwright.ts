/**
 * The part of Playwright's API the browser e2e check blocks use
 * (test/overlayE2e.ts and friends), over the fake browser: the same checks
 * run in the browser e2e suites and in Vitest.
 *
 * Pages are tabs; `evaluate(fn, arg)` runs `fn`'s source in the page's own
 * world (or a frame's) and JSON-copies the result, as Playwright does. No
 * layout: `mouse` and `boundingBox()` throw (those checks stay in the
 * browser suites).
 */
import vm from "node:vm";
import { PropertySymbol } from "happy-dom";
import { BLANK_PAGE, allFrames, type FakeBrowser, type Tab } from "./browser";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const codeOf = (fn: unknown, arg: unknown): string => (typeof fn === "function" ? `(${fn.toString()})(${arg === undefined ? "undefined" : JSON.stringify(arg)})` : String(fn));

/** Playwright's result: a JSON copy (undefined stays undefined) */
const out = (v: unknown): any => (v === undefined ? undefined : JSON.parse(JSON.stringify(v) ?? "null"));

class TimeoutError extends Error {
    name = "TimeoutError";
}

async function poll<T>(read: () => Promise<T> | T, ok: (v: T) => boolean, timeout: number, what: string): Promise<T> {
    const end = Date.now() + timeout;
    for (;;) {
        const v = await read();
        if (ok(v)) return v;
        if (Date.now() > end) throw new TimeoutError(`${what}: Timeout ${timeout}ms exceeded.`);
        await sleep(20);
    }
}

/**
 * Playwright's selectors as the check blocks use them: CSS, `text=…` (the
 * innermost elements whose text has it) and `a >> b` (b inside a)
 */
export function queryAll(doc: any, selector: string): any[] {
    let roots: any[] = doc ? [doc] : [];
    for (const raw of selector.split(">>").map((p) => p.trim())) {
        const out: any[] = [];
        for (const root of roots) {
            if (raw.startsWith("text=")) {
                const want = raw.slice(5).replace(/^(["'])(.*)\1$/, "$2");
                const has = (el: any) => (el.textContent ?? "").includes(want);
                for (const el of root.querySelectorAll("*")) if (has(el) && ![...el.children].some(has)) out.push(el);
            } else out.push(...root.querySelectorAll(raw));
        }
        roots = [...new Set(out)];
    }
    return roots;
}

const NO_LAYOUT = "the fake browser has no layout: this check needs the browser e2e suites";

/** a frame (the page's main frame, an iframe, an overlay frame) */
class FakeFrame {
    pageRef: FakePage;
    constructor(
        readonly b: FakeBrowser,
        private readonly current: () => any,
        page?: FakePage
    ) {
        this.pageRef = page ?? (this as unknown as FakePage);
    }

    /** the happy-dom frame (a page's top frame gets a new window per navigation, the frame stays) */
    get frame(): any {
        return this.current();
    }

    get window(): any {
        return this.frame.window;
    }
    get document(): any {
        return this.frame.window?.document;
    }
    url(): string {
        return this.frame.url;
    }
    name(): string {
        return this.frame.window?.name ?? "";
    }
    page(): FakePage {
        return this.pageRef;
    }
    parentFrame(): FakeFrame | null {
        return this.frame.parentFrame ? this.pageRef.frameOf(this.frame.parentFrame) : null;
    }
    childFrames(): FakeFrame[] {
        return this.frame.childFrames.map((f: any) => this.pageRef.frameOf(f));
    }
    isDetached(): boolean {
        return !this.frame.window || this.frame.window.closed;
    }

    /** the <iframe> this frame is in (searched through shadow roots, closed ones too) */
    async frameElement(): Promise<{ evaluate(fn: (el: any, arg: any) => unknown, arg?: unknown): Promise<any> }> {
        const parent = this.frame.parentFrame;
        const win = this.window;
        const find = (root: any): any => {
            for (const el of root?.querySelectorAll?.("*") ?? []) {
                if (el.nodeName === "IFRAME" && el.contentWindow === win) return el;
                const inner = find(el.shadowRoot ?? el[PropertySymbol.shadowRoot]);
                if (inner) return inner;
            }
            return null;
        };
        const el = parent ? find(parent.window.document) : null;
        if (!el) throw new Error("frameElement: the frame isn't in an iframe");
        return { evaluate: async (fn, arg) => out(await fn(el, arg)) };
    }

    async waitForLoadState(_state?: string, opts: { timeout?: number } = {}): Promise<void> {
        await poll(() => this.document?.readyState, (s) => s === "complete", opts.timeout ?? 30_000, "waitForLoadState");
    }

    async evaluate(fn: unknown, arg?: unknown): Promise<any> {
        if (this.isDetached()) throw new Error("frame.evaluate: Frame was detached");
        this.b.trace(`evaluate in ${this.url()}: ${String(fn).replace(/\s+/g, " ").slice(0, 70)}`);
        try {
            return out(await this.b.runIn(this.window, codeOf(fn, arg), "evaluate"));
        } catch (e: any) {
            throw new Error(`evaluate: ${e?.name ?? "Error"}: ${e?.message ?? e}`);
        }
    }

    async waitForFunction(fn: unknown, arg?: unknown, opts: { timeout?: number } = {}): Promise<{ jsonValue(): Promise<any> }> {
        const v = await poll(() => this.evaluate(fn, arg).catch(() => undefined), (v) => !!v, opts.timeout ?? 30_000, "waitForFunction");
        return { jsonValue: async () => v };
    }

    async waitForSelector(sel: string, opts: { timeout?: number; state?: "attached" | "visible" | "hidden" | "detached" } = {}): Promise<FakeLocator | null> {
        const gone = opts.state === "hidden" || opts.state === "detached";
        await poll(() => queryAll(this.document, sel).length > 0, (has) => has !== gone, opts.timeout ?? 30_000, `waitForSelector ${sel}`);
        return gone ? null : this.locator(sel);
    }

    async waitForTimeout(ms: number): Promise<void> {
        await sleep(ms);
    }

    locator(sel: string): FakeLocator {
        return new FakeLocator(this, sel, -1);
    }

    async click(sel: string, opts: { timeout?: number } = {}): Promise<void> {
        await this.locator(sel).click(opts);
    }

    async focus(sel: string, opts: { timeout?: number } = {}): Promise<void> {
        await this.locator(sel).focus(opts);
    }

    async textContent(sel: string): Promise<string | null> {
        return queryAll(this.document, sel)[0]?.textContent ?? null;
    }

    async title(): Promise<string> {
        return this.document?.title ?? "";
    }

    async content(): Promise<string> {
        return this.document?.documentElement?.outerHTML ?? "";
    }
}

class FakeLocator {
    constructor(
        readonly frame: FakeFrame,
        readonly sel: string,
        readonly index: number
    ) {}
    private all(): any[] {
        return queryAll(this.frame.document, this.sel);
    }
    private el(): any {
        const all = this.all();
        return this.index < 0 ? all[0] : all[this.index];
    }
    first(): FakeLocator {
        return new FakeLocator(this.frame, this.sel, 0);
    }
    nth(i: number): FakeLocator {
        return new FakeLocator(this.frame, this.sel, i);
    }
    last(): FakeLocator {
        return new FakeLocator(this.frame, this.sel, Math.max(0, this.all().length - 1));
    }
    async count(): Promise<number> {
        return this.all().length;
    }
    async waitFor(opts: { timeout?: number; state?: string } = {}): Promise<void> {
        const gone = opts.state === "hidden" || opts.state === "detached";
        await poll(() => !!this.el(), (has) => has !== gone, opts.timeout ?? 30_000, `locator(${this.sel}).waitFor`);
    }
    async click(opts: { timeout?: number } = {}): Promise<void> {
        await this.waitFor({ timeout: opts.timeout ?? 30_000 });
        this.el().click();
    }
    async focus(opts: { timeout?: number } = {}): Promise<void> {
        await this.waitFor({ timeout: opts.timeout ?? 30_000 });
        this.el().focus();
        // the focused frame takes the keys (Playwright's keyboard types into it)
        this.frame.page().focusedFrame = this.frame;
    }
    async textContent(): Promise<string | null> {
        return this.el()?.textContent ?? null;
    }
    async innerText(): Promise<string> {
        return this.el()?.textContent ?? "";
    }
    async getAttribute(name: string): Promise<string | null> {
        return this.el()?.getAttribute(name) ?? null;
    }
    async isVisible(): Promise<boolean> {
        const el = this.el();
        return !!el && el.isConnected && !el.closest("[hidden]");
    }
    async evaluate(fn: (el: any, arg: any) => unknown, arg?: unknown): Promise<any> {
        const el = this.el();
        if (!el) throw new Error(`locator(${this.sel}): no element`);
        return out(await fn(el, arg));
    }
    async boundingBox(): Promise<never> {
        throw new Error(NO_LAYOUT);
    }
    async hover(): Promise<never> {
        throw new Error(NO_LAYOUT);
    }
    async fill(value: string): Promise<void> {
        await this.waitFor();
        const el = this.el();
        el.value = value;
        el.dispatchEvent(new this.frame.window.Event("input", { bubbles: true }));
        el.dispatchEvent(new this.frame.window.Event("change", { bubbles: true }));
    }
}

/** the user's input (Playwright's): happy-dom has no isTrusted, so a page's own events read as untrusted */
function trusted<E extends object>(e: E): E {
    Object.defineProperty(e, "isTrusted", { value: true });
    return e;
}

/** Playwright's key names that aren't the key itself: code → key */
const KEYS: Record<string, string> = { Quote: "'", Comma: ",", Period: ".", Slash: "/", Semicolon: ";", BracketLeft: "[", BracketRight: "]", Backquote: "`", Minus: "-", Equal: "=", Backslash: "\\", Space: " " };
const MODIFIER_CODES: Record<string, string> = { Alt: "AltLeft", Control: "ControlLeft", Meta: "MetaLeft", Shift: "ShiftLeft" };

/** "Alt+Shift+K" → a key and its modifiers */
function parseKeys(combo: string): { key: string; mods: Set<string> } {
    const parts = combo.split("+");
    const key = parts.pop() || "+";
    return { key, mods: new Set(parts.map((m) => (m === "ControlOrMeta" ? "Meta" : m))) };
}

function keyInit(name: string, mods: Set<string>): Record<string, unknown> {
    // a code name (KeyJ, Digit1, Quote) or the key itself (j, 1, ')
    const key = /^Key[A-Z]$/.test(name) ? name.slice(3) : /^Digit[0-9]$/.test(name) ? name.slice(5) : (KEYS[name] ?? name);
    const letter = /^[a-z]$/i.test(key);
    const digit = /^[0-9]$/.test(key);
    const code = letter ? `Key${key.toUpperCase()}` : digit ? `Digit${key}` : (MODIFIER_CODES[key] ?? (Object.keys(KEYS).find((k) => KEYS[k] === key) || key));
    const shift = mods.has("Shift");
    return {
        key: letter ? (shift ? key.toUpperCase() : key.toLowerCase()) : key,
        code,
        altKey: mods.has("Alt"),
        ctrlKey: mods.has("Control"),
        metaKey: mods.has("Meta"),
        shiftKey: shift,
        bubbles: true,
        cancelable: true,
        composed: true,
    };
}

class FakeKeyboard {
    private held = new Set<string>();
    constructor(private readonly page: FakePage) {}
    private target(): any {
        const doc = (this.page.focusedFrame?.isDetached() === false ? this.page.focusedFrame : this.page.mainFrame()).document;
        let el = doc.activeElement ?? doc.body;
        // into open shadow roots, as the focus goes
        while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
        return el ?? doc;
    }
    private fire(type: "keydown" | "keyup", key: string): void {
        const target = this.target();
        const win = target.ownerDocument?.defaultView ?? this.page.mainFrame().window;
        target.dispatchEvent(trusted(new win.KeyboardEvent(type, keyInit(key, this.held))));
    }
    async down(key: string): Promise<void> {
        if (["Alt", "Control", "Meta", "Shift"].includes(key)) this.held.add(key);
        this.fire("keydown", key);
    }
    async up(key: string): Promise<void> {
        this.fire("keyup", key);
        this.held.delete(key);
    }
    async press(combo: string, opts: { delay?: number } = {}): Promise<void> {
        const { key, mods } = parseKeys(combo);
        for (const m of mods) await this.down(m);
        await this.down(key);
        if (opts.delay) await sleep(opts.delay);
        await this.up(key);
        for (const m of [...mods].reverse()) await this.up(m);
    }
    async type(text: string): Promise<void> {
        for (const ch of text) await this.press(ch);
    }
}

export class FakePage extends FakeFrame {
    readonly keyboard = new FakeKeyboard(this);
    readonly mouse = {
        click: async (): Promise<never> => {
            throw new Error(NO_LAYOUT);
        },
        move: async (): Promise<never> => {
            throw new Error(NO_LAYOUT);
        },
    };
    private frames_ = new WeakMap<object, FakeFrame>();
    private listeners = new Map<string, Set<(...a: any[]) => void>>();
    /** the frame the keyboard types into (the last one focused) */
    focusedFrame: FakeFrame | undefined;

    constructor(
        b: FakeBrowser,
        readonly tab: Tab,
        readonly ctxRef: FakeContext
    ) {
        super(b, () => tab.page.mainFrame);
        tab.onDialog = (d) => {
            let answer: unknown;
            const dialog = {
                type: () => d.type,
                message: () => d.message,
                defaultValue: () => d.defaultValue ?? "",
                accept: async (text?: string) => void (answer = d.type === "prompt" ? (text ?? d.defaultValue ?? "") : true),
                dismiss: async () => void (answer = d.type === "prompt" ? null : false),
            };
            for (const fn of this.listeners.get("dialog") ?? []) fn(dialog);
            return answer;
        };
    }

    frameOf(f: any): FakeFrame {
        if (f === this.tab.page.mainFrame) return this;
        let w = this.frames_.get(f);
        if (!w) this.frames_.set(f, (w = new FakeFrame(this.b, () => f, this)));
        return w;
    }
    mainFrame(): FakeFrame {
        return this;
    }
    frames(): FakeFrame[] {
        return allFrames(this.tab.page.mainFrame).map((f) => this.frameOf(f));
    }
    context(): FakeContext {
        return this.ctxRef;
    }
    isClosed(): boolean {
        return !this.b.tabs.has(this.tab.id);
    }

    async goto(url: string, _opts?: unknown): Promise<{ status(): number; ok(): boolean; url(): string }> {
        // the browser's own pages (chrome://extensions) aren't in the fake: a blank page stands in
        if (/^chrome:/.test(url)) url = "about:blank";
        this.b.trace(`page ${this.tab.id} goto ${url}`);
        await this.tab.navigate(url);
        this.b.trace(`page ${this.tab.id} loaded ${url}`);
        return { status: () => 200, ok: () => true, url: () => this.tab.url };
    }
    async reload(_opts?: unknown): Promise<void> {
        await this.tab.reload();
    }
    async goBack(_opts?: unknown): Promise<void> {
        this.b.trace(`page ${this.tab.id} back`);
        await this.tab.page.goBack();
        this.b.trace(`page ${this.tab.id} back done`);
        await this.b.settle();
    }
    async goForward(_opts?: unknown): Promise<void> {
        await this.tab.page.goForward();
        await this.b.settle();
    }
    async close(): Promise<void> {
        for (const fn of this.listeners.get("close") ?? []) fn(this);
        await this.b.closeTab(this.tab.id);
    }
    async bringToFront(): Promise<void> {
        this.b.activate(this.tab.id);
    }
    async setViewportSize(size: { width: number; height: number }): Promise<void> {
        this.tab.page.setViewport(size);
    }
    async addInitScript(script: unknown, arg?: unknown): Promise<void> {
        const s: any = script;
        this.tab.initScripts.push(typeof s === "function" ? codeOf(s, arg) : typeof s === "string" ? s : (s?.content ?? ""));
    }
    async screenshot(): Promise<Buffer> {
        return Buffer.alloc(0);
    }
    on(event: string, fn: (...a: any[]) => void): this {
        let set = this.listeners.get(event);
        if (!set) this.listeners.set(event, (set = new Set()));
        set.add(fn);
        return this;
    }
    once(event: string, fn: (...a: any[]) => void): this {
        const wrap = (...a: any[]) => (this.off(event, wrap), fn(...a));
        return this.on(event, wrap);
    }
    off(event: string, fn: (...a: any[]) => void): this {
        this.listeners.get(event)?.delete(fn);
        return this;
    }
}

/** the browser context (the profile) the check blocks take as `ctx` */
export class FakeContext {
    private pages_ = new Map<number, FakePage>();
    private listeners = new Set<(p: FakePage) => void>();

    constructor(readonly b: FakeBrowser) {
        // every new tab is a "page" event (the test's and the ones the extension opens)
        b.tabCreated.add((tab) => {
            const p = this.pageOf(tab);
            for (const fn of [...this.listeners]) fn(p);
        });
    }

    pageOf(tab: Tab): FakePage {
        let p = this.pages_.get(tab.id);
        if (!p) this.pages_.set(tab.id, (p = new FakePage(this.b, tab, this)));
        return p;
    }
    async newPage(): Promise<FakePage> {
        return this.pageOf(this.b.createTab(true));
    }
    waitForEvent(event: string, opts: { timeout?: number } | ((p: FakePage) => boolean) = {}): Promise<FakePage> {
        if (event !== "page") throw new Error(`the fake context has no ${event} event`);
        const timeout = typeof opts === "function" ? 30_000 : (opts.timeout ?? 30_000);
        return new Promise((resolve, reject) => {
            const on = (p: FakePage) => {
                if (typeof opts === "function" && !opts(p)) return;
                clearTimeout(t);
                this.listeners.delete(on);
                resolve(p);
            };
            const t = setTimeout(() => (this.listeners.delete(on), reject(new TimeoutError(`waitForEvent page: Timeout ${timeout}ms exceeded.`))), timeout);
            this.listeners.add(on);
        });
    }
    pages(): FakePage[] {
        return [...this.b.tabs.values()].map((t) => this.pageOf(t));
    }
    on(event: string, fn: (p: FakePage) => void): this {
        if (event === "page") this.listeners.add(fn);
        return this;
    }
    off(event: string, fn: (p: FakePage) => void): this {
        if (event === "page") this.listeners.delete(fn);
        return this;
    }
    /** the extension's service worker (running or not, as Playwright lists it) */
    serviceWorkers(): { url(): string; evaluate(fn: unknown, arg?: unknown): Promise<any> }[] {
        const w = this.b.worker;
        if (!w?.alive) return [];
        return [{ url: () => w.url, evaluate: async (fn, arg) => out(await vm.runInContext(codeOf(fn, arg), w.global)) }];
    }
    /** CDP: stopping the service worker is all the check blocks ask for */
    async newCDPSession(_page?: unknown): Promise<{ send(method: string, params?: unknown): Promise<unknown>; detach(): Promise<void> }> {
        return {
            send: async (method, params?: any) => {
                if (method === "DOM.getDocument") return { root: domTree((_page as FakePage | undefined)?.document, params?.pierce) };
                if (method === "ServiceWorker.stopAllWorkers") this.b.stopWorker();
                else if (method !== "ServiceWorker.enable") throw new Error(`the fake browser doesn't speak CDP ${method}`);
                return {};
            },
            detach: async () => {},
        };
    }
}

/** a Playwright-shaped context over `b`, and an Editor stand-in (an extension tab) for the checks' `mgr` */
export async function playwrightShaped(b: FakeBrowser): Promise<{ ctx: FakeContext; mgr: FakePage; extId: string }> {
    const ctx = new FakeContext(b);
    const mgr = await ctx.newPage();
    await mgr.goto(`${b.origin}/${BLANK_PAGE}`);
    return { ctx, mgr, extId: b.extId };
}

/** CDP's DOM.getDocument node tree (with `pierce`: shadow roots, closed ones too, and iframes' documents) */
function domTree(node: any, pierce = false): any {
    if (!node) return null;
    const n: any = { nodeType: node.nodeType, nodeName: node.nodeName, nodeValue: node.nodeType === 3 || node.nodeType === 8 ? node.nodeValue : "" };
    n.children = [...(node.childNodes ?? [])].map((c: any) => domTree(c, pierce));
    if (pierce) {
        const root = node.shadowRoot ?? node[PropertySymbol.shadowRoot];
        if (root) n.shadowRoots = [domTree(root, pierce)];
        if (node.nodeName === "IFRAME" && node.contentDocument) n.contentDocument = domTree(node.contentDocument, pierce);
    }
    return n;
}

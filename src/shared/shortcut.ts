/**
 * `ctx.shortcut`: parsing "Alt+Shift+M" / "Mod+K", matching key events,
 * first-wins across scripts, and the before/after-page listeners. For
 * overlays the bridge owns the page's listeners (keys pressed in the page)
 * and each overlay frame matches its own shortcuts while it has focus;
 * onPage code listens in its own frame (`FrameShortcuts`).
 */

import { scriptLogLine } from "./scriptLog";
import { checkSelector, followIframes } from "./domElements";
import type { FrameKeyOffers } from "./frameKeys";

export type ShortcutPriority = "before-page" | "after-page";

export interface Combo {
    /** `KeyboardEvent.key` (single characters lower-cased) */
    key: string;
    /** the US-layout `KeyboardEvent.code`, for letters, digits and punctuation */
    code?: string;
    ctrl: boolean;
    alt: boolean;
    shift: boolean;
    meta: boolean;
    /** canonical form: two shortcuts with the same `id` are the same keys */
    id: string;
}

export const isMacPlatform = (nav: { platform?: string; userAgent?: string } = globalThis.navigator ?? {}): boolean => /Mac|iPhone|iPad|iPod/i.test(nav.platform || nav.userAgent || "");

const NAMED: Record<string, string> = {
    esc: "Escape",
    escape: "Escape",
    enter: "Enter",
    return: "Enter",
    tab: "Tab",
    space: " ",
    spacebar: " ",
    backspace: "Backspace",
    delete: "Delete",
    del: "Delete",
    insert: "Insert",
    ins: "Insert",
    home: "Home",
    end: "End",
    pageup: "PageUp",
    pagedown: "PageDown",
    up: "ArrowUp",
    down: "ArrowDown",
    left: "ArrowLeft",
    right: "ArrowRight",
    arrowup: "ArrowUp",
    arrowdown: "ArrowDown",
    arrowleft: "ArrowLeft",
    arrowright: "ArrowRight",
    plus: "+",
};
for (let i = 1; i <= 24; i++) NAMED[`f${i}`] = `F${i}`;

const PUNCT_CODES: Record<string, string> = {
    "/": "Slash",
    ",": "Comma",
    ".": "Period",
    ";": "Semicolon",
    "'": "Quote",
    "[": "BracketLeft",
    "]": "BracketRight",
    "\\": "Backslash",
    "-": "Minus",
    "=": "Equal",
    "`": "Backquote",
};

/** "Alt+Shift+M", "Mod+K" (Mod = Cmd on macOS, Ctrl elsewhere), "Mod++"; throws a TypeError when it isn't one */
export function parseShortcut(keys: string, mac = isMacPlatform()): Combo {
    const bad = (why: string) => new TypeError(`ctx.shortcut: "${keys}" ${why}`);
    if (typeof keys !== "string" || !keys.trim()) throw new TypeError("ctx.shortcut: the keys must be a string like \"Alt+Shift+M\" or \"Mod+K\"");
    const c: Combo = { key: "", ctrl: false, alt: false, shift: false, meta: false, id: "" };
    const parts = keys.trim().split(/\s*\+(?!$)\s*/);
    parts.forEach((raw, i) => {
        const p = raw.trim();
        const low = p.toLowerCase();
        if (i < parts.length - 1) {
            if (low === "mod") c[mac ? "meta" : "ctrl"] = true;
            else if (low === "ctrl" || low === "control") c.ctrl = true;
            else if (low === "alt" || low === "option" || low === "opt") c.alt = true;
            else if (low === "shift") c.shift = true;
            else if (low === "meta" || low === "cmd" || low === "command" || low === "super" || low === "win") c.meta = true;
            else throw bad(`has an unknown modifier "${p}" (use Mod, Ctrl, Alt, Shift or Meta)`);
            return;
        }
        if (!p) throw bad("has no key");
        if ([...p].length === 1) c.key = low;
        else if (NAMED[low]) c.key = NAMED[low];
        else throw bad(`has an unknown key "${p}"`);
    });
    if (/^[a-z]$/.test(c.key)) c.code = `Key${c.key.toUpperCase()}`;
    else if (/^[0-9]$/.test(c.key)) c.code = `Digit${c.key}`;
    else if (PUNCT_CODES[c.key]) c.code = PUNCT_CODES[c.key];
    c.id = `${c.ctrl ? "Ctrl+" : ""}${c.alt ? "Alt+" : ""}${c.shift ? "Shift+" : ""}${c.meta ? "Meta+" : ""}${c.key}`;
    return c;
}

export type KeyLike = Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey">;

/** a shortcut param's value: keys `ctx.shortcut` takes, or "" for none */
export function isShortcut(v: unknown): v is string {
    if (v === "") return true;
    if (typeof v !== "string") return false;
    try {
        parseShortcut(v, false);
        return true;
    } catch {
        return false;
    }
}

const MODIFIER_KEYS = new Set(["Control", "Alt", "AltGraph", "Shift", "Meta", "OS", "Hyper", "Super", "CapsLock", "Fn", "FnLock"]);
const CODE_PUNCT: Record<string, string> = Object.fromEntries(Object.entries(PUNCT_CODES).map(([k, c]) => [c, k]));
const KEY_NAMES: Record<string, string> = { " ": "Space", Escape: "Esc", ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right", "+": "Plus" };

/**
 * The keys a press makes, as a shortcut param stores them: "Mod+Shift+K"
 * (Mod for Cmd on macOS and Ctrl elsewhere, so it works on both). Letters,
 * digits and punctuation by position, so Shift, Option and the layout
 * don't change them. null while only modifiers are down.
 */
export function shortcutFromEvent(e: KeyLike, mac = isMacPlatform()): string | null {
    if (!e.key || MODIFIER_KEYS.has(e.key) || e.key === "Unidentified" || e.key === "Dead") return null;
    const code = e.code || "";
    let k = /^Key[A-Z]$/.test(code) ? code.slice(3) : /^Digit[0-9]$/.test(code) ? code.slice(5) : CODE_PUNCT[code] ?? (code === "Space" ? "Space" : KEY_NAMES[e.key] ?? (e.key.length === 1 ? e.key.toUpperCase() : e.key));
    if (k === "+") k = "Plus";
    const mods = [(mac ? e.metaKey : e.ctrlKey) && "Mod", mac && e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", !mac && e.metaKey && "Meta"].filter(Boolean);
    const keys = [...mods, k].join("+");
    try {
        parseShortcut(keys, mac);
        return keys;
    } catch {
        return null;
    }
}

const KEY_CAPS: Record<string, string> = { " ": "Space", Escape: "Esc", ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→", Enter: "Enter", Tab: "Tab", Backspace: "Backspace", Delete: "Delete" };

/** keycap labels for keys: ⌃ ⌥ ⇧ ⌘ K on macOS, Ctrl Alt Shift Meta K elsewhere; [] for "", [keys] when they aren't a shortcut */
export function formatShortcut(keys: string, mac = isMacPlatform()): string[] {
    if (!keys) return [];
    let c: Combo;
    try {
        c = parseShortcut(keys, mac);
    } catch {
        return [keys];
    }
    const key = KEY_CAPS[c.key] ?? (c.key.length === 1 ? c.key.toUpperCase() : c.key);
    const mods = mac ? [c.ctrl && "⌃", c.alt && "⌥", c.shift && "⇧", c.meta && "⌘"] : [c.ctrl && "Ctrl", c.alt && "Alt", c.shift && "Shift", c.meta && "Meta"];
    return [...(mods.filter(Boolean) as string[]), key];
}

/**
 * Exact modifiers, and the key by `key`. Where `key` isn't a plain letter
 * or digit (Option on macOS, Shift on digits, non-Latin layouts) it falls
 * back to the key's position (`code`).
 */
export function matchesCombo(c: Combo, e: KeyLike): boolean {
    if (e.ctrlKey !== c.ctrl || e.altKey !== c.alt || e.shiftKey !== c.shift || e.metaKey !== c.meta) return false;
    const key = typeof e.key === "string" && e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (key === c.key) return true;
    return !!c.code && e.code === c.code && !/^[a-z0-9]$/.test(key ?? "");
}

/** what a `ctx.shortcut` function returns to leave the key to the page */
export const PASS = "pass";

/** run a shortcut's function; false when it returned "pass" (a throw or a promise consumes the key) */
export function runShortcut(fn: () => unknown, error: (e: unknown) => void): boolean {
    try {
        const out: any = fn();
        if (out && typeof out.then === "function") out.then(undefined, error);
        return out !== PASS;
    } catch (e) {
        error(e);
        return true;
    }
}

export interface ShortcutEntry {
    /** the script */
    s: string;
    id: string;
    keys: string;
    combo: Combo;
    priority: ShortcutPriority;
}

/**
 * The registered shortcuts. Keys belong to one script at a time: the first
 * by `rank` (the bridge: the scripts' list order), then the first to register.
 */
export class ShortcutRegistry {
    private list: ShortcutEntry[] = [];

    constructor(
        private readonly mac = isMacPlatform(),
        private readonly rank: (s: string) => number = () => 0
    ) {}

    /** register; `taken`: another script keeps these keys; `displaced`: this one took them from another script */
    add(s: string, id: string, keys: string, priority: ShortcutPriority): { entry: ShortcutEntry; taken?: string; displaced?: string } {
        this.remove(s, id);
        const combo = parseShortcut(keys, this.mac);
        const entry: ShortcutEntry = { s, id, keys, combo, priority: priority === "after-page" ? "after-page" : "before-page" };
        const before = this.owner(this.list.filter((x) => x.combo.id === combo.id));
        this.list.push(entry);
        const after = this.owner(this.list.filter((x) => x.combo.id === combo.id));
        return { entry, taken: after !== s ? after : undefined, displaced: after === s && before !== undefined && before !== s ? before : undefined };
    }

    remove(s: string, id: string): void {
        this.list = this.list.filter((x) => x.s !== s || x.id !== id);
    }

    removeScript(s: string): void {
        this.list = this.list.filter((x) => x.s !== s);
    }

    get size(): number {
        return this.list.length;
    }

    /** the entries `e` triggers: those of the script that owns these keys (among those `only` keeps) */
    find(e: KeyLike, only?: (x: ShortcutEntry) => boolean): ShortcutEntry[] {
        const hits = this.list.filter((x) => matchesCombo(x.combo, e) && (!only || only(x)));
        const s = this.owner(hits);
        return hits.filter((x) => x.s === s);
    }

    private owner(entries: ShortcutEntry[]): string | undefined {
        let best: ShortcutEntry | undefined;
        for (const x of entries) if (!best || this.rank(x.s) < this.rank(best.s)) best = x;
        return best?.s;
    }
}

/**
 * Listen for shortcuts in `win`: a capture listener (registered first, so
 * it runs before the page's) fires `before-page` matches and stops the
 * event; a bubble listener, moved to the end of the window's list on each
 * key, fires `after-page` matches unless the page prevented the default or
 * stopped the event. `fire` returns false when the key wasn't consumed
 * (the functions returned "pass"): the page gets it as if nothing matched.
 * Keys count everywhere, text fields included (they're hot keys); only
 * untrusted (synthetic) events are ignored.
 */
export function watchShortcuts(win: Window, find: (e: KeyboardEvent) => ShortcutEntry[], fire: (hits: ShortcutEntry[], e: KeyboardEvent) => boolean | void, opts: { trusted?: (e: KeyboardEvent) => boolean } = {}): () => void {
    const trusted = opts.trusted ?? ((e: KeyboardEvent) => e.isTrusted);
    const bubble = (e: KeyboardEvent) => {
        if (e.defaultPrevented) return;
        const hits = find(e).filter((h) => h.priority === "after-page");
        if (!hits.length || !trusted(e)) return;
        if (fire(hits, e) !== false) e.preventDefault();
    };
    const capture = (e: KeyboardEvent) => {
        const hits = find(e);
        if (!hits.length || !trusted(e)) return;
        const now = hits.filter((h) => h.priority === "before-page");
        if (now.length && fire(now, e) !== false) {
            e.preventDefault();
            e.stopImmediatePropagation();
            return;
        }
        if (now.length === hits.length) return;
        // after the page's own window listeners
        win.removeEventListener("keydown", bubble);
        win.addEventListener("keydown", bubble, { signal: stop.signal });
    };
    // stopping aborts rather than calling win.removeEventListener: an iframe's `win` may have navigated cross-origin by then, where touching it throws
    const stop = new AbortController();
    win.addEventListener("keydown", capture, { capture: true, signal: stop.signal });
    win.addEventListener("keydown", bubble, { signal: stop.signal });
    return () => stop.abort();
}

/** `ctx.shortcut`'s `iframes` option */
export type ShortcutIframes = boolean | string | { selector?: string; crossOrigin?: boolean; shadow?: boolean };

export interface ShortcutOptions {
    priority?: ShortcutPriority;
    iframes?: ShortcutIframes;
}

/** which child iframes a shortcut also listens in (null: none) */
export interface ShortcutFrames {
    selector?: string;
    shadow: boolean;
    crossOrigin: boolean;
}

/** check `ctx.shortcut`'s function and options; returns the priority */
export function shortcutPriority(fn: unknown, opts?: { priority?: ShortcutPriority }): ShortcutPriority {
    if (typeof fn !== "function") throw new TypeError("ctx.shortcut: the second argument must be a function");
    if (opts !== undefined && (opts === null || typeof opts !== "object")) throw new TypeError("ctx.shortcut: the options must be an object");
    const priority = opts?.priority ?? "before-page";
    if (priority !== "before-page" && priority !== "after-page") throw new TypeError(`ctx.shortcut: priority must be "before-page" or "after-page"`);
    return priority;
}

/**
 * `ctx.shortcut`'s options with `iframes: true` when they don't say: a
 * top-frame handler (the default) has no copy in the iframes to hear keys
 * pressed there. Anything that isn't an options object is left to be rejected.
 */
export function withIframes(opts: unknown): unknown {
    if (opts === undefined) return { iframes: true };
    if (!opts || typeof opts !== "object" || (opts as ShortcutOptions).iframes !== undefined) return opts;
    return { ...(opts as object), iframes: true };
}

/** check `ctx.shortcut`'s `iframes` option (`doc`: checks the selector) */
export function shortcutFrames(opts: ShortcutOptions | undefined, doc?: Document): ShortcutFrames | null {
    const v = opts?.iframes;
    if (v === undefined || v === false) return null;
    if (v === true) return { shadow: false, crossOrigin: false };
    const o = typeof v === "string" ? { selector: v } : v;
    if (!o || typeof o !== "object") throw new TypeError("ctx.shortcut: iframes must be true, a selector or { selector, crossOrigin, shadow }");
    if (o.selector !== undefined && typeof o.selector !== "string") throw new TypeError("ctx.shortcut: iframes.selector must be a string");
    if (o.selector !== undefined && doc) checkSelector(doc, o.selector, "ctx.shortcut");
    return { selector: o.selector, shadow: !!o.shadow, crossOrigin: !!o.crossOrigin };
}

/**
 * onPage's `ctx.shortcut`: keys pressed in this frame run the functions
 * here, in the world the handler runs in. Make it at document_start: its
 * capture listener must come before the page's. The scripts in this world
 * share keys by `rank` (list order).
 */
export class FrameShortcuts {
    private readonly reg: ShortcutRegistry;
    private readonly fns = new Map<string, () => unknown>();
    private ids = 0;
    private unwatch: (() => void) | null;
    private readonly frames: ShortcutWindows;

    constructor(
        private readonly win: Window,
        private readonly opts: {
            name: (s: string) => string;
            error: (s: string, e: unknown) => void;
            warn: (s: string, msg: string) => void;
            rank?: (s: string) => number;
            mac?: boolean;
            trusted?: (e: KeyboardEvent) => boolean;
            /** cross-origin iframes (`iframes: { crossOrigin: true }`); without it they're skipped */
            offers?: FrameKeyOffers;
        }
    ) {
        this.reg = new ShortcutRegistry(opts.mac ?? isMacPlatform(), opts.rank);
        this.unwatch = watchShortcuts(win, (e) => (this.reg.size ? this.reg.find(e) : []), (hits) => this.fireAll(hits), { trusted: opts.trusted });
        this.frames = new ShortcutWindows((e, only) => this.reg.find(e, only), (hits) => this.fireAll(hits), opts.trusted);
    }

    /**
     * register for script `s` until the returned function runs or `signal`
     * aborts; `opts.iframes`: keys pressed in (same-origin) child iframes
     * count too, nested ones and pages a document.open() put in included;
     * `win`: a same-origin child window to listen in instead (`f.shortcut`)
     */
    add(s: string, keys: string, fn: () => unknown, opts: ShortcutOptions | undefined, signal: AbortSignal, win: Window = this.win): () => void {
        const priority = shortcutPriority(fn, opts);
        const frames = shortcutFrames(opts, win.document);
        // a shortcut param the user cleared
        if (keys === "" || signal.aborted) return () => {};
        const id = String(++this.ids);
        const r = this.reg.add(s, id, keys, priority);
        this.fns.set(id, fn);
        const lost = (x: string) => this.opts.warn(x, scriptLogLine(this.opts.name(x), "onPage", `shortcut ${keys}: "${this.opts.name(r.taken ?? s)}" (earlier in the list) uses these keys too and keeps them`));
        if (r.taken) lost(s);
        if (r.displaced) lost(r.displaced);
        const onError = (e: unknown) => this.opts.error(s, e);
        const uncover = win === this.win ? () => {} : this.frames.cover(win, s, id);
        const offers = this.opts.offers;
        const remote = offers && ((el: HTMLIFrameElement) => offers.watch(el, keys, priority, () => void this.fire(r.entry)));
        const unfollow = frames ? this.frames.follow(win.document, s, id, frames, onError, remote) : () => {};
        const unframe = () => {
            unfollow();
            uncover();
        };
        const off = () => {
            signal.removeEventListener("abort", off);
            if (!this.fns.delete(id)) return;
            this.reg.remove(s, id);
            unframe();
        };
        signal.addEventListener("abort", off, { once: true });
        return off;
    }

    removeScript(s: string): void {
        this.reg.removeScript(s);
    }

    stop(): void {
        this.unwatch?.();
        this.unwatch = null;
        this.frames.stop();
    }

    private fireAll(hits: ShortcutEntry[]): boolean {
        return hits.map((h) => this.fire(h)).includes(true);
    }

    /** false: the function returned "pass" */
    private fire(h: ShortcutEntry): boolean {
        const fn = this.fns.get(h.id);
        return fn ? runShortcut(fn, (e) => this.opts.error(h.s, e)) : false;
    }
}

/**
 * Child windows shortcuts also listen in (`iframes`, `f.shortcut`): each
 * window gets its own listeners, matching only the shortcuts that cover it.
 */
export class ShortcutWindows {
    private readonly covered = new Map<Window, { ids: Map<string, number>; root: Element | null; off: () => void }>();

    constructor(
        private readonly find: (e: KeyboardEvent, only: (x: ShortcutEntry) => boolean) => ShortcutEntry[],
        private readonly fire: (hits: ShortcutEntry[], e: KeyboardEvent) => boolean | void,
        private readonly trusted?: (e: KeyboardEvent) => boolean
    ) {}

    /**
     * listen for script `s`'s shortcut `id` in the iframes of `doc` (and
     * theirs); `remote`: also in cross-origin ones (`frames.crossOrigin`),
     * called for each matched iframe element
     */
    follow(doc: Document, s: string, id: string, frames: ShortcutFrames, onError: (e: unknown) => void, remote?: (el: HTMLIFrameElement) => () => void): () => void {
        return followIframes(
            doc,
            frames,
            (f) => {
                const uncover = this.cover(f.window, s, id);
                const nested = this.follow(f.document, s, id, frames, onError, remote);
                return () => {
                    nested();
                    uncover();
                };
            },
            onError,
            frames.crossOrigin ? remote : undefined
        );
    }

    /** listen for script `s`'s shortcut `id` in `w` */
    cover(w: Window, s: string, entry: string): () => void {
        const id = s + "\n" + entry;
        let c = this.covered.get(w);
        if (!c) this.covered.set(w, (c = { ids: new Map(), root: null, off: () => {} }));
        const cv = c;
        cv.ids.set(id, (cv.ids.get(id) ?? 0) + 1);
        // a new page (or a document.open()) dropped our listeners
        const root = w.document.documentElement;
        if (cv.root !== root) {
            cv.off();
            cv.root = root;
            cv.off = watchShortcuts(w, (e) => this.find(e, (x) => cv.ids.has(x.s + "\n" + x.id)), this.fire, { trusted: this.trusted });
        }
        let done = false;
        return () => {
            if (done) return;
            done = true;
            const n = (cv.ids.get(id) ?? 1) - 1;
            if (n) cv.ids.set(id, n);
            else cv.ids.delete(id);
            if (cv.ids.size || this.covered.get(w) !== cv) return;
            cv.off();
            this.covered.delete(w);
        };
    }

    stop(): void {
        for (const c of this.covered.values()) c.off();
        this.covered.clear();
    }
}

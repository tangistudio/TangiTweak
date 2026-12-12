/**
 * Debug log: timestamped ring buffer with a source tag. Every entry is
 * also printed to the local console, optionally mirrored to a sink (the
 * background uses this to stream entries into the manager's LOG panel).
 *
 * An entry says what happened (`msg`, a short sentence), where (`tags`: tab,
 * frame, tweak, bundle… — the same on every line of one scope) and the numbers
 * (`data`). Code logs through a scoped {@link logger} so the tags are set once:
 *
 *     const L = logger("pipeline", { tabId, frameId, url });
 *     L.debug("getHookBundle responding", { routes: 3, kb: 41 });
 *     L.with({ tweak: "Dark mode", tweakId: "s1" }).warn("onSite code didn't run", { error: e });
 */

export type DebugLevel = "debug" | "info" | "warn" | "error";

/** Who/where a line is about. Every field is optional; set what the scope knows. */
export interface LogTags {
    tabId?: number;
    frameId?: number;
    /** chrome's documentId: one document of a frame (a navigation makes a new one) */
    documentId?: string;
    /** the page or request URL */
    url?: string;
    /** tweak name */
    tweak?: string;
    tweakId?: string;
    /** the page bundle's rev (one per bundle content) */
    bundle?: string;
    /** webRequest requestId */
    requestId?: string;
    /** correlates the lines of one operation: "reload#12", "sync#3" */
    op?: string;
    /** a file in the synced folder */
    file?: string;
}

export type LogValue = string | number | boolean;
export type LogData = Record<string, LogValue>;

export interface DebugEntry {
    at: number;
    src: string;
    msg: string;
    level?: DebugLevel;
    tags?: LogTags;
    data?: LogData;
}

const MAX = 3000;
const buffer: DebugEntry[] = [];
let sink: ((e: DebugEntry) => void) | null = null;

/** Register a mirror (used by the background to reach the UI panel). */
export function setSink(fn: (e: DebugEntry) => void): void {
    sink = fn;
}

export interface Logger {
    readonly src: string;
    readonly tags: LogTags;
    debug(msg: string, data?: Record<string, unknown>): void;
    info(msg: string, data?: Record<string, unknown>): void;
    warn(msg: string, data?: Record<string, unknown>): void;
    error(msg: string, data?: Record<string, unknown>): void;
    log(level: DebugLevel, msg: string, data?: Record<string, unknown>): void;
    /** the same logger with more tags (later ones win) */
    with(tags: LogTags): Logger;
}

/** A logger for `src` whose lines all carry `tags`. */
export function logger(src: string, tags: LogTags = {}): Logger {
    const own = cleanTags(tags);
    const write = (level: DebugLevel, msg: string, data?: Record<string, unknown>) => {
        const d = data ? cleanData(data) : undefined;
        pushEntry({ at: Date.now(), src, msg, level, ...(own ? { tags: own } : {}), ...(d ? { data: d } : {}) });
    };
    return {
        src,
        tags: own ?? {},
        debug: (m, d) => write("debug", m, d),
        info: (m, d) => write("info", m, d),
        warn: (m, d) => write("warn", m, d),
        error: (m, d) => write("error", m, d),
        log: write,
        with: (more) => logger(src, { ...own, ...more }),
    };
}

export function dlog(src: string, ...args: unknown[]): void {
    dlogLevel(src, "debug", ...args);
}

/** Untagged, free-form variant (args joined into the message); Errors bump to error automatically. Prefer {@link logger}. */
export function dlogLevel(src: string, level: DebugEntry["level"], ...args: unknown[]): void {
    const inferred = args.find((a) => a instanceof Error) ? "error" : undefined;
    pushEntry({ at: Date.now(), src, msg: args.map(fmt).join(" "), level: inferred || level });
}

function fmt(a: unknown): string {
    if (a instanceof Error) return a.message || String(a);
    if (typeof a === "string") return a;
    try {
        return JSON.stringify(a);
    } catch {
        return String(a);
    }
}

const TAG_KEYS: (keyof LogTags)[] = ["tabId", "frameId", "documentId", "url", "tweak", "tweakId", "bundle", "requestId", "op", "file"];
const NUMBER_TAGS = new Set<keyof LogTags>(["tabId", "frameId"]);

/** Keep only known, set tags of the right type (a message from a page may carry anything); undefined when none. */
export function cleanTags(t: unknown): LogTags | undefined {
    if (!t || typeof t !== "object") return undefined;
    const out: Record<string, unknown> = {};
    for (const k of TAG_KEYS) {
        const v = (t as any)[k];
        // tab -1 is chrome's "no tab" (a service worker's request)
        if (NUMBER_TAGS.has(k) ? typeof v === "number" && Number.isFinite(v) && !(k === "tabId" && v < 0) : typeof v === "string" && v !== "") out[k] = k === "url" ? (v as string).split("#")[0].slice(0, 500) : v;
    }
    return Object.keys(out).length ? (out as LogTags) : undefined;
}

/** Data values as plain scalars: an Error becomes its message, an object its (capped) JSON; unset values are dropped. */
export function cleanData(d: unknown): LogData | undefined {
    if (!d || typeof d !== "object") return undefined;
    const out: LogData = {};
    for (const [k, v] of Object.entries(d as Record<string, unknown>)) {
        if (v === undefined || v === null) continue;
        if (typeof v === "string" || typeof v === "boolean") out[k] = v;
        else if (typeof v === "number") out[k] = Number.isFinite(v) ? v : String(v);
        else if (v instanceof Error) out[k] = v.message || String(v);
        else {
            const s = fmt(v);
            out[k] = s.length > 300 ? s.slice(0, 300) + "…" : s;
        }
    }
    return Object.keys(out).length ? out : undefined;
}

/** The parts of a runtime.MessageSender a log line is about. */
export interface LogSender {
    tab?: { id?: number };
    frameId?: number;
    documentId?: string;
    url?: string;
}

/** Tab, frame, document and URL of a message's sender; none for extension pages (editor, offscreen). */
export function senderTags(sender: LogSender | undefined): LogTags | undefined {
    if (sender?.tab?.id === undefined || sender.tab.id < 0) return undefined;
    return cleanTags({ tabId: sender.tab.id, frameId: sender.frameId, documentId: sender.documentId, url: sender.url });
}

/**
 * An entry another context sent (hook, bridge, editor, offscreen), made safe to
 * keep: known fields only, and the sender's tab/frame/document (the page can't
 * know them, and can't fake them). The entry's own url (e.g. a request's) wins
 * over the sender's.
 */
export function receivedEntry(e: unknown, sender?: LogSender): DebugEntry {
    const r = (e && typeof e === "object" ? e : {}) as Record<string, unknown>;
    const from = senderTags(sender);
    const own = cleanTags(r.tags);
    const tags = from || own ? cleanTags({ ...from, ...own, tabId: from?.tabId ?? own?.tabId, frameId: from?.frameId ?? own?.frameId, documentId: from?.documentId ?? own?.documentId }) : undefined;
    const data = cleanData(r.data);
    const level = (["debug", "info", "warn", "error"] as const).find((l) => l === r.level);
    return {
        at: typeof r.at === "number" && Number.isFinite(r.at) ? r.at : Date.now(),
        src: typeof r.src === "string" && r.src ? r.src.slice(0, 40) : "?",
        msg: typeof r.msg === "string" ? r.msg.slice(0, 8000) : fmt(r.msg),
        ...(level ? { level } : {}),
        ...(tags ? { tags } : {}),
        ...(data ? { data } : {}),
    };
}

const quote = (v: LogValue): string => (typeof v === "string" && (v === "" || /[\s"=]/.test(v)) ? JSON.stringify(v) : String(v));

/** Tags as `tab=812 frame=0 tweak="Dark mode" url=https://…`, in a fixed order (diagnostics, saved log). */
export function tagText(t: LogTags | undefined): string {
    if (!t) return "";
    const parts: string[] = [];
    if (t.tabId !== undefined) parts.push(`tab=${t.tabId}`);
    if (t.frameId !== undefined) parts.push(`frame=${t.frameId}`);
    if (t.documentId) parts.push(`doc=${t.documentId.slice(0, 8)}`);
    if (t.tweak) parts.push(`tweak=${quote(t.tweak)}`);
    else if (t.tweakId) parts.push(`tweakId=${quote(t.tweakId)}`);
    if (t.bundle) parts.push(`bundle=${t.bundle.slice(0, 8)}`);
    if (t.op) parts.push(`op=${quote(t.op)}`);
    if (t.requestId) parts.push(`req=${quote(t.requestId)}`);
    if (t.file) parts.push(`file=${quote(t.file)}`);
    if (t.url) parts.push(`url=${quote(t.url)}`);
    return parts.join(" ");
}

/** Data as `routes=3 kb=41 error="…"`. */
export function dataText(d: LogData | undefined): string {
    return d ? Object.entries(d).map(([k, v]) => `${k}=${quote(v)}`).join(" ") : "";
}

/** The message with its data after it: what the LOG panel and the console show. */
export function entryText(e: Pick<DebugEntry, "msg" | "data">): string {
    const d = dataText(e.data);
    return d ? `${e.msg}  ${d}` : e.msg;
}

export function getDebugBuffer(): DebugEntry[] {
    return buffer.slice();
}

export function clearDebugBuffer(): void {
    buffer.length = 0;
}

/** Push one entry into the local buffer + mirror to the sink if set. */
export function pushEntry(entry: DebugEntry): void {
    buffer.push(entry);
    if (buffer.length > MAX) buffer.splice(0, buffer.length - MAX);
    sink?.(entry);
}

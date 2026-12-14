/**
 * `tweak.globalStore` data helpers shared by the owner (background) and the
 * replicas (every context running the script): applying ops, checking
 * paths and values, merging an `initial` into existing data.
 */
import type { Json, StoreOp, StorePersist } from "./wire";

/** a store's default JSON size cap (Settings `storeCap`), and `tweak.siteStore`'s fixed one */
export const STORE_MAX_BYTES = 1024 * 1024;
/** the largest `storeCap`: tabs refuse a change past it themselves, the owner refuses one past the configured cap */
export const STORE_CAP_MAX_BYTES = 10 * 1024 * 1024;
/** a store this big gets a warning (Settings, Problems, Log): a quarter of the cap */
export const storeWarnBytes = (cap = STORE_MAX_BYTES): number => cap / 4;
/** from here the warning is stronger, it's close to the cap: three quarters of it */
export const storeAlertBytes = (cap = STORE_MAX_BYTES): number => (cap * 3) / 4;
/** "1 MB", "2.5 MB" */
export const capLabel = (cap: number): string => `${Math.round((cap / 1024 / 1024) * 10) / 10} MB`;

export type StoreScope = "global" | "tab" | "page";
const STORE_API: Record<StoreScope, string> = { global: "tweak.globalStore", tab: "tweak.tabStore", page: "tweak.pageStore" };

/** the warning for a store of `bytes` (a tab or page store: its biggest copy) under a `cap`, or null under storeWarnBytes(cap) */
export function storeSizeWarning(name: string, scope: StoreScope, bytes: number, cap = STORE_MAX_BYTES): string | null {
    if (bytes < storeWarnBytes(cap)) return null;
    const size = `${Math.round(bytes / 1024)} KB${scope === "tab" ? " in one tab" : scope === "page" ? " on one page" : ""}`;
    const fix = "Keep only recent items, or split it into smaller stores.";
    return bytes >= storeAlertBytes(cap)
        ? `${STORE_API[scope]} "${name}" is ${size}, close to its ${capLabel(cap)} limit: changes past it are refused. ${fix}`
        : `${STORE_API[scope]} "${name}" is ${size}. Every change saves and syncs the whole store, so big stores slow down (limit ${capLabel(cap)}). ${fix}`;
}

const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);

export const isPlainObject = (v: unknown): v is Record<string, any> => {
    if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
    const p = Object.getPrototypeOf(v);
    return p === Object.prototype || p === null;
};

export const cloneJson = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

export function jsonEqual(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (Array.isArray(a)) {
        if (!Array.isArray(b) || a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) if (!jsonEqual(a[i], b[i])) return false;
        return true;
    }
    if (isPlainObject(a)) {
        if (!isPlainObject(b)) return false;
        const ka = Object.keys(a).filter((k) => a[k] !== undefined);
        const kb = Object.keys(b).filter((k) => b[k] !== undefined);
        if (ka.length !== kb.length) return false;
        for (const k of ka) if (!jsonEqual(a[k], b[k])) return false;
        return true;
    }
    return false;
}

/** why a path can't be used, or null */
export function badPath(path: unknown): string | null {
    if (!Array.isArray(path) || !path.length) return "empty path";
    for (const k of path) {
        if (typeof k !== "string" && typeof k !== "number") return "non-string key";
        if (FORBIDDEN.has(String(k))) return `forbidden key "${k}"`;
    }
    return null;
}

/** why a value isn't JSON data (plain objects, arrays, finite numbers, strings, booleans, null), or null */
export function badValue(v: unknown, seen = new Set<object>()): string | null {
    if (v === null || typeof v === "string" || typeof v === "boolean") return null;
    if (typeof v === "number") return Number.isFinite(v) ? null : `${v} isn't JSON`;
    if (typeof v !== "object") return `a ${typeof v} isn't JSON`;
    if (seen.has(v)) return "a cycle isn't JSON";
    seen.add(v);
    try {
        if (Array.isArray(v)) {
            for (const x of v) {
                const bad = x === undefined ? null : badValue(x, seen);
                if (bad) return bad;
            }
            return null;
        }
        if (!isPlainObject(v)) return `a ${v.constructor?.name || "non-plain object"} isn't JSON`;
        for (const k of Object.keys(v)) {
            const x = (v as any)[k];
            if (x === undefined) continue;
            const bad = badValue(x, seen);
            if (bad) return bad;
        }
        return null;
    } finally {
        seen.delete(v);
    }
}

const isContainer = (v: unknown): v is Record<string, any> => Array.isArray(v) || isPlainObject(v);

/**
 * Apply ops to `root` in place. An op whose parent path no longer exists
 * (another context replaced or deleted it) is dropped. Returns the ops
 * that applied.
 *
 * An array takes only what JSON can show: an item set at an index up to its
 * length (one past the end appends; writers send a hole's `null`s as their own
 * sets), and `length` set no higher than it is. Deleting an item would leave
 * a hole: the writer sends `null` instead. Every copy applies the same ops
 * the same way, so none pads or trims on its own.
 */
export function applyOps(root: Json, ops: StoreOp[]): StoreOp[] {
    const applied: StoreOp[] = [];
    for (const op of ops) if (applyOp(root, op)) applied.push(op);
    return applied;
}

/** a canonical array index: "0", "12" (not "01", "-1", "1.5") */
export const isArrayIndex = (k: string | number): boolean => /^(0|[1-9]\d*)$/.test(String(k));

function applyOp(root: Json, op: StoreOp): boolean {
    const path = op[1];
    if (badPath(path)) return false;
    let at: any = root;
    for (let i = 0; i < path.length - 1; i++) {
        if (!isContainer(at) || !Object.prototype.hasOwnProperty.call(at, path[i])) return false;
        at = at[path[i]];
    }
    if (!isContainer(at)) return false;
    const key = path[path.length - 1];
    if (op[0] === "del") {
        if (Array.isArray(at)) return false;
        delete (at as any)[key];
        return true;
    }
    if (Array.isArray(at) && String(key) === "length") {
        const n = op[2];
        if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > at.length) return false;
        at.length = n;
        return true;
    }
    if (Array.isArray(at) && (!isArrayIndex(key) || Number(key) > at.length)) return false;
    (at as any)[key] = cloneJson(op[2]);
    return true;
}

/**
 * The ops that add `initial`'s keys missing from `data` (recursing into
 * objects present on both sides; arrays and differing types are left
 * alone).
 */
export function missingOps(data: Json | any, initial: Json | any, path: string[] = []): StoreOp[] {
    if (!isPlainObject(data) || !isPlainObject(initial)) return [];
    const out: StoreOp[] = [];
    for (const k of Object.keys(initial)) {
        if (FORBIDDEN.has(k) || initial[k] === undefined) continue;
        if (!Object.prototype.hasOwnProperty.call(data, k)) out.push(["set", [...path, k], cloneJson(initial[k])]);
        else out.push(...missingOps(data[k], initial[k], [...path, k]));
    }
    return out;
}

/** `data` with `initial`'s missing keys added (a copy) */
export function withMissing(data: Json, initial: Json): Json {
    const out = cloneJson(data);
    applyOps(out, missingOps(out, initial));
    return out;
}

/** the persisted part of a store: all of it, some top-level fields, or nothing */
export function persistedPart(data: Json | any, persist: boolean | string[] | undefined): Json | undefined {
    if (!persist || !isPlainObject(data)) return undefined;
    if (persist === true) return data;
    const out: Record<string, Json> = {};
    for (const k of persist) if (Object.prototype.hasOwnProperty.call(data, k)) out[k] = data[k];
    return out;
}

/**
 * Conservative upper bound on how many serialized JSON bytes `ops` can add to
 * a store, inspecting only the incoming ops rather than cloning/stringifying
 * the whole store. When `cachedBytes + opsMaxGrowth(ops) <= STORE_MAX_BYTES`,
 * a store applies ops in place without deep-cloning or measuring it. An op
 * never pads an array (see {@link applyOps}): a hole's `null` is an op of its own.
 */
export function opsMaxGrowth(ops: StoreOp[]): number {
    let growth = 0;
    for (const o of ops) {
        if (o[0] !== "set") continue;
        for (const seg of o[1]) growth += String(seg).length + 6;
        growth += jsonBytes(o[2]) + 2;
    }
    return growth;
}

export const jsonBytes = (v: unknown): number => {
    try {
        return JSON.stringify(v)?.length ?? 0;
    } catch {
        return Infinity;
    }
};

/** "over 1 MB (log 640 KB, entities 410 KB)": the limit, and the top-level keys that fill a store most */
export function overLimit(data: unknown, cap = STORE_MAX_BYTES): string {
    const big = isPlainObject(data)
        ? Object.entries(data).map(([k, v]) => [k, jsonBytes(v)] as const).filter(([, n]) => n >= 1024).sort((a, b) => b[1] - a[1]).slice(0, 3)
        : [];
    return `over ${capLabel(cap)}${big.length ? ` (${big.map(([k, n]) => `${k} ${Math.round(n / 1024)} KB`).join(", ")})` : ""}`;
}

/** a store's key among its script's stores: `name`, or `name␀scope` for a `tweak.pageStore` / `tweak.tabStore` copy */
export const storeKey = (name: string, page?: string): string => (page ? `${name}\u0000${page}` : name);

/** `storeKey`'s parts */
export function splitStoreKey(key: string): { name: string; page?: string } {
    const i = key.indexOf("\u0000");
    return i < 0 ? { name: key } : { name: key.slice(0, i), page: key.slice(i + 1) };
}

export const TAB_SCOPE_PREFIX = "tab:";

/** scope key for `tabId`'s `tweak.tabStore` copies */
export const tabScope = (tabId: number): string => `${TAB_SCOPE_PREFIX}${tabId}`;

export const isTabScope = (scope: string | undefined): boolean => !!scope && scope.startsWith(TAB_SCOPE_PREFIX);

/** real browser `tabId` of a `tab:<id>` scope key, or `undefined` (not a tab scope, or a virtual/test one) */
export function tabScopeId(scope: string | undefined): number | undefined {
    if (!scope || !scope.startsWith(TAB_SCOPE_PREFIX)) return undefined;
    const rest = scope.slice(TAB_SCOPE_PREFIX.length);
    return /^\d+$/.test(rest) ? Number(rest) : undefined;
}

/** the `tweak.tabStore` scope key of a page key (`"42.1.abc"` → `"tab:42"`, `"v1.abc"` → `"tab:v1.abc"`) */
export function tabScopeOfPage(page: string | null | undefined): string | null {
    if (!page) return null;
    if (page.startsWith(TAB_SCOPE_PREFIX)) return page;
    const dot = page.indexOf(".");
    return dot > 0 && /^\d+$/.test(page.slice(0, dot)) ? `${TAB_SCOPE_PREFIX}${page.slice(0, dot)}` : `${TAB_SCOPE_PREFIX}${page}`;
}

/** `tweak.globalStore`'s (`api`'s) `persist` option, checked */
export function storePersist(name: string, opts: unknown, api = "tweak.globalStore"): StorePersist {
    if (opts === undefined || opts === null) return true;
    if (typeof opts !== "object") throw new TypeError(`${api}("${name}"): the third argument must be an options object`);
    const p = (opts as { persist?: unknown }).persist;
    if (p === undefined) return true;
    if (typeof p === "boolean") return p;
    if (Array.isArray(p) && p.every((k) => typeof k === "string")) return [...p];
    throw new TypeError(`${api}("${name}"): persist must be true, false or a list of top-level field names`);
}

/** `tweak.globalStore`'s (`api`'s) `sync` option, checked: false keeps the store in this browser profile, out of the synced folder */
export function storeSync(name: string, opts: unknown, api = "tweak.globalStore"): boolean {
    const sync = (opts as { sync?: unknown } | null | undefined)?.sync;
    if (sync === undefined || typeof sync === "boolean") return sync !== false;
    throw new TypeError(`${api}("${name}"): sync must be true or false`);
}

/** a store's name and initial value, checked; `names` (name → the API that took it) holds each name once per tweak */
export function claimStoreName(names: Map<string, string>, api: string, name: unknown, initial: unknown): asserts name is string {
    if (typeof name !== "string" || !name) throw new TypeError(`${api}: the first argument must be the store's name (a non-empty string)`);
    const had = names.get(name);
    if (had) throw new Error(`${api}("${name}"): this tweak already has a store named "${name}" (${had}) — a name may be used once per tweak (call ${api} at top level and share the result)`);
    if (!initial || typeof initial !== "object" || Array.isArray(initial)) throw new TypeError(`${api}("${name}"): initial must be an object`);
}

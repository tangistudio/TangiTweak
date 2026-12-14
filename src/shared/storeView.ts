/**
 * What every store proxy shares (storeReplica.ts, siteStoreHost.ts,
 * siteStoreMirror.ts): reading a valtio proxy as JSON, splitting `initial`
 * into data and local (function/accessor) fields, and bringing a proxy to
 * a wanted state by writing only what differs.
 */
import { subscribe, unstable_enableOp, unstable_getInternalStates } from "valtio/vanilla";
import type { Json, StoreOp } from "./wire";
import { cloneJson, isPlainObject, jsonEqual } from "./storeOps";

// stores read valtio's mutation ops (off by default)
unstable_enableOp(true);

const { refSet } = unstable_getInternalStates();

export interface Template {
    json: Record<string, Json>;
    local: [string, PropertyDescriptor][];
}

export function isLocalField(obj: object, k: PropertyKey): boolean {
    const d = Object.getOwnPropertyDescriptor(obj, k);
    return !!d && (!("value" in d) || typeof d.value === "function");
}

/**
 * a mutation's value as JSON (reading through nested proxies), or throws why
 * it can't be. `changed.v` turns true when the JSON differs from `v` though
 * JSON holds it: an `undefined` field dropped, an `undefined` item or a hole
 * made null.
 */
export function toJson(v: unknown, seen = new Set<object>(), changed?: { v: boolean }): Json {
    if (v === null || typeof v === "string" || typeof v === "boolean") return v;
    if (typeof v === "number") {
        if (!Number.isFinite(v)) throw `${v} isn't JSON`;
        return v;
    }
    if (typeof v === "function") throw "a function can only be a top-level field (it stays local)";
    if (typeof v !== "object") throw `a ${typeof v} isn't JSON`;
    if (refSet.has(v)) throw "a ref() value isn't JSON";
    if (seen.has(v)) throw "a cycle isn't JSON";
    seen.add(v);
    try {
        if (Array.isArray(v)) {
            const out: Json[] = [];
            for (let i = 0; i < v.length; i++) {
                const x = i in v ? v[i] : undefined;
                if (x === undefined && changed) changed.v = true;
                out.push(x === undefined ? null : toJson(x, seen, changed));
            }
            return out;
        }
        if (!isPlainObject(v)) throw `a ${(v as any).constructor?.name || "non-plain object"} isn't JSON`;
        const out: Record<string, Json> = {};
        for (const k of Object.keys(v)) {
            const x = (v as any)[k];
            if (x !== undefined) out[k] = toJson(x, seen, changed);
            else if (changed) changed.v = true;
        }
        return out;
    } finally {
        seen.delete(v);
    }
}

/** an array grows through `length` by at most this many items (each becomes null) */
const MAX_LENGTH_GROWTH = 100_000;
const isIndex = (k: string): boolean => /^(0|[1-9]\d*)$/.test(k);
const STORE_JSON = "store values must be JSON: plain objects, arrays, strings, finite numbers, booleans and null";

/**
 * A store's own write (a valtio op, seen in sync: `subscribe(…, true)`) as
 * the ops that send it. First the proxy is made to show what JSON keeps, as
 * every other copy of the store will: `= undefined` deletes the field (an
 * array item becomes null), an array's holes and its growth through `length`
 * become null, `undefined` inside the value goes. A value JSON can't hold (a
 * Date, Map, class instance, NaN, a function below the top level…) is undone
 * and throws a TypeError at the write.
 *
 * @param root - The store's proxy.
 * @param fix - Runs a correction; the writes it makes aren't the user's (the caller doesn't take them as writes).
 * @param where - The store, for the error: `tweak.globalStore("prefs")`.
 * @returns The ops to send ([] for a write to a local field: a top-level function or getter).
 */
export function jsonWrite(root: any, op: any[], fix: (f: () => void) => void, where: string): StoreOp[] {
    const [kind, path] = op as [string, PropertyKey[]];
    if (!Array.isArray(path) || !path.length || path.some((k) => typeof k === "symbol")) return [];
    const keys = path.map(String);
    const key = keys[keys.length - 1];
    if (keys.length === 1 && isLocalField(root, key)) return [];
    if (keys.length === 1 && (kind === "set" || kind === "delete") && typeof op[2] === "function") return [];
    let parent = root;
    for (const k of keys.slice(0, -1)) parent = parent?.[k];
    if (!parent || typeof parent !== "object") return [];
    const inArray = Array.isArray(parent);
    // an item deleted or set to undefined: JSON has null there
    const nullItem = (): StoreOp[] => {
        fix(() => void (parent[key] = null));
        return [["set", keys, null]];
    };
    if (kind === "delete") return inArray && isIndex(key) ? nullItem() : inArray ? [] : [["del", keys]];
    if (kind !== "set") return [];
    const v = op[2];
    const prev = op[3];
    // an array's named property (`list.total = 3`) isn't JSON: no other copy would have it
    if (inArray && key !== "length" && !isIndex(key)) {
        if (v === undefined) return [];
        fix(() => {
            if (prev === undefined) delete parent[key];
            else parent[key] = prev;
        });
        throw new TypeError(`${where}: ${keys.join(".")}: an array holds only items, a named property on it isn't JSON — ${STORE_JSON}`);
    }
    if (inArray && key === "length") {
        const was = typeof prev === "number" ? prev : 0;
        if (typeof v !== "number" || v <= was) return [["set", keys, v]];
        if (v - was > MAX_LENGTH_GROWTH) {
            fix(() => void (parent.length = was));
            throw new TypeError(`${where}: ${keys.join(".")} = ${v}: an array grows by at most ${MAX_LENGTH_GROWTH} items through length (each is null) — push the values instead`);
        }
        fix(() => {
            for (let i = was; i < v; i++) parent[i] = null;
        });
        return Array.from({ length: v - was }, (_, i): StoreOp => ["set", [...keys.slice(0, -1), String(was + i)], null]);
    }
    if (v === undefined) {
        if (inArray && isIndex(key)) return nullItem();
        fix(() => void delete parent[key]);
        return [["del", keys]];
    }
    const changed = { v: false };
    let json: Json;
    try {
        json = toJson(v, new Set(), changed);
    } catch (why) {
        fix(() => {
            if (prev === undefined) delete parent[key];
            else parent[key] = prev;
            // a push that's undone leaves no hole
            if (inArray) {
                let n = parent.length;
                while (n && !(n - 1 in parent)) n--;
                if (n < parent.length) parent.length = n;
            }
        });
        const hint = v instanceof Date ? " (store date.toISOString() or date.getTime())" : v instanceof Map ? " (store an object, or [...map])" : v instanceof Set ? " (store [...set])" : "";
        throw new TypeError(`${where}: ${keys.join(".")}: ${why}${hint} — ${STORE_JSON}`);
    }
    // An object is stored as a copy of its JSON, as every other copy of the store has it. Valtio would keep the object
    // itself (a change made through the original then shows only here) and an object that's already in the store (or
    // in another store) as one object in two places, where every other copy has two: `x.left = x.right`.
    // The ops get their own copy: valtio swaps the stored one's insides for proxies.
    if (changed.v || (json !== null && typeof json === "object")) {
        const copy = cloneJson(json);
        fix(() => void (parent[key] = copy));
    }
    // a write past the end leaves holes: null, sent as their own writes (every copy applies the same ops, none pads by itself)
    if (inArray && isIndex(key)) {
        const i = Number(key);
        let j = i - 1;
        while (j >= 0 && !(j in parent)) j--;
        if (j < i - 1) {
            if (i - 1 - j > MAX_LENGTH_GROWTH) {
                fix(() => {
                    delete parent[key];
                    parent.length = j + 1;
                });
                throw new TypeError(`${where}: ${keys.join(".")}: a write leaves at most ${MAX_LENGTH_GROWTH} empty items before it (each is null) — push the values instead`);
            }
            fix(() => {
                for (let k = j + 1; k < i; k++) parent[k] = null;
            });
            const at = keys.slice(0, -1);
            return [...Array.from({ length: i - 1 - j }, (_, n): StoreOp => ["set", [...at, String(j + 1 + n)], null]), ["set", keys, json]];
        }
    }
    return [["set", keys, json]];
}

/** `initial` → its JSON data fields + its local (function/accessor) field descriptors */
export function splitInitial(name: string, initial: object, api = "tweak.globalStore"): Template {
    const json: Record<string, Json> = {};
    const local: [string, PropertyDescriptor][] = [];
    for (const k of Object.keys(initial)) {
        const d = Object.getOwnPropertyDescriptor(initial, k)!;
        if (!("value" in d) || typeof d.value === "function") {
            local.push([k, d]);
            continue;
        }
        if (d.value === undefined) continue;
        try {
            json[k] = toJson(d.value);
        } catch (why) {
            throw new TypeError(`${api}("${name}"): initial.${k}: ${why} — store values must be JSON (plain objects, arrays, strings, numbers, booleans, null)`);
        }
    }
    return { json, local };
}

/**
 * Bring `target` (a proxy) to `want` by writing only what differs. Local
 * fields are never touched; arrays shrink through `length`.
 */
export function writeDiff(target: any, want: Json): void {
    if (Array.isArray(target) && Array.isArray(want)) {
        for (let i = 0; i < want.length; i++) writeKey(target, String(i), want[i]);
        if (target.length > want.length) target.length = want.length;
        return;
    }
    if (!isPlainObject(want)) return;
    for (const k of Object.keys(target)) if (!Object.prototype.hasOwnProperty.call(want, k) && !isLocalField(target, k)) delete target[k];
    for (const k of Object.keys(want)) writeKey(target, k, (want as any)[k]);
}

function writeKey(target: any, k: string, want: Json): void {
    if (isLocalField(target, k)) return;
    const cur = target[k];
    const sameKind = (Array.isArray(cur) && Array.isArray(want)) || (isPlainObject(cur) && isPlainObject(want) && !refSet.has(cur));
    if (sameKind) writeDiff(cur, want);
    else if (!(Object.prototype.hasOwnProperty.call(target, k) && jsonEqual(cur, want))) target[k] = cloneJson(want);
}


/** a store copy nobody syncs (a request's throwaway copy) still holds JSON only, as {@link jsonWrite} keeps the others */
export function guardJson<T extends object>(p: T, where: string): T {
    let fixing = false;
    const fix = (f: () => void) => {
        fixing = true;
        try {
            f();
        } finally {
            fixing = false;
        }
    };
    subscribe(p, (ops) => !fixing && ops.forEach((op) => jsonWrite(p, op as any[], fix, where)), true);
    return p;
}

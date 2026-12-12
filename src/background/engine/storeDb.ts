/**
 * Each tweak's saved data (`tweak.storage` keys and its persisted stores,
 * `"$store:<name>"`) in IndexedDB "tangitweak-stores": one record per key,
 * keyed `[scriptId, key]`.
 *
 * It used to be one chrome.storage.local value per tweak (`resStore.<id>`).
 * chrome.storage can't change part of a value, so saving one store re-read and
 * rewrote every store the tweak had: about 95 ms for 1 MB and 480 ms for
 * 5 × 1 MB, measured in Chromium, against 5 ms for one 1 MB record here.
 *
 * The first open moves the old values over: copy, read back and compare, mark
 * the move done, then remove them. Until it's done every call waits; if
 * IndexedDB can't open before the move, the old values stay in use
 * (`"legacy"`) and the move is tried again on the next start.
 */
import { jsonEqual } from "../../shared/storeOps";
import { STORAGE_KEYS } from "../storageRegistry";
import { localGet } from "./dataFiles";
import { logger } from "../../shared/debugLog";

const DB = "tangitweak-stores";
const KV = "kv";
const PREFIX = STORAGE_KEYS.SCRIPT_STORE_PREFIX;
const MOVED = STORAGE_KEYS.STORES_IN_IDB;

export type StoreBackend = "idb" | "legacy";
type Key = [string, string];

let db: IDBDatabase | null = null;
let starting: Promise<StoreBackend> | null = null;

function done(tx: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
}

function openDb(): Promise<IDBDatabase> {
    return new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(DB, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(KV);
        req.onsuccess = () => {
            const d = req.result;
            // closed under us (storage cleared, the browser's choice): open again on the next call
            d.onclose = () => {
                db = null;
                starting = null;
            };
            resolve(d);
        };
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error("IndexedDB open blocked"));
    });
}

const scriptRange = (scriptId: string) => IDBKeyRange.bound([scriptId], [scriptId, []]);

function localSet(items: Record<string, unknown>): Promise<void> {
    return new Promise((resolve, reject) =>
        chrome.storage.local.set(items, () => {
            const err = chrome.runtime?.lastError;
            if (err) reject(new Error(err.message));
            else resolve();
        })
    );
}

function localRemove(keys: string[]): Promise<void> {
    return new Promise((resolve) => chrome.storage.local.remove(keys, () => (void chrome.runtime?.lastError, resolve())));
}

async function oldKeys(): Promise<string[]> {
    const local: any = (globalThis as any).chrome?.storage?.local;
    const keys: string[] = typeof local?.getKeys === "function" ? await local.getKeys() : Object.keys(await localGet(null));
    return keys.filter((k) => k.startsWith(PREFIX));
}

/** copies one tweak's `resStore.<id>` value; throws unless the copy reads back equal */
async function moveOne(d: IDBDatabase, scriptId: string, value: Record<string, unknown>): Promise<void> {
    const tx = d.transaction(KV, "readwrite");
    const s = tx.objectStore(KV);
    // a copy left by a move that stopped part way: replaced whole
    s.delete(scriptRange(scriptId));
    for (const [k, v] of Object.entries(value)) if (v !== undefined) s.put(v, [scriptId, k] satisfies Key);
    await done(tx);
    const back = await readScript(d, scriptId);
    const want = Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined));
    if (!jsonEqual(back, want)) throw new Error(`the copy of ${PREFIX}${scriptId} doesn't match`);
}

async function moveOld(d: IDBDatabase): Promise<void> {
    const keys = await oldKeys();
    if ((await localGet(MOVED))[MOVED] !== 1) {
        for (const key of keys) {
            const value = (await localGet(key))[key];
            if (value && typeof value === "object" && !Array.isArray(value)) await moveOne(d, key.slice(PREFIX.length), value);
        }
        await localSet({ [MOVED]: 1 });
    }
    // after the mark (or left by a move that stopped before removing them): stale copies
    if (keys.length) await localRemove(keys);
}

/** where tweak data lives this run; the first call moves `resStore.*` over */
export function backend(): Promise<StoreBackend> {
    starting ??= (async (): Promise<StoreBackend> => {
        const moved = async () => (await localGet(MOVED))[MOVED] === 1;
        if (typeof indexedDB === "undefined") {
            if (await moved()) throw new Error("tweak data is in IndexedDB, which isn't available here");
            return "legacy";
        }
        let d: IDBDatabase;
        try {
            d = await openDb();
        } catch (e) {
            if (await moved()) throw e;
            return "legacy";
        }
        try {
            await moveOld(d);
        } catch (e) {
            if (await moved()) throw e;
            d.close();
            logger("stores").warn("tweak data stays in chrome.storage.local this run: moving it to IndexedDB failed", { error: e });
            return "legacy";
        }
        db = d;
        return "idb";
    })().catch((e) => {
        starting = null;
        throw e;
    });
    return starting;
}

async function ready(): Promise<IDBDatabase> {
    if (db) return db;
    if ((await backend()) !== "idb" || !db) throw new Error("tweak data isn't in IndexedDB this run");
    return db;
}

async function readScript(d: IDBDatabase, scriptId: string): Promise<Record<string, any>> {
    const tx = d.transaction(KV, "readonly");
    const s = tx.objectStore(KV);
    const keys = s.getAllKeys(scriptRange(scriptId));
    const values = s.getAll(scriptRange(scriptId));
    await done(tx);
    const out: Record<string, any> = {};
    keys.result.forEach((k, i) => (out[(k as Key)[1]] = values.result[i]));
    return out;
}

export async function getAll(scriptId: string): Promise<Record<string, any>> {
    return readScript(await ready(), scriptId);
}

export async function get(scriptId: string, key: string): Promise<any> {
    const tx = (await ready()).transaction(KV, "readonly");
    const req = tx.objectStore(KV).get([scriptId, key] satisfies Key);
    await done(tx);
    return req.result;
}

/** `value` is copied when this is called (once the database is open), so later changes to it aren't saved */
export async function set(scriptId: string, key: string, value: unknown): Promise<void> {
    const tx = (await ready()).transaction(KV, "readwrite");
    tx.objectStore(KV).put(value, [scriptId, key] satisfies Key);
    await done(tx);
}

export async function remove(scriptId: string, key: string): Promise<void> {
    const tx = (await ready()).transaction(KV, "readwrite");
    tx.objectStore(KV).delete([scriptId, key] satisfies Key);
    await done(tx);
}

/** every tweak's keys, by script id (the storage overview) */
export async function all(): Promise<Record<string, Record<string, any>>> {
    const tx = (await ready()).transaction(KV, "readonly");
    const s = tx.objectStore(KV);
    const keys = s.getAllKeys();
    const values = s.getAll();
    await done(tx);
    const out: Record<string, Record<string, any>> = {};
    keys.result.forEach((k, i) => {
        const [sid, key] = k as Key;
        (out[sid] ??= {})[key] = values.result[i];
    });
    return out;
}

/** drops every key of these scripts (deleted tweaks' leftovers) */
export async function removeScripts(scriptIds: string[]): Promise<void> {
    if (!scriptIds.length) return;
    const tx = (await ready()).transaction(KV, "readwrite");
    const s = tx.objectStore(KV);
    for (const id of scriptIds) s.delete(scriptRange(id));
    await done(tx);
}

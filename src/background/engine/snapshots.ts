/**
 * Store snapshots (storeOwner.ts) live in IndexedDB, not chrome.storage.session:
 * Chrome handles a session write on the browser's UI thread, where it sizes
 * and compares each whole value, so a busy tweak's snapshots (megabytes a
 * minute) slowed the whole browser. IndexedDB writes run on a background thread.
 *
 * They last one browser session, like session storage did: a marker in
 * chrome.storage.session survives a service-worker restart (keep the
 * snapshots) but not a browser restart or an extension reload or update
 * (clear them, or old snapshots would replace what tweaks saved since).
 */
import { STORAGE_KEYS } from "../storageRegistry";

const DB = "tangitweak-snapshots";
const STORE = "snapshots";
const MARK = STORAGE_KEYS.SESSION_SNAPSHOTS_MARK;

let db: IDBDatabase | null = null;
let opening: Promise<IDBDatabase> | null = null;

function done(tx: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
}

function open(): Promise<IDBDatabase> {
    opening ??= (async () => {
        const d = await new Promise<IDBDatabase>((resolve, reject) => {
            const req = indexedDB.open(DB, 1);
            req.onupgradeneeded = () => req.result.createObjectStore(STORE);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        if (!(await chrome.storage.session.get(MARK))?.[MARK]) {
            const tx = d.transaction(STORE, "readwrite");
            tx.objectStore(STORE).clear();
            await done(tx);
            await chrome.storage.session.set({ [MARK]: 1 });
        }
        d.onclose = () => (db = opening = null);
        return (db = d);
    })().catch((e) => {
        opening = null;
        throw e;
    });
    return opening;
}

export async function getMany(keys: string[]): Promise<Record<string, unknown>> {
    const tx = (db ?? (await open())).transaction(STORE, "readonly");
    const s = tx.objectStore(STORE);
    const out: Record<string, unknown> = {};
    for (const k of keys) {
        const req = s.get(k);
        req.onsuccess = () => {
            if (req.result !== undefined) out[k] = req.result;
        };
    }
    await done(tx);
    return out;
}

export async function get(key: string): Promise<unknown> {
    return (await getMany([key]))[key];
}

const prefixRange = (prefix: string) => IDBKeyRange.bound(prefix, prefix + "\uffff");

/**
 * Removes every key starting with one of `clearPrefixes`, then puts `items`, in
 * one transaction. Copies `items` before it returns (put() does; before the
 * database is open, done here): later changes to them aren't saved.
 */
export async function setMany(items: Record<string, unknown>, clearPrefixes: string[] = []): Promise<void> {
    const values = db ? items : structuredClone(items);
    const tx = (db ?? (await open())).transaction(STORE, "readwrite");
    const s = tx.objectStore(STORE);
    for (const p of clearPrefixes) s.delete(prefixRange(p));
    for (const [k, v] of Object.entries(values)) s.put(v, k);
    await done(tx);
}

/** for each prefix, the values of the keys starting with it, in key order */
export async function getPrefixed(prefixes: string[]): Promise<unknown[][]> {
    const tx = (db ?? (await open())).transaction(STORE, "readonly");
    const s = tx.objectStore(STORE);
    const reqs = prefixes.map((p) => s.getAll(prefixRange(p)));
    await done(tx);
    return reqs.map((r) => r.result);
}

export async function remove(keys: string | string[]): Promise<void> {
    const tx = (db ?? (await open())).transaction(STORE, "readwrite");
    const s = tx.objectStore(STORE);
    for (const k of typeof keys === "string" ? [keys] : keys) s.delete(k);
    await done(tx);
}

/** every snapshot entry, for the storage overview */
export async function all(): Promise<Record<string, unknown>> {
    const tx = (db ?? (await open())).transaction(STORE, "readonly");
    const s = tx.objectStore(STORE);
    const keys = s.getAllKeys();
    const values = s.getAll();
    await done(tx);
    const out: Record<string, unknown> = {};
    keys.result.forEach((k, i) => (out[String(k)] = values.result[i]));
    return out;
}

/**
 * Each tweak's saved data (`tweak.storage` keys and its persisted stores,
 * `"$store:<name>"`) in IndexedDB "tangitweak-stores": one record per key,
 * keyed `[scriptId, key]`.
 *
 * It used to be one chrome.storage.local value per tweak (`resStore.<id>`).
 * chrome.storage can't change part of a value, so saving one store re-read and
 * rewrote every store the tweak had: about 95 ms for 1 MB and 480 ms for
 * 5 × 1 MB, measured in Chromium, against 5 ms for one 1 MB record here.
 * Old `resStore.*` values are copied here once (scriptStore's legacyCopied:
 * the keys IndexedDB doesn't have yet) and kept.
 */

const DB = "tangitweak-stores";
const KV = "kv";

type Key = [string, string];

let db: IDBDatabase | null = null;
let opening: Promise<IDBDatabase> | null = null;

function done(tx: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
}

function openDb(): Promise<IDBDatabase> {
    return new Promise<IDBDatabase>((resolve, reject) => {
        if (typeof indexedDB === "undefined") return reject(new Error("tweak data is in IndexedDB, which isn't available here"));
        const req = indexedDB.open(DB, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(KV);
        req.onsuccess = () => {
            const d = req.result;
            // closed under us (storage cleared, the browser's choice): open again on the next call
            d.onclose = () => {
                db = null;
                opening = null;
            };
            resolve(d);
        };
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error("IndexedDB open blocked"));
    });
}

const scriptRange = (scriptId: string) => IDBKeyRange.bound([scriptId], [scriptId, []]);

async function ready(): Promise<IDBDatabase> {
    if (db) return db;
    opening ??= openDb().then(
        (d) => (db = d),
        (e) => {
            opening = null;
            throw e;
        }
    );
    return opening;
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

/** a script's keys, without their values */
export async function keys(scriptId: string): Promise<string[]> {
    const tx = (await ready()).transaction(KV, "readonly");
    const req = tx.objectStore(KV).getAllKeys(scriptRange(scriptId));
    await done(tx);
    return (req.result as Key[]).map((k) => k[1]);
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

/** writes the keys of `values` the script doesn't have yet, in one transaction; how many it wrote */
export async function addMissing(scriptId: string, values: Record<string, unknown>): Promise<number> {
    const tx = (await ready()).transaction(KV, "readwrite");
    const s = tx.objectStore(KV);
    let added = 0;
    const keys = s.getAllKeys(scriptRange(scriptId));
    keys.onsuccess = () => {
        const have = new Set((keys.result as Key[]).map((k) => k[1]));
        for (const [key, v] of Object.entries(values)) {
            if (have.has(key) || v === undefined) continue;
            s.put(v, [scriptId, key] satisfies Key);
            added++;
        }
    };
    await done(tx);
    return added;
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

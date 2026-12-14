/**
 * Each tweak's own saved data: its `tweak.storage` keys and its persisted
 * stores (`"$store:<name>"`), in IndexedDB (engine/storeDb), one record per
 * key. Writes of one tweak go one at a time; the Editor hears which tweaks'
 * data changed. Data saved before the move to IndexedDB is copied over once
 * (see {@link legacyCopied}).
 */
import { logger } from "../../shared/debugLog";
import { STORAGE_KEYS } from "../storageRegistry";
import { StorageUnavailableError, localRead } from "./dataFiles";
import { broadcastToUi } from "./logs";
import * as storeDb from "./storeDb";

export async function scriptStorageGet(scriptId: string, key: string): Promise<any> {
    await legacyCopied();
    return storeDb.get(scriptId, key);
}

/** every key of a script's storage (tweak.storage and the `$store:` persistence) */
export async function scriptStorageAll(scriptId: string): Promise<Record<string, any>> {
    await legacyCopied();
    return storeDb.getAll(scriptId);
}

/** {@link scriptStorageAll}'s keys, without reading the values */
export async function scriptStorageKeys(scriptId: string): Promise<string[]> {
    await legacyCopied();
    return storeDb.keys(scriptId);
}

/** a chrome.storage.local call, by callback or promise (either answers); its error rejects */
function localCall<T = void>(call: (cb: (v: T) => void) => unknown): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        let settled = false;
        const finish = (v: T, error?: unknown) => {
            if (settled) return;
            settled = true;
            const err = error ?? chrome.runtime?.lastError;
            if (err) reject(new StorageUnavailableError(`chrome.storage.local failed: ${(err as any)?.message ?? err}`));
            else resolve(v);
        };
        const ret: any = call((v) => finish(v));
        if (ret && typeof ret.then === "function") ret.then((v: T) => finish(v), (e: unknown) => finish(undefined as T, e ?? "failed"));
    });
}

const LEGACY_PREFIX = STORAGE_KEYS.SCRIPT_STORE_PREFIX;
const COPIED_KEY = STORAGE_KEYS.STORES_COPIED;
let copying: Promise<void> | null = null;

/**
 * Tweak data saved before it moved to IndexedDB (one `resStore.<id>` value
 * per tweak in chrome.storage.local) is copied over once: each key IndexedDB
 * doesn't have yet. The old values stay, so going back to an older version
 * still finds them. Every read and write of tweak data waits for it: a store
 * that loaded first would start from `initial` and save that over the copy.
 * When a read fails, nothing is marked done and the tweak data can't be read
 * (the stores refuse changes) until it's tried again and works.
 */
function legacyCopied(): Promise<void> {
    if (!copying) {
        const p = (copying = copyLegacy());
        p.catch(() => {
            if (copying === p) copying = null;
        });
    }
    return copying;
}

async function copyLegacy(): Promise<void> {
    if (!(globalThis as any).chrome?.storage?.local) return;
    if ((await localRead(COPIED_KEY))[COPIED_KEY] === true) return;
    const local: any = chrome.storage.local;
    // getKeys: Chrome 130+ (reading everything would read the scripts too)
    const keys = typeof local.getKeys === "function" ? await localCall<string[]>((cb) => local.getKeys(cb)) : Object.keys(await localRead(null));
    if (!Array.isArray(keys)) throw new StorageUnavailableError("chrome.storage.local read failed: no answer");
    let tweaks = 0;
    for (const key of keys.filter((k) => k.startsWith(LEGACY_PREFIX))) {
        const old = (await localRead(key))[key];
        if (!old || typeof old !== "object" || Array.isArray(old)) continue;
        if (await storeDb.addMissing(key.slice(LEGACY_PREFIX.length), old)) tweaks++;
    }
    await localCall((cb) => local.set({ [COPIED_KEY]: true }, cb));
    if (tweaks) logger("storage").info(`copied the saved data of ${tweaks} tweak(s) from chrome.storage.local to IndexedDB (the old copies stay)`);
}

// the Editor shows saved stores as files in the tweaks' data folder: it reads again the ones of the tweaks named
let changedTimer: ReturnType<typeof setTimeout> | null = null;
const changedScripts = new Set<string>();
function tweakDataChanged(scriptId: string): void {
    changedScripts.add(scriptId);
    changedTimer ??= setTimeout(() => {
        changedTimer = null;
        const scriptIds = [...changedScripts];
        changedScripts.clear();
        broadcastToUi({ type: "tweakDataChanged", scriptIds });
    }, 250);
}

// Writes of one script go one at a time, so a set and a delete of one key keep their order.
const storageWrites = new Map<string, Promise<unknown>>();
function oneStorageWrite(scriptId: string, fn: () => Promise<void>): Promise<void> {
    const run = (storageWrites.get(scriptId) ?? Promise.resolve()).then(fn).then(() => tweakDataChanged(scriptId));
    const tail = run.catch(() => {});
    storageWrites.set(scriptId, tail);
    void tail.then(() => {
        if (storageWrites.get(scriptId) === tail) storageWrites.delete(scriptId);
    });
    return run;
}

/**
 * Saves one key. The value is kept as JSON (a Date becomes its string, a Map `{}`),
 * as chrome.storage did; `plainJson` skips that copy for values that already are
 * (the stores' own saves, up to 1 MB each).
 */
export function scriptStorageSet(scriptId: string, key: string, value: any, plainJson = false): Promise<void> {
    if (!plainJson) {
        const text = JSON.stringify(value);
        if (text === undefined) return scriptStorageDelete(scriptId, key);
        value = JSON.parse(text);
    }
    return oneStorageWrite(scriptId, () => legacyCopied().then(() => storeDb.set(scriptId, key, value)));
}

export function scriptStorageDelete(scriptId: string, key: string): Promise<void> {
    return oneStorageWrite(scriptId, () => legacyCopied().then(() => storeDb.remove(scriptId, key)));
}

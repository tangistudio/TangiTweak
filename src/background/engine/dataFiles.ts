/**
 * The data file store (chrome.storage.local `resDataFiles`) as the
 * compilers see it: a snapshot of every data file's path and text, loaded
 * before the strategies (re)compile. Changes go through scriptStore (they
 * recompile the importers).
 */
import type { DataFileSource } from "../../shared/compile";
import { STORAGE_KEYS } from "../storageRegistry";

/** a JSON or SVG file scripts import (`import limits from "./mock/rate-limits.json"`, an .svg as its markup); it never runs */
export interface DataFile {
    id: string;
    /** path with `.json`/`.svg`, `/`-separated (`mock/rate-limits.json`) */
    path: string;
    text: string;
    savedAt: number;
}

export const DATA_FILES_KEY = STORAGE_KEYS.DATA_FILES;
/** explicit folder paths (empty ones included); folders with contents are implied */
export const FOLDERS_KEY = STORAGE_KEYS.FOLDERS;
/** largest data file (characters) */
export const MAX_DATA_FILE = 5 * 1024 * 1024;

let snapshot: DataFileSource[] = [];
let sig = "";
let loaded = false;

function hash(s: string): string {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = (((h << 5) + h + s.charCodeAt(i)) | 0) >>> 0;
    return h.toString(36);
}

/** replace the snapshot with the stored data files */
export function setDataFilesSnapshot(byId: { [id: string]: DataFile }): void {
    snapshot = Object.values(byId)
        .map((d) => ({ path: d.path, text: d.text }))
        .sort((a, b) => (a.path < b.path ? -1 : 1));
    sig = hash(JSON.stringify(snapshot.map((d) => [d.path, d.text.length, hash(d.text)])));
    loaded = true;
}

/** chrome.storage.local.get by callback or promise, whichever the API (or a test's mock) answers with; a failed read answers {} (for reads whose absence is harmless) */
export function localGet(keys: string | string[] | null): Promise<Record<string, any>> {
    if (!(globalThis as any).chrome?.storage?.local) return Promise.resolve({});
    return new Promise((resolve) => {
        let settled = false;
        const finish = (d: any) => {
            if (settled) return;
            settled = true;
            void chrome.runtime?.lastError;
            resolve(d || {});
        };
        const ret: any = chrome.storage.local.get(keys as any, finish);
        if (ret && typeof ret.then === "function") void ret.then(finish, () => finish({}));
    });
}

/** chrome.storage.local couldn't be read: nothing is known about what it holds (not the same as nothing stored) */
export class StorageUnavailableError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "StorageUnavailableError";
    }
}

function localGetOnce(keys: string | string[] | null): Promise<Record<string, any>> {
    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (d: any, error?: unknown) => {
            if (settled) return;
            settled = true;
            const err = error ?? chrome.runtime?.lastError;
            if (err || !d || typeof d !== "object") reject(new StorageUnavailableError(`chrome.storage.local read failed: ${(err as any)?.message ?? err ?? "no answer"}`));
            else resolve(d);
        };
        try {
            const ret: any = chrome.storage.local.get(keys as any, (d: any) => finish(d));
            if (ret && typeof ret.then === "function") void ret.then((d: any) => finish(d), (e: unknown) => finish(undefined, e ?? "rejected"));
        } catch (e) {
            finish(undefined, e);
        }
    });
}

/**
 * chrome.storage.local.get for a read whose result decides what to write or
 * delete: a failed read (retried twice) rejects with a
 * {@link StorageUnavailableError} instead of answering {} — an empty answer
 * would look like "nothing stored", and the write after it would drop what
 * is.
 */
export async function localRead(keys: string | string[] | null): Promise<Record<string, any>> {
    if (!(globalThis as any).chrome?.storage?.local) return {};
    for (let attempt = 0; ; attempt++) {
        try {
            return await localGetOnce(keys);
        } catch (e) {
            if (attempt >= 2) throw e;
            await new Promise((r) => setTimeout(r, 50 * 4 ** attempt));
        }
    }
}

/** read the store into the snapshot */
export async function loadDataFiles(): Promise<DataFileSource[]> {
    const got = await localRead([DATA_FILES_KEY]);
    setDataFilesSnapshot(got[DATA_FILES_KEY] || {});
    return snapshot;
}

/** the snapshot, loading it first if this context never did */
export async function ensureDataFiles(): Promise<DataFileSource[]> {
    return loaded ? snapshot : loadDataFiles();
}

/** the data files as last loaded */
export function dataFilesSnapshot(): DataFileSource[] {
    return snapshot;
}

/** signature of the snapshot (MV3: does the sandbox have these data files?) */
export function dataFilesSig(): string {
    return sig;
}

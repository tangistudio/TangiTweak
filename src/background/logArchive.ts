/**
 * Saved log: the background's Log and debug lines also go to IndexedDB, so
 * lines from before a browser crash or a service-worker restart are still in
 * the diagnostics report. Writes are batched; an error is written right away.
 * A heartbeat (perfMonitor) says what the last background was doing.
 */
import type { Heartbeat } from "./perfMonitor";
import type { LogTags } from "../shared/debugLog";

export interface SavedLine {
    at: number;
    level: string;
    text: string;
    /** tab, tweak, frame…; lines saved by older versions have none (their text began with "tab=X script=Y") */
    tags?: LogTags;
}

const DB = "tangitweak-log";
const STORE = "lines";
const META = "meta";
const KEEP = 5000;
const FLUSH_MS = 500;
const TEXT_CAP = 2000;

/** when this background (service worker) started: older saved lines came before a restart */
export const startedAt = Date.now();

let queue: SavedLine[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;
let db: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
    db ??= new Promise((resolve, reject) => {
        const req = indexedDB.open(DB, 2);
        req.onupgradeneeded = () => {
            const d = req.result;
            if (!d.objectStoreNames.contains(STORE)) d.createObjectStore(STORE, { autoIncrement: true });
            if (!d.objectStoreNames.contains(META)) d.createObjectStore(META);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
    return db;
}

function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void, store = STORE): Promise<T | undefined> {
    return open().then(
        (d) =>
            new Promise((resolve, reject) => {
                const tx = d.transaction(store, mode);
                const req = fn(tx.objectStore(store));
                tx.oncomplete = () => resolve(req ? req.result : undefined);
                tx.onerror = () => reject(tx.error);
            })
    );
}

export function saveLine(level: string, text: string, at = Date.now(), tags?: LogTags): void {
    if (typeof indexedDB === "undefined") return;
    const t = tags && Object.keys(tags).length ? tags : undefined;
    queue.push({ at, level, text: text.length > TEXT_CAP ? text.slice(0, TEXT_CAP) + "…" : text, ...(t ? { tags: t } : {}) });
    if (level === "error") {
        void flushSaved();
    } else {
        timer ??= setTimeout(() => void flushSaved(), FLUSH_MS);
    }
}

export async function flushSaved(): Promise<void> {
    if (timer) clearTimeout(timer);
    timer = null;
    const batch = queue;
    queue = [];
    if (!batch.length) return;
    try {
        await run("readwrite", (s) => {
            let last: IDBRequest<IDBValidKey> | null = null;
            for (const line of batch) last = s.add(line);
            // keys count up from 1: drop all but the newest KEEP
            last!.onsuccess = () => {
                const key = last!.result as number;
                if (key > KEEP) s.delete(IDBKeyRange.upperBound(key - KEEP));
            };
        });
    } catch {
        // a lost batch only costs log lines
    }
}

/** Saved lines older than `before` (default: from before this background started). */
export async function savedLines(before = startedAt): Promise<SavedLine[]> {
    if (typeof indexedDB === "undefined") return [];
    try {
        const all = ((await run("readonly", (s) => s.getAll())) as SavedLine[]) || [];
        return all.filter((l) => l.at < before);
    } catch {
        return [];
    }
}

export async function clearSaved(): Promise<void> {
    queue = [];
    if (typeof indexedDB === "undefined") return;
    try {
        await run("readwrite", (s) => s.clear());
    } catch {}
}

export async function saveHeartbeat(hb: Heartbeat): Promise<void> {
    if (typeof indexedDB === "undefined") return;
    try {
        await run("readwrite", (s) => s.put(hb, "heartbeat"), META);
    } catch {}
}

/** the previous background's last heartbeat; read it before this one saves its own */
export async function lastHeartbeat(): Promise<Heartbeat | undefined> {
    if (typeof indexedDB === "undefined") return undefined;
    try {
        return (await run("readonly", (s) => s.get("heartbeat"), META)) as Heartbeat | undefined;
    } catch {
        return undefined;
    }
}

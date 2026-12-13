/**
 * Chrome's extension event objects (`chrome.runtime.onMessage` and the like)
 * and the storage areas' data, for the fake browser (test/fakeBrowser/browser.ts).
 */

/** `addListener` / `removeListener` / `hasListener`; `dispatch` calls each listener in order */
export class FakeEvent<F extends (...args: any[]) => any = (...args: any[]) => any> {
    readonly listeners: F[] = [];
    addListener = (fn: F): void => {
        if (!this.listeners.includes(fn)) this.listeners.push(fn);
    };
    removeListener = (fn: F): void => {
        const i = this.listeners.indexOf(fn);
        if (i >= 0) this.listeners.splice(i, 1);
    };
    hasListener = (fn: F): boolean => this.listeners.includes(fn);
    hasListeners = (): boolean => this.listeners.length > 0;
    /** calls the listeners with `args` (one throwing doesn't stop the rest); returns what each returned */
    dispatch(...args: Parameters<F>): ReturnType<F>[] {
        const out: ReturnType<F>[] = [];
        for (const fn of [...this.listeners]) {
            try {
                out.push(fn(...args));
            } catch (e) {
                reportListenerError(e);
            }
        }
        return out;
    }
}

let onListenerError: (e: unknown) => void = (e) => console.error("[fake browser] listener threw:", e);
export const reportListenerError = (e: unknown): void => onListenerError(e);
export function setListenerErrorHandler(fn: (e: unknown) => void): void {
    onListenerError = fn;
}

/** what chrome.storage.onChanged reports: `{ key: { oldValue?, newValue? } }` */
export type StorageChanges = Record<string, { oldValue?: unknown; newValue?: unknown }>;

/** Chrome serializes storage values as JSON-ish: what comes back is a copy */
const copy = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

/**
 * chrome.storage.local / session / sync's data. Every change is handed to
 * `changed` (the browser reports it on each context's onChanged, after the call).
 */
export class StorageData {
    readonly data = new Map<string, unknown>();
    constructor(
        readonly name: "local" | "session" | "sync",
        private readonly changed: (area: string, changes: StorageChanges) => void
    ) {}

    get(keys?: unknown): Record<string, unknown> {
        const out: Record<string, unknown> = {};
        if (keys == null) for (const [k, v] of this.data) out[k] = copy(v);
        else if (typeof keys === "string") {
            if (this.data.has(keys)) out[keys] = copy(this.data.get(keys));
        } else if (Array.isArray(keys)) {
            for (const k of keys) if (this.data.has(k)) out[k] = copy(this.data.get(k));
        } else {
            for (const [k, dflt] of Object.entries(keys as object)) out[k] = this.data.has(k) ? copy(this.data.get(k)) : dflt;
        }
        return out;
    }

    set(items: Record<string, unknown>): void {
        const changes: StorageChanges = {};
        for (const [k, v] of Object.entries(items)) {
            if (v === undefined) continue;
            const next = copy(v);
            const prev = this.data.get(k);
            if (this.data.has(k) && JSON.stringify(prev) === JSON.stringify(next)) continue;
            changes[k] = { ...(this.data.has(k) ? { oldValue: prev } : {}), newValue: next };
            this.data.set(k, next);
        }
        this.report(changes);
    }

    remove(keys: string | string[]): void {
        const changes: StorageChanges = {};
        for (const k of Array.isArray(keys) ? keys : [keys]) {
            if (!this.data.has(k)) continue;
            changes[k] = { oldValue: this.data.get(k) };
            this.data.delete(k);
        }
        this.report(changes);
    }

    clear(): void {
        const changes: StorageChanges = {};
        for (const [k, v] of this.data) changes[k] = { oldValue: v };
        this.data.clear();
        this.report(changes);
    }

    bytesInUse(keys?: string | string[] | null): number {
        const pick = keys == null ? [...this.data.keys()] : Array.isArray(keys) ? keys : [keys];
        return pick.reduce((n, k) => n + (this.data.has(k) ? k.length + JSON.stringify(this.data.get(k)).length : 0), 0);
    }

    private report(changes: StorageChanges): void {
        if (Object.keys(changes).length) this.changed(this.name, changes);
    }
}

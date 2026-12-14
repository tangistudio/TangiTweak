/**
 * The `tweak.globalStore` owner (background): the one true state of every script's
 * stores. Replicas declare and change stores over wire endpoints
 * (src/shared/storeReplica.ts); the owner validates each change, applies
 * it, bumps the store's rev and patches every replica of the script.
 *
 * Persistence: a store's persisted fields go to the script's storage under
 * `"$store:<name>"` (write-behind); MV3 also snapshots the full state to
 * IndexedDB (snapshots.ts, kept for one browser session) so a service-worker
 * restart resumes at the same rev. A snapshot is a full copy of the store
 * plus, when `sessionLogGet` is given, the ops applied since, saved in
 * batches: a busy large store then writes only what changed, with a full
 * copy at least once a minute or when the ops reach half the store's size.
 * `"$store:"` alone (no store has an empty
 * name) lists the `{ sync: false }` stores, which `exportPersisted` (the
 * synced folder) leaves out.
 *
 * `tweak.pageStore`: a declare with `scope: "page"` sets the template; each
 * page's copy is made from it when a context first uses it on that page
 * (rev 0) and dropped when the page ends (`dropPage`). Copies are keyed
 * `storeKey(name, page)` and never persisted (MV3: snapshots only).
 */
import type { Endpoint, Json, StoreOp, StorePersist, StoreSnapshot } from "../../shared/wire";
import { STORE_CAP_MAX_BYTES, STORE_MAX_BYTES, type StoreScope, applyOps, overLimit, opsMaxGrowth, badPath, badValue, cloneJson, isPlainObject, isTabScope, jsonBytes, jsonEqual, missingOps, persistedPart, splitStoreKey, storeKey, tabScopeId, tabScopeOfPage } from "../../shared/storeOps";
import { STORAGE_KEYS } from "../storageRegistry";

export const STORE_KEY_PREFIX = "$store:";
/** the script's `{ sync: false }` store names, saved with its stores (no store has an empty name) */
const LOCAL_KEY = STORE_KEY_PREFIX;
const SESSION_PREFIX = STORAGE_KEYS.SESSION_STORES_PREFIX;
const RING = 256;
const page = (p: unknown): string | undefined => (typeof p === "string" && p ? p : undefined);
/** how often a script's saved state is read before its stores are unavailable */
const LOAD_TRIES = 3;
/** a read that failed answers the ops for this long; the next one reads again */
const LOAD_RETRY_AFTER_MS = 1000;

/** a store refused a value (not JSON, over the size limit, a page that ended): the caller's input, not a failure */
export class StoreRefusedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "StoreRefusedError";
    }
}

/**
 * A script's saved store state couldn't be read: its stores refuse every
 * operation (nothing is answered from, or written over, state that wasn't
 * read) until a later operation reads it.
 */
export class StoreUnavailableError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "StoreUnavailableError";
    }
}

export interface OwnerStoreInfo {
    name: string;
    scope: "global" | "tab" | "page";
    page?: string;
    rev: number;
    persist?: StorePersist;
    data: Json;
    hasTemplate: boolean;
}

export interface StoreOwnerDeps {
    /** the script's storage object (`tweak.storage`), where `$store:<name>` keys live */
    storageAll(scriptId: string): Promise<Record<string, any>>;
    /** the keys of that object, without reading their values; absent: read with `storageAll` */
    storageKeys?(scriptId: string): Promise<string[]>;
    storageSet(scriptId: string, key: string, value: unknown): Promise<void>;
    storageDelete?(scriptId: string, key: string): Promise<void>;
    /** store snapshots, kept for one browser session (MV3: snapshots.ts); absent: state lives as long as this context */
    sessionGet?(key: string): Promise<any>;
    sessionGetMany?(keys: string[]): Promise<Record<string, any>>;
    sessionSet?(key: string, value: unknown): Promise<void>;
    /** with `clearPrefixes`: first removes every key starting with one of them, in the same transaction */
    sessionSetMany?(items: Record<string, unknown>, clearPrefixes?: string[]): Promise<void>;
    /** for each prefix, the values of the keys starting with it, in key order; enables op batches */
    sessionLogGet?(prefixes: string[]): Promise<unknown[][]>;
    sessionRemove?(keys: string | string[]): Promise<void>;
    log?(scriptId: string, msg: string, level: "info" | "warn" | "error"): void;
    /** a script's changed stores were snapshotted: `syncMs` blocked the thread, `ms` until saved */
    onSessionWrite?(scriptId: string, w: { stores: string[]; bytes: number; syncMs: number; ms: number }): void;
    /** a page still shows (src/background/engine/pages.ts); absent: every page does */
    pageAlive?(page: string): boolean;
    /** awaited before the first op (the pages restored) */
    ready?(): Promise<unknown>;
    persistDelayMs?: number;
    sessionDelayMs?: number;
}

const sessionEntryKey = (scriptId: string, key: string): string => `${SESSION_PREFIX}${scriptId}.${key}`;
/** a store's op batches: `<entry key>\u0001<first rev, zero-padded>`, so key order is rev order */
const sessionLogPrefix = (scriptId: string, key: string): string => `${sessionEntryKey(scriptId, key)}\u0001`;
const sessionLogKey = (scriptId: string, key: string, rev: number): string => sessionLogPrefix(scriptId, key) + String(rev).padStart(12, "0");
const FULL_COPY_MS = 60_000;

interface Entry {
    rev: number;
    data: Json;
    persist: StorePersist | undefined;
    ring: string[];
    /** endpoints subscribed to this store (others get only their own script's L1 broadcast) */
    subs: Set<Endpoint>;
    /** cached serialized size (exact after measure, upper bound between recalibrations) */
    bytes?: number;
    opsSinceMeasure: number;
    /** ops since the last snapshot write, `[rev, ops]`; undefined: the next write is a full copy */
    sessionLog?: [number, StoreOp[]][];
    /** bytes of the op batches saved since the last full copy */
    sessionLogBytes?: number;
    sessionFullAt?: number;
}

/** apply the saved op batches that follow the full copy's rev; stop at a gap (the next write is then a full copy) */
function replayLog(e: Entry, batches: unknown[]): void {
    let bytes = 0;
    e.sessionLog = [];
    e.sessionFullAt = Date.now();
    for (const b of batches) {
        if (!Array.isArray(b)) continue;
        bytes += jsonBytes(b as Json);
        for (const step of b) {
            const [rev, ops] = Array.isArray(step) ? step : [];
            if (typeof rev !== "number" || rev <= e.rev) continue;
            if (rev !== e.rev + 1 || !Array.isArray(ops)) {
                e.sessionLog = undefined;
                return;
            }
            applyOps(e.data, ops);
            e.rev = rev;
        }
    }
    e.sessionLogBytes = bytes;
}

interface ScriptState {
    /** by `storeKey(name, page)` */
    stores: Map<string, Entry>;
    /** `tweak.globalStore` names → initial defaults from `declare` */
    globalTemplates: Map<string, Json>;
    /** `tweak.pageStore` names → the initial state of each page's copy */
    templates: Map<string, Json>;
    /** store keys with dirty session snapshots waiting for the next flush */
    dirtySession: Set<string>;
    /** store keys removed since the last session flush */
    removedSession: Set<string>;
    /** true when the script's session key list changed (add/drop/delete) */
    sessionManifestDirty: boolean;
    /** `{ sync: false }` stores: kept in this browser profile, left out of `exportPersisted` (the synced folder) */
    local: Set<string>;
    /** the last session write failed (warned once until one succeeds) */
    sessionFailed?: boolean;
    /** the saved state couldn't be read (logged once until a read works) */
    loadFailed?: boolean;
    /** when the last read of the saved state failed */
    failedAt?: number;
    chain: Promise<unknown>;
    loaded: Promise<void> | null;
}

/** what a script's saved state holds, read before any of it is used */
interface SavedState {
    stores: Map<string, Entry>;
    /** `{ sync: false }` store names */
    local: Set<string>;
    /** session copies of pages that ended: removed with the next session write */
    dead: string[];
    /** read from a v1 session snapshot: written again as v2 */
    legacy: boolean;
    /** read from the session copy (else from the saved fields) */
    session?: boolean;
}

export class StoreOwner {
    private readonly scripts = new Map<string, ScriptState>();
    /** endpoints that get every patch (the contexts running all scripts) */
    private readonly broadcast = new Set<Endpoint>();
    private readonly changeFns: ((s: string, name: string, page?: string, bytes?: number) => void)[] = [];
    private persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private sessionTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private cap = STORE_MAX_BYTES;

    constructor(private readonly deps: StoreOwnerDeps) {}

    /** the JSON size a store can grow to (Settings `storeCap`) */
    get maxBytes(): number {
        return this.cap;
    }

    /** a store already past a lowered cap keeps its data; it can shrink, not grow */
    setMaxBytes(bytes: number): void {
        this.cap = Math.min(STORE_CAP_MAX_BYTES, Math.max(1, bytes));
    }

    private get logging(): boolean {
        return !!(this.deps.sessionLogGet && this.deps.sessionSetMany);
    }

    /**
     * Serve store ops on `ep`. `all`: the endpoint hosts every script (a
     * compile context) and gets every patch; otherwise it gets patches for
     * the stores it subscribed to.
     */
    attach(ep: Endpoint, opts: { all: boolean }): void {
        if (opts.all) this.broadcast.add(ep);
        ep.onClose(() => {
            this.broadcast.delete(ep);
            for (const st of this.scripts.values()) for (const e of st.stores.values()) e.subs.delete(ep);
        });
        // a push the owner can't take now (the tweak's saved state unreadable): the replica's re-sync sends it again
        ep.on("store.declare", (a, s) => s && void this.run(s, () => (a.scope === "page" || a.scope === "tab" ? this.declarePage(s, a.name, a.initial) : this.declare(s, a.name, a.initial, a.persist, a.sync))).catch(() => {}));
        ep.on("store.set", (a, s) => s && void this.run(s, () => this.set(ep, s, a.name, a.op, a.ops, page(a.page))).catch(() => {}));
        ep.handle("store.sub", (a, s) => {
            if (!s) throw new Error("store.sub: no script");
            return this.run(s, () => this.sub(ep, s, a.name, a.rev, page(a.page)));
        });
        ep.handle("store.init", (a) => this.init(a.scripts));
    }

    /**
     * The script's stores of `min` bytes or more, each scope's biggest copy
     * (a tab or page store has one per tab or page). Measures only the
     * stores whose cached size bound reaches `min`.
     */
    largeStores(scriptId: string, min: number): { name: string; scope: StoreScope; bytes: number }[] {
        const out = new Map<string, { name: string; scope: StoreScope; bytes: number }>();
        for (const [key, e] of this.scripts.get(scriptId)?.stores ?? []) {
            if (e.bytes !== undefined && e.bytes < min) continue;
            e.bytes = jsonBytes(e.data);
            e.opsSinceMeasure = 0;
            if (e.bytes < min) continue;
            const { name, page: pg } = splitStoreKey(key);
            if (pg && !this.alive(pg)) continue;
            const scope: StoreScope = !pg ? "global" : isTabScope(pg) ? "tab" : "page";
            const k = `${scope}\u0000${name}`;
            if ((out.get(k)?.bytes ?? -1) < e.bytes) out.set(k, { name, scope, bytes: e.bytes });
        }
        return [...out.values()];
    }

    /** a store changed (any context's write, or a declare's merge); `page`: a page's copy changed or was dropped */
    onChange(fn: (scriptId: string, name: string, page?: string, bytes?: number) => void): () => void {
        this.changeFns.push(fn);
        return () => {
            const i = this.changeFns.indexOf(fn);
            if (i >= 0) this.changeFns.splice(i, 1);
        };
    }

    /** the current stores of some scripts; `only.page`: of scoped copies, just that page's + its tab's (`null`: none, unless `tabs: true`) */
    async init(scriptIds: string[], only?: { page: string | null; tabs?: boolean }): Promise<{ [s: string]: { [name: string]: StoreSnapshot } }> {
        const out: { [s: string]: { [name: string]: StoreSnapshot } } = {};
        const tabOfOnly = only?.page ? tabScopeOfPage(only.page) : null;
        await Promise.all(
            scriptIds.map(async (s) => {
                out[s] = await this.run(s, () => {
                    const snaps: { [name: string]: StoreSnapshot } = {};
                    for (const [key, e] of this.state(s).stores) {
                        const pg = splitStoreKey(key).page;
                        if (pg && only) {
                            const ok = pg === only.page || (tabOfOnly !== null && pg === tabOfOnly) || (!!only.tabs && isTabScope(pg));
                            if (!ok) continue;
                        }
                        snaps[key] = { rev: e.rev, data: cloneJson(e.data) };
                    }
                    return snaps;
                });
            })
        );
        return out;
    }

    /** live browser `tabId`s whose `tweak.tabStore` state differs from `initial` on any of `scriptIds` */
    async tabsOf(scriptIds: string[]): Promise<number[]> {
        const ids = new Set<number>();
        await Promise.all(
            scriptIds.map((s) =>
                this.run(s, () => {
                    const st = this.state(s);
                    for (const [key, e] of st.stores) {
                        const { name, page: pg } = splitStoreKey(key);
                        const tid = tabScopeId(pg);
                        if (tid !== undefined && pg && this.alive(pg) && !jsonEqual(e.data, st.templates.get(name) ?? {})) ids.add(tid);
                    }
                })
            )
        );
        return [...ids].sort((a, b) => a - b);
    }

    /** a store's current state (tests, rules); `page`: that page's copy */
    get(scriptId: string, name: string, page?: string): StoreSnapshot | undefined {
        const e = this.scripts.get(scriptId)?.stores.get(storeKey(name, page));
        return e && { rev: e.rev, data: cloneJson(e.data) };
    }

    /** the pages a script has `tweak.pageStore` copies on */
    pagesOf(scriptId: string): Set<string> {
        const out = new Set<string>();
        for (const k of this.scripts.get(scriptId)?.stores.keys() ?? []) {
            const p = splitStoreKey(k).page;
            if (p) out.add(p);
        }
        return out;
    }

    /** the page ended: drop its copies (every context's replicas too) */
    dropPage(pageKey: string): void {
        const suffix = `\u0000${pageKey}`;
        for (const [s, st] of this.scripts) {
            const names: string[] = [];
            const told = new Set<Endpoint>(this.broadcast);
            for (const [k, e] of [...st.stores]) {
                if (!k.endsWith(suffix)) continue;
                st.stores.delete(k);
                st.dirtySession.delete(k);
                st.removedSession.add(k);
                st.sessionManifestDirty = true;
                names.push(splitStoreKey(k).name);
                for (const ep of e.subs) told.add(ep);
            }
            if (!names.length) continue;
            for (const ep of told) if (!ep.closed) ep.push("store.drop", { page: pageKey }, s);
            this.scheduleSession(s);
            for (const name of names) this.changed(s, name, pageKey);
        }
    }

    /** the script was deleted: forget its stores */
    forget(scriptId: string): void {
        const st = this.scripts.get(scriptId);
        this.scripts.delete(scriptId);
        const t = this.sessionTimers.get(scriptId);
        if (t) {
            clearTimeout(t);
            this.sessionTimers.delete(scriptId);
        }
        if (st && this.deps.sessionRemove) {
            const keys = [SESSION_PREFIX + scriptId, ...[...st.stores.keys()].map((k) => sessionEntryKey(scriptId, k))];
            void this.deps.sessionRemove(keys).catch(() => {});
        }
        if (st && this.logging) void this.deps.sessionSetMany!({}, [...st.stores.keys()].map((k) => sessionLogPrefix(scriptId, k))).catch(() => {});
    }

    /** forget every script not in `scriptIds` (the stored scripts) */
    retain(scriptIds: Iterable<string>): void {
        const keep = new Set(scriptIds);
        for (const s of [...this.scripts.keys()]) if (!keep.has(s)) this.forget(s);
    }

    /** write pending persistence now */
    async flush(): Promise<void> {
        await Promise.all([...this.scripts.values()].map((st) => st.chain.catch(() => {})));
        const persists = [...this.persistTimers.keys()];
        const sessions = [...this.sessionTimers.keys()];
        for (const t of this.persistTimers.values()) clearTimeout(t);
        for (const t of this.sessionTimers.values()) clearTimeout(t);
        this.persistTimers.clear();
        this.sessionTimers.clear();
        await Promise.all(sessions.map((s) => this.writeSession(s)));
        await Promise.all(persists.map((k) => this.writePersist(k)));
    }

    /** inspect all global and live page stores for `scriptIds` (hydrating persisted `$store:` keys first) */
    async inspect(scriptIds: string[]): Promise<Record<string, OwnerStoreInfo[]>> {
        const out: Record<string, OwnerStoreInfo[]> = {};
        await Promise.all(
            scriptIds.map(async (s) => {
                out[s] = await this.run(s, () => {
                    const st = this.state(s);
                    const list: OwnerStoreInfo[] = [];
                    for (const [key, e] of st.stores) {
                        const { name, page: pg } = splitStoreKey(key);
                        if (pg && !this.alive(pg)) continue;
                        list.push({
                            name,
                            scope: !pg ? "global" : isTabScope(pg) ? "tab" : "page",
                            ...(pg ? { page: pg } : {}),
                            rev: e.rev,
                            persist: e.persist,
                            data: cloneJson(e.data),
                            hasTemplate: pg ? st.templates.has(name) : st.globalTemplates.has(name),
                        });
                    }
                    return list;
                });
            })
        );
        return out;
    }

    /** replace a store's entire JSON object from the UI or Import…, broadcasting live patches and persisting */
    replace(scriptId: string, name: string, nextData: unknown, pg?: string): Promise<StoreSnapshot> {
        return this.run(scriptId, async () => {
            if (!name) throw new StoreRefusedError("store name is required");
            if (!isPlainObject(nextData)) throw new StoreRefusedError("store value must be a JSON object ({ … })");
            const bad = badValue(nextData);
            if (bad) throw new StoreRefusedError(bad);
            const bytes = jsonBytes(nextData);
            if (bytes > this.cap) throw new StoreRefusedError(`store is ${overLimit(nextData, this.cap)}`);
            if (pg && !this.alive(pg)) throw new StoreRefusedError("that tab's page is no longer open");
            const e = this.entry(scriptId, name, pg);
            const cur: Record<string, any> = isPlainObject(e.data) ? e.data : {};
            const ops: StoreOp[] = [];
            for (const k of Object.keys(cur)) {
                if (!Object.prototype.hasOwnProperty.call(nextData, k)) ops.push(["del", [k]]);
            }
            for (const [k, v] of Object.entries(nextData)) {
                if (v === undefined) continue;
                const badK = badPath([k]);
                if (badK) throw new StoreRefusedError(badK);
                if (!jsonEqual(cur[k], v)) ops.push(["set", [k], cloneJson(v)]);
            }
            if (!isPlainObject(e.data)) e.data = {};
            const applied = applyOps(e.data, ops);
            e.bytes = bytes;
            e.opsSinceMeasure = 0;
            if (applied.length) {
                this.commit(scriptId, name, e, applied, undefined, pg, bytes);
            }
            if (!pg && e.persist !== false) {
                const timerKey = `${scriptId}\u0000${name}`;
                const t = this.persistTimers.get(timerKey);
                if (t) {
                    clearTimeout(t);
                    this.persistTimers.delete(timerKey);
                }
                await this.saveDurably(scriptId, () => this.deps.storageSet(scriptId, STORE_KEY_PREFIX + name, cloneJson(persistedPart(e.data, e.persist ?? true))));
            }
            return { rev: e.rev, data: cloneJson(e.data) };
        });
    }

    /** reset a store to the `initial` object declared by the script */
    reset(scriptId: string, name: string, pg?: string): Promise<StoreSnapshot> {
        const st = this.state(scriptId);
        const tpl = pg ? st.templates.get(name) : st.globalTemplates.get(name);
        if (!tpl) return Promise.reject(new StoreRefusedError("this script hasn't declared initial defaults for that store yet"));
        return this.replace(scriptId, name, cloneJson(tpl), pg);
    }

    /** delete a store's persisted state (and reset to initial if active, or drop if orphaned / page store) */
    deleteStore(scriptId: string, name: string, pg?: string): Promise<void> {
        return this.run(scriptId, async () => {
            const st = this.state(scriptId);
            if (pg) {
                const key = storeKey(name, pg);
                const tpl = st.templates.get(name);
                if (tpl && this.alive(pg)) {
                    await this.replace(scriptId, name, cloneJson(tpl), pg);
                } else if (st.stores.delete(key)) {
                    st.dirtySession.delete(key);
                    st.removedSession.add(key);
                    st.sessionManifestDirty = true;
                    this.scheduleSession(scriptId);
                    this.changed(scriptId, name, pg);
                }
                return;
            }
            const timerKey = `${scriptId}\u0000${name}`;
            const t = this.persistTimers.get(timerKey);
            if (t) {
                clearTimeout(t);
                this.persistTimers.delete(timerKey);
            }
            const tpl = st.globalTemplates.get(name);
            const e = st.stores.get(name);
            if (tpl && e && isPlainObject(tpl)) {
                const cur: Record<string, any> = isPlainObject(e.data) ? e.data : {};
                const tplRec = tpl as Record<string, any>;
                const ops: StoreOp[] = [];
                for (const k of Object.keys(cur)) if (!Object.prototype.hasOwnProperty.call(tplRec, k)) ops.push(["del", [k]]);
                for (const [k, v] of Object.entries(tplRec)) if (!jsonEqual(cur[k], v)) ops.push(["set", [k], cloneJson(v)]);
                if (ops.length) {
                    applyOps(e.data, ops);
                    e.bytes = undefined;
                    e.opsSinceMeasure = 0;
                    e.sessionLog = undefined;
                    e.rev++;
                    const patch = { name, rev: e.rev, ops };
                    for (const ep of this.broadcast) ep.push("store.patch", patch, scriptId);
                    for (const ep of e.subs) if (!ep.closed) ep.push("store.patch", patch, scriptId);
                }
                st.dirtySession.add(name);
                this.changed(scriptId, name);
            } else if (st.stores.delete(name)) {
                st.dirtySession.delete(name);
                st.removedSession.add(name);
                st.sessionManifestDirty = true;
                this.changed(scriptId, name);
            }
            // the session copy goes first: a restart between the two finds the store gone in both, or in neither
            await this.saveDurably(scriptId, () => this.deps.storageDelete?.(scriptId, STORE_KEY_PREFIX + name) ?? Promise.resolve());
        });
    }

    /** persisted globalStore objects for `scripts`, keyed by script name → store name → JSON */
    async exportPersisted(scripts: readonly { id: string; name: string }[]): Promise<Record<string, Record<string, Json>>> {
        const out: Record<string, Record<string, Json>> = {};
        const results = await Promise.all(
            scripts.map(async (s) => {
                const perScript = await this.run(s.id, async () => {
                    const st = this.state(s.id);
                    const saved = (await this.deps.storageAll(s.id)) ?? {};
                    const stores: Record<string, Json> = {};
                    for (const [key, e] of st.stores) {
                        const { name, page: pg } = splitStoreKey(key);
                        if (pg || e.persist === false || st.local.has(name)) continue;
                        const part = persistedPart(e.data, e.persist ?? true);
                        const inStorage = Object.prototype.hasOwnProperty.call(saved, STORE_KEY_PREFIX + name);
                        if (isPlainObject(part) && (Object.keys(part).length > 0 || inStorage)) {
                            stores[name] = cloneJson(part);
                        }
                    }
                    return stores;
                });
                return [s.name, perScript] as const;
            })
        );
        for (const [name, perScript] of results) {
            if (Object.keys(perScript).length > 0) out[name] = perScript;
        }
        return out;
    }

    /**
     * The names of the stores {@link exportPersisted} has for each script,
     * without copying them: the store files a tweak's data folder lists.
     */
    async persistedNames(scriptIds: readonly string[]): Promise<Record<string, string[]>> {
        const out: Record<string, string[]> = {};
        await Promise.all(
            scriptIds.map(async (s) => {
                out[s] = await this.run(s, async () => {
                    const st = this.state(s);
                    const saved = new Set(this.deps.storageKeys ? await this.deps.storageKeys(s) : Object.keys((await this.deps.storageAll(s)) ?? {}));
                    const names: string[] = [];
                    for (const [key, e] of st.stores) {
                        const { name, page: pg } = splitStoreKey(key);
                        if (pg || e.persist === false || st.local.has(name)) continue;
                        const part = persistedPart(e.data, e.persist ?? true);
                        if (isPlainObject(part) && (Object.keys(part).length > 0 || saved.has(STORE_KEY_PREFIX + name))) names.push(name);
                    }
                    return names;
                });
            })
        );
        return out;
    }

    /** `name` is a `{ sync: false }` store: it stays out of the synced folder, both ways */
    isLocal(s: string, name: string): Promise<boolean> {
        return this.run(s, () => this.isLocalNow(s, name));
    }

    /** `isLocal` without waiting: right once the script's stores are loaded (in an `onChange` listener) */
    isLocalNow(s: string, name: string): boolean {
        return !!this.scripts.get(s)?.local.has(name);
    }

    // ---- ops (serialized per script) ----

    private state(s: string): ScriptState {
        let st = this.scripts.get(s);
        if (!st) {
            st = {
                stores: new Map(),
                globalTemplates: new Map(),
                templates: new Map(),
                dirtySession: new Set(),
                removedSession: new Set(),
                sessionManifestDirty: false,
                local: new Set(),
                chain: Promise.resolve(),
                loaded: null,
            };
            this.scripts.set(s, st);
        }
        return st;
    }

    private run<T>(s: string, fn: () => T | Promise<T>): Promise<T> {
        const st = this.state(s);
        const next = st.chain.then(() => this.loaded(s, st)).then(fn);
        st.chain = next.catch(() => {});
        return next;
    }

    /**
     * The script's saved state, read once. A read that failed is the answer
     * for a moment (the ops queued behind it fail at once, rather than each
     * waiting through its retries); the first op after that reads again.
     */
    private loaded(s: string, st: ScriptState): Promise<void> {
        if (!st.loaded || (st.failedAt !== undefined && Date.now() - st.failedAt >= LOAD_RETRY_AFTER_MS)) {
            const p = this.loadWithRetries(s, st);
            st.loaded = p;
            st.failedAt = undefined;
            p.catch(() => {
                if (st.loaded === p) st.failedAt = Date.now();
            });
        }
        return st.loaded;
    }

    private async loadWithRetries(s: string, st: ScriptState): Promise<void> {
        await this.deps.ready?.();
        for (let attempt = 1; ; attempt++) {
            try {
                const got = await this.readSaved(s);
                this.apply(s, st, got);
                if (got.session) void this.catchUpSaved(s, got);
                if (st.loadFailed) this.deps.log?.(s, "stores: the saved state could be read again", "info");
                st.loadFailed = false;
                return;
            } catch (e: any) {
                if (attempt < LOAD_TRIES) {
                    await new Promise((r) => setTimeout(r, 100 * 4 ** (attempt - 1)));
                    continue;
                }
                const msg = String(e?.message || e);
                // stores that start from `initial` here would save it over what's stored: they refuse, until a read works
                if (!st.loadFailed) this.deps.log?.(s, `stores: couldn't read the saved state (${msg}); they're unavailable until it can be read, and nothing is written meanwhile`, "error");
                st.loadFailed = true;
                throw new StoreUnavailableError(`the tweak's saved stores couldn't be read: ${msg}`);
            }
        }
    }

    /** put what {@link readSaved} read into the script's state (stores made since stay) */
    private apply(s: string, st: ScriptState, got: SavedState): void {
        for (const n of got.local) st.local.add(n);
        for (const [key, e] of got.stores) {
            if (st.stores.has(key)) continue;
            st.stores.set(key, e);
            if (got.legacy) st.dirtySession.add(key);
        }
        if (got.dead.length || got.legacy) {
            for (const k of got.dead) st.removedSession.add(k);
            st.sessionManifestDirty = true;
            this.scheduleSession(s);
        }
    }

    /**
     * Rehydrate: the session copy (same revs), else the persisted fields at
     * rev 0. A session copy that can't be read falls back to the persisted
     * fields; persisted fields that can't be read throw.
     */
    private async readSaved(s: string): Promise<SavedState> {
        try {
            const sess = await this.readSession(s);
            if (sess) return sess;
        } catch (e: any) {
            this.deps.log?.(s, `stores: couldn't read the copy kept for a background restart (${e?.message || e}) — using the saved values`, "warn");
        }
        const all = (await this.deps.storageAll(s)) ?? {};
        const got: SavedState = { stores: new Map(), local: new Set(), dead: [], legacy: false };
        for (const n of Array.isArray(all[LOCAL_KEY]) ? all[LOCAL_KEY] : []) if (typeof n === "string") got.local.add(n);
        for (const [k, v] of Object.entries(all))
            if (k.startsWith(STORE_KEY_PREFIX) && k !== LOCAL_KEY && isPlainObject(v)) got.stores.set(k.slice(STORE_KEY_PREFIX.length), { rev: 0, data: v, persist: undefined, ring: [], subs: new Set(), opsSinceMeasure: 0 });
        return got;
    }

    /**
     * After a restart from the session copy: a saved store behind it (the
     * worker stopped between the two writes) is saved again. The session copy
     * is written first, so it's never the one behind.
     */
    private async catchUpSaved(s: string, got: SavedState): Promise<void> {
        let all: Record<string, unknown>;
        try {
            all = (await this.deps.storageAll(s)) ?? {};
        } catch {
            return;
        }
        for (const [key, e] of got.stores) {
            if (splitStoreKey(key).page || e.persist === undefined || e.persist === false) continue;
            if (!jsonEqual(all[STORE_KEY_PREFIX + key] as Json, persistedPart(e.data, e.persist))) this.schedulePersist(s, key);
        }
    }

    /** the session copy, or null when there's none */
    private async readSession(s: string): Promise<SavedState | null> {
        const sess = await this.deps.sessionGet?.(SESSION_PREFIX + s);
        if (!sess || typeof sess !== "object") return null;
        const got: SavedState = { stores: new Map(), local: new Set(), dead: [], legacy: false, session: true };
        if (sess.v === 2 && Array.isArray(sess.keys)) {
            for (const n of Array.isArray(sess.local) ? sess.local : []) if (typeof n === "string") got.local.add(n);
            const aliveKeys: string[] = [];
            for (const key of sess.keys) {
                if (typeof key !== "string") continue;
                const pg = splitStoreKey(key).page;
                if (pg && !this.alive(pg)) got.dead.push(key);
                else aliveKeys.push(key);
            }
            if (aliveKeys.length) {
                const storageKeys = aliveKeys.map((k) => sessionEntryKey(s, k));
                let fetched: Record<string, any> = {};
                if (this.deps.sessionGetMany) {
                    fetched = (await this.deps.sessionGetMany(storageKeys)) ?? {};
                } else if (this.deps.sessionGet) {
                    const entries = await Promise.all(storageKeys.map(async (k) => [k, await this.deps.sessionGet!(k)] as const));
                    for (const [k, v] of entries) fetched[k] = v;
                }
                const loaded: [string, Entry][] = [];
                for (let i = 0; i < aliveKeys.length; i++) {
                    const key = aliveKeys[i];
                    const v = fetched[storageKeys[i]];
                    const pg = splitStoreKey(key).page;
                    if (v && typeof v.rev === "number") {
                        const e: Entry = { rev: v.rev, data: v.data ?? {}, persist: pg ? undefined : v.persist, ring: [], subs: new Set(), opsSinceMeasure: 0 };
                        got.stores.set(key, e);
                        loaded.push([key, e]);
                    }
                }
                if (this.logging && loaded.length) {
                    const batches = await this.deps.sessionLogGet!(loaded.map(([k]) => sessionLogPrefix(s, k)));
                    loaded.forEach(([, e], i) => replayLog(e, batches?.[i] ?? []));
                }
            }
            return got;
        }
        // Legacy v1 single-blob snapshot — migrate to v2 on next write
        got.legacy = true;
        for (const [key, v] of Object.entries<any>(sess)) {
            const pg = splitStoreKey(key).page;
            if (pg && !this.alive(pg)) continue;
            if (v && typeof v.rev === "number") got.stores.set(key, { rev: v.rev, data: v.data ?? {}, persist: pg ? undefined : v.persist, ring: [], subs: new Set(), opsSinceMeasure: 0 });
        }
        return got;
    }

    private alive(page: string): boolean {
        return !this.deps.pageAlive || this.deps.pageAlive(page);
    }

    /** `page`: that page's copy, made from the template */
    private entry(s: string, name: string, page?: string): Entry {
        const st = this.state(s);
        const key = storeKey(name, page);
        let e = st.stores.get(key);
        if (!e) {
            e = { rev: 0, data: page ? cloneJson(st.templates.get(name) ?? {}) : {}, persist: undefined, ring: [], subs: new Set(), opsSinceMeasure: 0 };
            st.stores.set(key, e);
            st.removedSession.delete(key);
            st.sessionManifestDirty = true;
        }
        return e;
    }

    /** `tweak.pageStore(name, initial)`: the template, its new fields merged into the copies too */
    private declarePage(s: string, name: string, initial: Json): void {
        if (typeof name !== "string" || !name || badValue(initial) || !isPlainObject(initial)) return;
        const st = this.state(s);
        const tpl = st.templates.get(name);
        st.templates.set(name, tpl && isPlainObject(tpl) ? (applyOps(tpl, missingOps(tpl, initial)), tpl) : cloneJson(initial));
        const prefix = `${name}\u0000`;
        for (const [k, e] of st.stores) {
            if (!k.startsWith(prefix) || !isPlainObject(e.data)) continue;
            const ops = missingOps(e.data, initial);
            if (!ops.length) continue;
            applyOps(e.data, ops);
            e.bytes = undefined;
            e.opsSinceMeasure = 0;
            this.commit(s, name, e, ops, undefined, k.slice(prefix.length));
        }
    }

    private declare(s: string, name: string, initial: Json, persist: StorePersist, sync?: boolean): void {
        if (typeof name !== "string" || !name) return;
        const st = this.state(s);
        const e = this.entry(s, name);
        if (st.local.has(name) !== (sync === false)) this.setLocal(s, st, name, sync === false);
        const persistChanged = JSON.stringify(e.persist) !== JSON.stringify(persist);
        e.persist = persist;
        if (badValue(initial) || !isPlainObject(e.data)) return;
        if (isPlainObject(initial)) {
            const tpl = st.globalTemplates.get(name);
            st.globalTemplates.set(name, tpl && isPlainObject(tpl) ? (applyOps(tpl, missingOps(tpl, initial)), tpl) : cloneJson(initial));
        }
        const ops = missingOps(e.data, initial);
        if (ops.length) {
            applyOps(e.data, ops);
            e.bytes = undefined;
            e.opsSinceMeasure = 0;
            this.commit(s, name, e, ops);
        } else if (persistChanged) this.schedulePersist(s, name);
    }

    /** `{ sync: false }` added or dropped: saved now, so a restart's export leaves the store out before the tweak declares it again */
    private setLocal(s: string, st: ScriptState, name: string, local: boolean): void {
        if (local) st.local.add(name);
        else st.local.delete(name);
        const names = [...st.local];
        void (names.length ? this.deps.storageSet(s, LOCAL_KEY, names) : this.deps.storageDelete?.(s, LOCAL_KEY))?.catch((err: any) =>
            this.deps.log?.(s, `stores: couldn't save which stores stay in this browser: ${err?.message || err}`, "warn")
        );
        st.sessionManifestDirty = true;
        this.scheduleSession(s);
    }

    private set(from: Endpoint, s: string, name: string, op: string, ops: StoreOp[], page?: string): void {
        // a page that ended: its replicas get store.drop, no need to answer
        if (page && !this.alive(page)) return;
        const e = this.entry(s, name, page);
        if (typeof op !== "string" || e.ring.includes(op)) return;
        const reject = (reason: string, max?: number) => from.push("store.reject", { name, op, reason, ...(max ? { max } : {}), ...(page ? { page } : {}) }, s);
        if (!Array.isArray(ops)) return reject("malformed ops");
        for (const o of ops) {
            if (!Array.isArray(o) || (o[0] !== "set" && o[0] !== "del")) return reject("malformed op");
            const bad = badPath(o[1]) || (o[0] === "set" ? badValue(o[2]) : null);
            if (bad) return reject(bad);
        }
        const growth = opsMaxGrowth(ops);
        const cap = this.cap;
        if (e.bytes === undefined || e.opsSinceMeasure >= 64 || e.bytes + growth > cap) {
            e.bytes = jsonBytes(e.data);
            e.opsSinceMeasure = 0;
        }
        let applied: StoreOp[];
        let bytes: number;
        if (e.bytes + growth <= cap) {
            applied = applyOps(e.data, ops);
            bytes = e.bytes + growth;
            e.bytes = bytes;
            e.opsSinceMeasure++;
        } else {
            const next = cloneJson(e.data);
            applied = applyOps(next, ops);
            bytes = jsonBytes(next);
            // past the cap only if it grew: a store over a lowered cap can still be trimmed
            if (bytes > cap && bytes > e.bytes) return reject(overLimit(next, cap), cap);
            e.data = next;
            e.bytes = bytes;
            e.opsSinceMeasure = 0;
        }
        e.ring.push(op);
        if (e.ring.length > RING) e.ring.splice(0, e.ring.length - RING);
        this.commit(s, name, e, applied, op, page, bytes);
    }

    private sub(ep: Endpoint, s: string, name: string, rev: number | undefined, page?: string): { rev: number; data?: Json; ops: string[] } {
        if (page && !this.alive(page)) return { rev: 0, data: cloneJson(this.state(s).templates.get(name) ?? {}), ops: [] };
        const e = this.entry(s, name, page);
        if (!this.broadcast.has(ep)) e.subs.add(ep);
        return rev === e.rev ? { rev: e.rev, ops: [...e.ring] } : { rev: e.rev, data: cloneJson(e.data), ops: [...e.ring] };
    }

    private commit(s: string, name: string, e: Entry, ops: StoreOp[], op?: string, page?: string, bytes?: number): void {
        e.rev++;
        if (this.logging) e.sessionLog?.push([e.rev, ops]);
        const patch = { name, rev: e.rev, ops, ...(op ? { op } : {}), ...(page ? { page } : {}) };
        for (const ep of this.broadcast) ep.push("store.patch", patch, s);
        for (const ep of e.subs) if (!ep.closed) ep.push("store.patch", patch, s);
        if (!page) this.schedulePersist(s, name);
        const st = this.state(s);
        st.dirtySession.add(storeKey(name, page));
        this.scheduleSession(s);
        this.changed(s, name, page, bytes);
    }

    private changed(s: string, name: string, page?: string, bytes?: number): void {
        for (const fn of this.changeFns) {
            try {
                if (bytes === undefined) fn(s, name, page);
                else fn(s, name, page, bytes);
            } catch {}
        }
    }

    // ---- persistence ----

    private schedulePersist(s: string, name: string): void {
        const k = `${s}\u0000${name}`;
        if (this.persistTimers.has(k)) return;
        this.persistTimers.set(
            k,
            setTimeout(() => {
                this.persistTimers.delete(k);
                void this.writePersist(k);
            }, this.deps.persistDelayMs ?? 500)
        );
    }

    private async writePersist(k: string): Promise<void> {
        const i = k.indexOf("\u0000");
        const s = k.slice(0, i);
        const name = k.slice(i + 1);
        const e = this.scripts.get(s)?.stores.get(name);
        if (!e || e.persist === undefined) return;
        // what's saved is the store as the session copy has it (ops landing meanwhile are the next save's)
        const value = cloneJson(persistedPart(e.data, e.persist));
        try {
            await this.saveDurably(s, () => this.deps.storageSet(s, STORE_KEY_PREFIX + name, value));
        } catch (err: any) {
            this.deps.log?.(s, `store "${name}": couldn't save: ${err?.message || err}`, "warn");
        }
    }

    /**
     * A write of the saved fields, after the session copy (what a restart
     * starts from) has every change up to it: that copy is never older than
     * the saved fields, or a restart would bring back what the save replaced.
     * When the session copy can't be written, it's dropped (a restart reads
     * the saved fields).
     */
    private async saveDurably(s: string, write: () => Promise<void>): Promise<void> {
        const timer = this.sessionTimers.get(s);
        if (timer) {
            clearTimeout(timer);
            this.sessionTimers.delete(s);
        }
        if (!(await this.writeSession(s))) await this.dropSession(s);
        await write();
    }

    /** the session copy can't be kept current: removed, so a restart reads the saved fields; written in full again later */
    private async dropSession(s: string): Promise<void> {
        const st = this.scripts.get(s);
        if (st) {
            for (const key of st.stores.keys()) st.dirtySession.add(key);
            st.sessionManifestDirty = true;
            this.scheduleSession(s);
        }
        await this.deps.sessionRemove?.(SESSION_PREFIX + s).catch(() => {});
    }

    private scheduleSession(s: string): void {
        if ((!this.deps.sessionSet && !this.deps.sessionSetMany) || this.sessionTimers.has(s)) return;
        this.sessionTimers.set(
            s,
            setTimeout(() => {
                this.sessionTimers.delete(s);
                void this.writeSession(s);
            }, this.deps.sessionDelayMs ?? 1500)
        );
    }

    /** false: it failed (the session copy may be behind) */
    private async writeSession(s: string): Promise<boolean> {
        const st = this.scripts.get(s);
        if (!st || (!this.deps.sessionSet && !this.deps.sessionSetMany)) return true;
        const dirty = [...st.dirtySession];
        const removed = [...st.removedSession];
        const manifestDirty = st.sessionManifestDirty;
        st.dirtySession.clear();
        st.removedSession.clear();
        st.sessionManifestDirty = false;
        const t0 = Date.now();
        const items: Record<string, unknown> = {};
        const clear = this.logging ? removed.map((k) => sessionLogPrefix(s, k)) : [];
        const written: string[] = [];
        const sent: Entry[] = [];
        let bytes = 0;
        for (const key of dirty) {
            const e = st.stores.get(key);
            if (!e) continue;
            const batch = e.sessionLog;
            e.sessionLog = this.logging ? [] : undefined;
            sent.push(e);
            let batchBytes = 0;
            if (batch && this.logging && t0 - (e.sessionFullAt ?? 0) < FULL_COPY_MS) {
                if (!batch.length) continue;
                batchBytes = jsonBytes(batch);
                if (e.bytes === undefined) {
                    e.bytes = jsonBytes(e.data);
                    e.opsSinceMeasure = 0;
                }
                if ((e.sessionLogBytes ?? 0) + batchBytes > e.bytes / 2) batchBytes = 0;
            }
            if (batchBytes) {
                items[sessionLogKey(s, key, batch![0][0])] = batch;
                e.sessionLogBytes = (e.sessionLogBytes ?? 0) + batchBytes;
            } else {
                items[sessionEntryKey(s, key)] = { rev: e.rev, persist: e.persist, data: e.data };
                if (this.logging) clear.push(sessionLogPrefix(s, key));
                e.sessionLogBytes = 0;
                e.sessionFullAt = t0;
            }
            written.push(key);
            bytes += batchBytes || (e.bytes ?? 0);
        }
        if (manifestDirty) {
            items[SESSION_PREFIX + s] = { v: 2, keys: [...st.stores.keys()], ...(st.local.size ? { local: [...st.local] } : {}) };
        }
        try {
            const writeKeys = Object.keys(items);
            if (writeKeys.length || clear.length) {
                // the call copies `items` before it returns: that part blocks the thread
                const saved = this.deps.sessionSetMany
                    ? clear.length
                        ? this.deps.sessionSetMany(items, clear)
                        : this.deps.sessionSetMany(items)
                    : Promise.all(writeKeys.map((k) => this.deps.sessionSet!(k, items[k])));
                const syncMs = Date.now() - t0;
                await saved;
                if (written.length) this.deps.onSessionWrite?.(s, { stores: written, bytes, syncMs, ms: Date.now() - t0 });
            }
            if (removed.length && this.deps.sessionRemove) {
                await this.deps.sessionRemove(removed.map((k) => sessionEntryKey(s, k)));
            }
            st.sessionFailed = false;
            return true;
        } catch (err: any) {
            // a lost batch would leave a gap: start over from a full copy
            for (const e of sent) e.sessionLog = undefined;
            for (const key of written) st.dirtySession.add(key);
            for (const key of removed) st.removedSession.add(key);
            if (manifestDirty) st.sessionManifestDirty = true;
            if (!st.sessionFailed) {
                st.sessionFailed = true;
                this.deps.log?.(s, `couldn't save store state for a background restart: ${err?.message || err}`, "warn");
            }
            return false;
        }
    }
}

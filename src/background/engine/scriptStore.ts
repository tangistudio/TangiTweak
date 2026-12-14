/**
 * chrome.storage.local backed script store.
 */
import { whileBusy } from "./busy";
import { dependantsOf, folderOf } from "../../shared/scriptImports";
import { defaultMeta, type ResMeta } from "../../shared/metaParser";
import { isLayer, type Layer, type ScriptLayers } from "../../shared/route";
import { compileManyForStorage, SANDBOX_COMPILE_FAILED } from "../compileHost";
import { ensurePackages, packagesSig, packageUrlsIn, prunePackages } from "./packageImports";
import { logger } from "../../shared/debugLog";
import { broadcastToUi, clearScriptErrors, clearScriptTypeErrors, log } from "./logs";
import { findParamDef, getParamAtPath, isValidParamValue, resolveParamValues, setParamAtPath, type ParamTree } from "../../shared/scriptDef";
import { DATA_FILES_KEY, FOLDERS_KEY, MAX_DATA_FILE, StorageUnavailableError, loadDataFiles, localRead, setDataFilesSnapshot, type DataFile } from "./dataFiles";
import { allFolders, ancestorFolders, isInFolder, movedPath, stackingOrder } from "../../shared/folders";
import { dataFilePathProblem, folderPathProblem, scriptNameProblem, scriptFileKey } from "../../shared/scriptName";
import { perf } from "../perfMonitor";
import { STORAGE_KEYS } from "../storageRegistry";
import { SCRIPT_ENABLED_KEY, withScriptSwitch, type ScriptSwitches } from "../../shared/tweakData";
import * as storeDb from "./storeDb";

export interface Script {
    id: string;
    code: string;
    enabled: boolean;
    createdAt: number;
    updatedAt: number;
    error: string | null;
    meta: ResMeta;
    /** param definitions from tweak.params (captured at save time) */
    paramDefs?: ParamTree;
    /** runtime only, never stored: explicit layers (user setting, package.json) the pipeline attaches on reload */
    layers?: ScriptLayers;
}

const STORE_KEY = STORAGE_KEYS.SCRIPTS;
const ORDER_KEY = STORAGE_KEYS.SCRIPT_ORDER;
/** the extension version that compiled the stored meta */
const META_VERSION_KEY = STORAGE_KEYS.META_VERSION;

/** A source edit folds all outstanding switches into the script records in the same commit.
 * This also handles explicit enables on save/import, deletions and re-use of an id. */
async function storageGet(keys: string | string[]): Promise<Record<string, any>> {
    const wanted = typeof keys === "string" ? [keys] : keys;
    if (!wanted.includes(STORE_KEY)) return localRead(keys);
    const obj = await localRead([...wanted, SCRIPT_ENABLED_KEY]);
    const switches: ScriptSwitches = obj[SCRIPT_ENABLED_KEY] ?? {};
    const byId: Record<string, Script> = obj[STORE_KEY] ?? {};
    for (const id of Object.keys(switches)) if (byId[id]) byId[id] = withScriptSwitch(byId[id], switches);
    return obj;
}

/**
 * Bumped by every write of what a compile reads (scripts' code and names,
 * data files, param values): a compile made before the write queue is
 * written only while it hasn't moved.
 */
let sourceRev = 0;
const SOURCE_KEYS: string[] = [STORAGE_KEYS.SCRIPTS, STORAGE_KEYS.DATA_FILES, STORAGE_KEYS.PARAMS];

function storageSet(items: Record<string, any>): Promise<void> {
    if (SOURCE_KEYS.some((k) => k in items)) sourceRev++;
    const touchesList = LIST_KEYS.some((k) => k in items);
    if (touchesList) dropListCache();
    const patch = STORE_KEY in items ? { ...items, [SCRIPT_ENABLED_KEY]: {} } : items;
    return new Promise((resolve, reject) => {
        chrome.storage.local.set(patch, () => {
            const error = chrome.runtime.lastError;
            if (touchesList) dropListCache();
            if (error) return reject(new Error(error.message));
            if (!touchesList && SCRIPT_ENABLED_KEY in items) switchCache = Promise.resolve(items[SCRIPT_ENABLED_KEY]);
            resolve();
        });
    });
}

// resScripts is ~1.5 MB: reading it on every listScripts() (popup polls, folder sync,
// diagnostics) stalled the worker for seconds under load. Source/order changes invalidate
// both caches; a switch notification can refresh the small map without rereading any source.
const LIST_KEYS = [STORE_KEY, ORDER_KEY, FOLDERS_KEY];
type ScriptList = { list: Script[]; byId: Record<string, Script> };
let listCache: Promise<ScriptList> | null = null;
let switchCache: Promise<ScriptSwitches> | null = null;
function dropListCache(): void {
    listCache = null;
    switchCache = null;
}
try {
    chrome.storage.local.onChanged.addListener((changes) => {
        if (SOURCE_KEYS.some((k) => k in changes)) sourceRev++;
        if (LIST_KEYS.some((k) => k in changes)) dropListCache();
        else if (changes[SCRIPT_ENABLED_KEY]) switchCache = null; // a delayed echo mustn't reinstate an older write
    });
} catch {}

function readSources(): Promise<ScriptList> {
    if (listCache) return listCache;
    const t0 = Date.now();
    const stored = localRead([...LIST_KEYS, SCRIPT_ENABLED_KEY]);
    const switches = (switchCache = stored.then((obj) => obj[SCRIPT_ENABLED_KEY] ?? {}));
    const list = (listCache = stored.then((obj) => {
        const byId: Record<string, Script> = obj[STORE_KEY] || {};
        const order: string[] = obj[ORDER_KEY] || Object.keys(byId);
        const list = stackingOrder(
            order.filter((id) => byId[id]).map((id) => byId[id]),
            (s) => s.meta.name,
            obj[FOLDERS_KEY] || []
        );
        perf.listScripts(Date.now() - t0, list.length);
        return { list, byId };
    }));
    // a failed read isn't kept: the next call reads again
    switches.catch(() => {});
    list.catch(() => {
        if (listCache === list) listCache = null;
        if (switchCache === switches) switchCache = null;
    });
    return list;
}

async function readList(): Promise<ScriptList & { switches: ScriptSwitches }> {
    const sources = readSources();
    let switches = switchCache;
    if (!switches) {
        const read = (switchCache = localRead(SCRIPT_ENABLED_KEY).then((obj) => obj[SCRIPT_ENABLED_KEY] ?? {}));
        read.catch(() => {
            if (switchCache === read) switchCache = null;
        });
        switches = read;
    }
    return { ...await sources, switches: await switches };
}

type ChangeListener = (switches?: ScriptSwitches) => void;
const listeners = new Set<ChangeListener>();

/** `switches` contains only the changed ids; absent for edits to workspace contents or settings. */
export function onScriptsChanged(fn: ChangeListener): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

type RenameListener = (oldName: string, newName: string) => void | Promise<void>;
const renameListeners = new Set<RenameListener>();

/** a script's name changed — awaited before the change is announced */
export function onScriptRenamed(fn: RenameListener): () => void {
    renameListeners.add(fn);
    return () => renameListeners.delete(fn);
}

let holding = 0;
let held = false;
let heldSwitches: ScriptSwitches | undefined = {};

function notify(switches?: ScriptSwitches): void {
    if (holding) {
        held = true;
        if (!switches) heldSwitches = undefined;
        else if (heldSwitches) Object.assign(heldSwitches, switches);
        return;
    }
    listeners.forEach((fn) => fn(switches));
}

/**
 * Run `work` with change notifications held: the scripts, data files and
 * folders it saves announce themselves once, when it's done, so the
 * pipeline reloads (and pushes to tabs) only the finished state. Nests.
 * Other saves meanwhile are held too: they reload when `work` ends.
 */
export async function holdingChanges<T>(work: () => Promise<T>): Promise<T> {
    holding++;
    try {
        return await work();
    } finally {
        if (--holding === 0 && held) {
            held = false;
            const switches = heldSwitches;
            heldSwitches = {};
            notify(switches);
        }
    }
}

/** every script in stacking order (= explorer order: depth-first, subfolders before a folder's scripts) */
/** shared, cached objects: treat as read-only */
export async function listScripts(): Promise<Script[]> {
    const { list, switches } = await readList();
    return list.map((s) => withScriptSwitch(s, switches));
}

export async function getScript(id: string): Promise<Script | undefined> {
    const { byId, switches } = await readList();
    return byId[id] && withScriptSwitch(byId[id], switches);
}

// ponytail: single FIFO write queue for resScripts/resScriptOrder/resDataFiles/resFolders;
// Chrome storage keeps all scripts in one key and the sandbox compiles serially, so per-bundle
// locking would still race on read-compile-write updates to STORE_KEY.
let storeWrites: Promise<unknown> = Promise.resolve();
function oneStoreWrite<T>(fn: () => Promise<T>): Promise<T> {
    const run = storeWrites.then(fn, fn);
    storeWrites = run.catch(() => {});
    return run;
}

type ScriptPartial = Pick<Script, "id" | "code"> & Partial<Script> & { name?: string };

/** a save refused because the stored script (data file) isn't the one the editor started from */
export type SaveConflict = { conflict: "deleted" } | { conflict: "changed"; code: string };

export function saveScript(partial: ScriptPartial): Promise<Script> {
    // without a base there's nothing to conflict with
    return saveScriptChecked(partial) as Promise<Script>;
}

/**
 * Save one script. The slow part runs before the write queue, so a switch
 * or another save doesn't wait behind it: its package downloads, then a
 * compile against what's stored. In the queue it reads what's stored again,
 * checks `base` (the text the editor started from: a stored copy that moved
 * on since is a conflict, not overwritten) and writes, compiling again only
 * when the scripts, data files, params or packages changed meanwhile.
 */
export function saveScriptChecked(partial: ScriptPartial, base?: string): Promise<Script | SaveConflict> {
    return whileBusy(async () => {
        const known = (await readList()).byId[partial.id];
        const downloaded = await ensurePackages([{ name: partial.name ?? known?.meta.name ?? "", code: partial.code }], { retry: true });
        const prepared = await prepareSave(partial, downloaded);
        return oneStoreWrite(async () => {
            const p = prepared.rev === sourceRev && prepared.pkgs === packagesSig() ? prepared : await prepareSave(partial, downloaded);
            return commitSave(partial, p, base);
        });
    }, "scriptStore:save");
}

/** `signal`: abort before anything is stored (a running compile is left to finish unused) */
export function saveScriptsBatch(partials: ScriptPartial[], signal?: AbortSignal): Promise<Script[]> {
    if (!partials.length) return Promise.resolve([]);
    return whileBusy(async () => {
        // the downloads go before the write queue: a switch doesn't wait on the network
        const { byId } = await readList();
        await untilAborted(ensurePackages(partials.map((p) => ({ name: p.name ?? byId[p.id]?.meta.name ?? "Untitled script", code: p.code })), { retry: true }), signal);
        return oneStoreWrite(() => saveScriptsBatchNow(partials, signal));
    }, "scriptStore:saveBatch");
}

/** `p`, or `signal`'s reason as soon as it aborts (the work itself runs on) */
function untilAborted<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return p;
    return new Promise<T>((resolve, reject) => {
        const stop = () => reject(signal.reason);
        if (signal.aborted) return stop();
        signal.addEventListener("abort", stop, { once: true });
        p.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
    });
}

async function saveScriptsBatchNow(partials: (Pick<Script, "id" | "code"> & Partial<Script> & { name?: string })[], signal?: AbortSignal): Promise<Script[]> {
    signal?.throwIfAborted();
    const obj = await storageGet([STORE_KEY, ORDER_KEY]);
    const byId: { [id: string]: Script } = obj[STORE_KEY] || {};
    const order: string[] = obj[ORDER_KEY] || Object.keys(byId);
    const allValues = await loadAllParamValues();
    const now = Date.now();
    const prevById = new Map<string, Script | undefined>();
    const targetIds: string[] = [];

    for (const partial of partials) {
        const prev = byId[partial.id];
        prevById.set(partial.id, prev);
        const name = partial.name ?? prev?.meta.name ?? "Untitled script";
        byId[partial.id] = {
            id: partial.id,
            code: partial.code,
            enabled: partial.enabled ?? prev?.enabled ?? true,
            createdAt: prev?.createdAt ?? now,
            updatedAt: now,
            error: prev?.error ?? null,
            meta: prev?.meta ? { ...prev.meta, name } : { name, active: false, routes: [], match: [] },
            paramDefs: prev?.paramDefs,
        };
        if (!order.includes(partial.id)) order.push(partial.id);
        targetIds.push(partial.id);
    }

    const allPlain = plain(byId);
    const changedNames: string[] = [];
    for (const partial of partials) {
        const prev = prevById.get(partial.id);
        const cur = byId[partial.id];
        if (!prev || prev.code !== cur.code || prev.meta.name !== cur.meta.name) {
            changedNames.push(cur.meta.name);
            if (prev && prev.meta.name !== cur.meta.name) changedNames.push(prev.meta.name);
        }
    }
    const toCompile = new Set<string>([...targetIds, ...dependantsOf(changedNames, allPlain)]);

    const compiled = await untilAborted(compileManyForStorage(allPlain, [...toCompile], allValues, { download: false }), signal);
    for (const id of toCompile) {
        const s = byId[id];
        const c = compiled.get(id);
        if (!s || !c || c.error === SANDBOX_COMPILE_FAILED) continue;
        byId[id] = {
            ...s,
            meta: { ...c.meta, name: s.meta.name },
            paramDefs: c.paramDefs ?? s.paramDefs,
            error: c.error,
        };
    }

    const movedPaths: string[] = [];
    for (const [id, prev] of prevById) {
        const cur = byId[id];
        if (prev && folderOf(prev.meta.name) !== folderOf(cur.meta.name)) movedPaths.push(prev.meta.name);
    }
    const items: Record<string, any> = { [STORE_KEY]: byId, [ORDER_KEY]: order };
    if (movedPaths.length) {
        const folders = await keptFolders(movedPaths);
        if (folders) items[FOLDERS_KEY] = folders;
    }
    signal?.throwIfAborted();
    await storageSet(items);
    void prunePackages(plain(byId));
    const editedNames: string[] = [];
    for (const [id, prev] of prevById) {
        const cur = byId[id];
        if (prev && prev.meta.name !== cur.meta.name) {
            for (const fn of renameListeners) await fn(prev.meta.name, cur.meta.name);
        }
        if (prev && prev.code !== cur.code) {
            void clearScriptErrors(id);
            editedNames.push(cur.meta.name);
        }
    }
    if (editedNames.length) for (const depId of dependantsOf(editedNames, allPlain)) void clearScriptErrors(depId);
    notify();
    return targetIds.map((id) => byId[id]);
}

/** what a save compiled before entering the write queue, and against which stored state */
interface PreparedSave {
    /** {@link sourceRev} and the packages' signature when it read what's stored: the compile holds while they do */
    rev: number;
    pkgs: string;
    name: string | undefined;
    importers: string[];
    compiled: Awaited<ReturnType<typeof compileManyForStorage>>;
    allValues: { [scriptId: string]: Record<string, any> };
    t0: number;
}

/** read what's stored and compile the saved script (and the scripts it changes) against it */
async function prepareSave(partial: ScriptPartial, downloaded: boolean): Promise<PreparedSave> {
    const t0 = performance.now();
    const rev = sourceRev;
    const pkgs = packagesSig();
    const byId: { [id: string]: Script } = (await storageGet(STORE_KEY))[STORE_KEY] || {};
    const prev = byId[partial.id];
    // the script's name is the manager/file name — keep the previous name when the caller didn't pass one
    // (e.g. a code edit). Resolved BEFORE compiling so sandbox analyze logs identify the script.
    const name = partial.name ?? prev?.meta.name;
    // compile (not just parse) so handler routes and params land in meta;
    // imports resolve against the other stored scripts (a param definition
    // imported from a module is captured with its real type) and to stubs
    // where they don't resolve — capture must not depend on other scripts
    // loading cleanly (routes built from imports are refined by the
    // reload-time analyze). MV3: compiles in the sandbox page (the SW
    // cannot eval) — see compileHost.
    const allValues = await loadAllParamValues();
    // the saved script and its importers compile in one sandbox pass (sharing transpiled libraries and priming the analyze cache)
    const nextPlain = [...plain(byId).filter((s) => s.id !== partial.id), { id: partial.id, name: name ?? "", code: partial.code }];
    const importers: string[] = [];
    const changedNames: string[] = [];
    if (!prev || prev.code !== partial.code || prev.meta.name !== (name ?? prev.meta.name)) {
        if (name) changedNames.push(name);
        if (prev && prev.meta.name && prev.meta.name !== name) changedNames.push(prev.meta.name);
    }
    if (changedNames.length) {
        for (const id of dependantsOf(changedNames, nextPlain)) if (id !== partial.id && !importers.includes(id)) importers.push(id);
    }
    // a package download (or failure) changes what the other scripts importing it compile to
    if (downloaded) {
        const urls = packageUrlsIn([{ name: name ?? "", code: partial.code }]);
        const pkgTargets: string[] = [];
        for (const x of Object.values(byId)) {
            if (x.id === partial.id || ![...packageUrlsIn([{ name: x.meta.name, code: x.code }])].some((u) => urls.has(u))) continue;
            if (!importers.includes(x.id)) importers.push(x.id);
            pkgTargets.push(x.meta.name);
        }
        if (pkgTargets.length) {
            for (const id of dependantsOf(pkgTargets, nextPlain)) if (id !== partial.id && !importers.includes(id)) importers.push(id);
        }
    }
    const compiled = await compileManyForStorage(nextPlain, [partial.id, ...importers], allValues, { download: false });
    return { rev, pkgs, name, importers, compiled, allValues, t0 };
}

/** in the write queue: what's stored now, `base` checked, the prepared compile written */
async function commitSave(partial: ScriptPartial, p: PreparedSave, base?: string): Promise<Script | SaveConflict> {
    const obj = await storageGet([STORE_KEY, ORDER_KEY]);
    const byId: { [id: string]: Script } = obj[STORE_KEY] || {};
    const order: string[] = obj[ORDER_KEY] || Object.keys(byId);
    const prev = byId[partial.id];
    // optimistic concurrency: the editor sends the text it loaded; a stored copy that moved on since isn't overwritten
    if (base !== undefined) {
        if (!prev) return { conflict: "deleted" };
        if (prev.code !== base && prev.code !== partial.code) return { conflict: "changed", code: prev.code };
    }
    const { name, importers, compiled: compiledMap, allValues } = p;
    const compiled = compiledMap.get(partial.id);
    // MV3 sandbox RPC failure (host unavailable): keep the previous
    // meta/paramDefs rather than corrupting an active script into one
    // with no handlers — the next save recomputes. (The sentinel error string comes
    // from compileHost — matched exactly: user compile errors carry stacks
    // that mention sandbox.js.)
    const rpcFailed = !compiled || compiled.error === SANDBOX_COMPILE_FAILED;
    if (rpcFailed) logger("compile", { tweak: name ?? prev?.meta.name, tweakId: partial.id }).warn(`saveScript "${name ?? prev?.meta.name}": sandbox compile failed — keeping previous meta/paramDefs`);
    const meta = rpcFailed ? prev?.meta ?? defaultMeta() : compiled.meta;
    if (name) meta.name = name;
    const script: Script = {
        id: partial.id,
        code: partial.code,
        enabled: partial.enabled ?? prev?.enabled ?? true,
        createdAt: prev?.createdAt ?? Date.now(),
        updatedAt: Date.now(),
        error: rpcFailed ? prev?.error ?? null : compiled.error,
        meta,
        paramDefs: rpcFailed ? prev?.paramDefs ?? {} : compiled.paramDefs ?? prev?.paramDefs,
    };
    byId[partial.id] = script;
    if (!order.includes(partial.id)) {
        order.push(partial.id);
    }
    for (const id of importers) {
        const s = byId[id];
        const c = compiledMap.get(id);
        if (!s || !c || c.error === SANDBOX_COMPILE_FAILED) continue;
        byId[id] = { ...s, meta: { ...c.meta, name: s.meta.name }, paramDefs: c.paramDefs ?? s.paramDefs, error: c.error };
    }
    const t1 = performance.now();
    // Brand-new script whose name came from // @name: recompile any existing scripts importing it
    if (!name && script.meta.name) {
        const extra = dependantsOf(script.meta.name, plain(byId)).filter((id) => id !== script.id && !importers.includes(id));
        if (extra.length) {
            await recompileMeta(byId, extra, allValues);
            importers.push(...extra);
        }
    }
    const t2 = performance.now();
    const items: Record<string, any> = { [STORE_KEY]: byId, [ORDER_KEY]: order };
    // moved out of a folder: the folder stays (as on disk)
    if (prev && folderOf(prev.meta.name) !== folderOf(script.meta.name)) {
        const folders = await keptFolders([prev.meta.name]);
        if (folders) items[FOLDERS_KEY] = folders;
    }
    await storageSet(items);
    if (prev && prev.code !== script.code) void prunePackages(plain(byId));
    if (prev && prev.meta.name !== script.meta.name) {
        for (const fn of renameListeners) await fn(prev.meta.name, script.meta.name);
    }
    // new code → stale runtime errors no longer apply
    if (prev && prev.code !== script.code) {
        void clearScriptErrors(script.id);
        // …for the scripts importing it too: they run the new code from now on
        const all = Object.values(byId).map((x) => ({ id: x.id, name: x.meta.name, code: x.code }));
        for (const id of dependantsOf(script.meta.name, all)) if (id !== script.id) void clearScriptErrors(id);
    }
    logger("compile", { tweak: script.meta.name, tweakId: script.id }).debug(`timing: saved "${script.meta.name}" — ${Math.round(performance.now() - p.t0)} ms (compile ${Math.round(t1 - p.t0)}, ${importers.length} importer(s) ${Math.round(t2 - t1)})`);
    notify();
    return script;
}

function plain(byId: { [id: string]: Script }): { id: string; name: string; code: string }[] {
    return Object.values(byId).map((x) => ({ id: x.id, name: x.meta.name, code: x.code }));
}

/**
 * Re-derive stored meta/paramDefs/error of `ids` in place (their code is
 * unchanged, but what they import or their param values changed — e.g.
 * an entry whose handlers register only for some param value gains or
 * loses its routes). Returns the ids that changed. updatedAt is left alone: the
 * code didn't change.
 */
async function recompileMeta(byId: { [id: string]: Script }, ids: string[], allValues: { [scriptId: string]: Record<string, any> }): Promise<string[]> {
    const changed: string[] = [];
    // one pass for all of them: a library they share is transpiled and run once
    const compiled = await compileManyForStorage(plain(byId), ids.filter((id) => byId[id]), allValues, { download: false });
    for (const id of ids) {
        const s = byId[id];
        const c = compiled.get(id);
        if (!s || !c) continue; // not compiled (sandbox host failed): keep what we have
        const meta = { ...c.meta, name: s.meta.name };
        const paramDefs = c.paramDefs ?? s.paramDefs;
        if (JSON.stringify([meta, paramDefs, c.error]) === JSON.stringify([s.meta, s.paramDefs, s.error])) continue;
        byId[id] = { ...s, meta, paramDefs, error: c.error };
        changed.push(id);
    }
    return changed;
}

/**
 * Meta stored by another extension version (route parsing may have
 * changed since — e.g. `binary: false` used to be dropped) or before
 * routes recorded their registration line: recompile it once, at startup.
 */
export function refreshStaleMeta(): Promise<void> {
    return oneStoreWrite(async () => {
        const obj = await storageGet([STORE_KEY, META_VERSION_KEY]);
        const byId: { [id: string]: Script } = obj[STORE_KEY] || {};
        const version = chrome.runtime.getManifest().version;
        const otherVersion = obj[META_VERSION_KEY] !== version;
        const stale = Object.values(byId)
            .filter((s) => otherVersion || s.meta.routes?.some((r) => r.line === undefined))
            .map((s) => s.id);
        if (!stale.length) {
            if (otherVersion) await storageSet({ [META_VERSION_KEY]: version });
            return;
        }
        await whileBusy(async () => {
            const changed = await recompileMeta(byId, stale, await loadAllParamValues());
            if (otherVersion) await storageSet({ [META_VERSION_KEY]: version });
            if (!changed.length) return;
            const fresh: { [id: string]: Script } = (await storageGet(STORE_KEY))[STORE_KEY] || {};
            for (const id of changed) if (fresh[id]?.code === byId[id].code) fresh[id] = { ...fresh[id], meta: byId[id].meta, paramDefs: byId[id].paramDefs, error: byId[id].error };
            await storageSet({ [STORE_KEY]: fresh });
            notify();
        }, "scriptStore:refreshStaleMeta");
    });
}

export function deleteScript(id: string): Promise<void> {
    return oneStoreWrite(async () => {
        void clearScriptErrors(id);
        void clearScriptTypeErrors(id);
        const obj = await storageGet([STORE_KEY, ORDER_KEY]);
        const byId: { [id: string]: Script } = obj[STORE_KEY] || {};
        const order: string[] = obj[ORDER_KEY] || [];
        const gone = byId[id];
        const importers = gone ? dependantsOf(gone.meta.name, plain(byId)).filter((x) => x !== id) : [];
        delete byId[id];
        // its importers' imports now resolve to stubs: drop what came from it (e.g. imported param defs)
        if (importers.length) await recompileMeta(byId, importers, await loadAllParamValues());
        const folders = gone ? await keptFolders([gone.meta.name]) : null;
        await storageSet({
            [STORE_KEY]: byId,
            [ORDER_KEY]: order.filter((x) => x !== id),
            ...(folders ? { [FOLDERS_KEY]: folders } : {}),
        });
        void prunePackages(plain(byId));
        notify();
    });
}

export function setEnabled(id: string, enabled: boolean): Promise<void> {
    const t0 = performance.now();
    return oneStoreWrite(async () => {
        const t1 = performance.now();
        const { byId, switches } = await readList();
        const prev = byId[id];
        if (!prev || withScriptSwitch(prev, switches).enabled === enabled) return;
        const t2 = performance.now();
        await storageSet({ [SCRIPT_ENABLED_KEY]: { ...switches, [id]: enabled } });
        const t3 = performance.now();
        logger("scripts", { tweak: prev.meta.name, tweakId: id }).info(`"${prev.meta.name}" turned ${enabled ? "on" : "off"} (queued ${Math.round(t1 - t0)} ms, read ${Math.round(t2 - t1)} ms, write ${Math.round(t3 - t2)} ms)`);
        notify({ [id]: enabled });
    });
}

export function newId(): string {
    return "s_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8);
}

// ---- data files and folders ----

async function loadDataStore(): Promise<{ [id: string]: DataFile }> {
    return (await storageGet(DATA_FILES_KEY))[DATA_FILES_KEY] || {};
}

async function loadFolderList(): Promise<string[]> {
    return (await storageGet(FOLDERS_KEY))[FOLDERS_KEY] || [];
}

/**
 * The explicit folder list plus the folders of `paths` (about to be
 * deleted or moved away — their folders stay, like on disk), or null when
 * nothing needs adding.
 */
async function keptFolders(paths: string[]): Promise<string[] | null> {
    const folders = await loadFolderList();
    const keys = new Set(folders.map((f) => f.toLowerCase()));
    let added = false;
    for (const p of paths) {
        const f = folderOf(p);
        if (f && !keys.has(f.toLowerCase())) {
            folders.push(f);
            keys.add(f.toLowerCase());
            added = true;
        }
    }
    return added ? folders : null;
}

export function newDataFileId(): string {
    return "d_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8);
}

/** data files sorted by path */
export async function listDataFiles(): Promise<DataFile[]> {
    return Object.values(await loadDataStore()).sort((a, b) => a.path.localeCompare(b.path, undefined, { sensitivity: "base" }));
}

export async function getDataFile(id: string): Promise<DataFile | undefined> {
    return (await loadDataStore())[id];
}

/** every folder path, explicit (empty ones included) and implied by the scripts and data files in it, sorted */
export async function listFolders(): Promise<string[]> {
    const obj = await storageGet([STORE_KEY, DATA_FILES_KEY, FOLDERS_KEY]);
    const scripts: Script[] = Object.values(obj[STORE_KEY] || {});
    const data: DataFile[] = Object.values(obj[DATA_FILES_KEY] || {});
    return allFolders(obj[FOLDERS_KEY] || [], [...scripts.map((s) => s.meta.name), ...data.map((d) => d.path)]);
}

/** a data file's path clash with another data file or a folder (case-insensitive), or "" */
function dataFileClash(path: string, data: { [id: string]: DataFile }, folders: string[], selfId?: string): string {
    const key = path.toLowerCase();
    const other = Object.values(data).find((d) => d.id !== selfId && d.path.toLowerCase() === key);
    if (other) return `a data file "${other.path}" already exists`;
    if (folders.some((f) => f.toLowerCase() === key)) return `a folder "${path}" already exists`;
    const asFolder = ancestorFolders(path).find((f) => Object.values(data).some((d) => d.id !== selfId && d.path.toLowerCase() === f.toLowerCase()));
    if (asFolder) return `"${asFolder}" is a data file, not a folder`;
    return "";
}

/** the scripts a data file's change recompiles: its importers and, for a package.json, every script in its folder (their bundle) */
function dataDependants(path: string, scripts: { id: string; name: string; code: string }[]): string[] {
    const out = dependantsOf(path, scripts, "data");
    if (/(^|\/)package\.json$/i.test(path)) {
        const root = path.slice(0, -"package.json".length).toLowerCase();
        for (const s of scripts) if (s.name.toLowerCase().startsWith(root) && !out.includes(s.id)) out.push(s.id);
    }
    return out;
}

/**
 * The compilers see `data` while `work` (recompiling against it and writing
 * it) runs; when that fails, they see what's stored again.
 */
async function withDataSnapshot<T>(data: { [id: string]: DataFile }, work: () => Promise<T>): Promise<T> {
    setDataFilesSnapshot(data);
    try {
        return await work();
    } catch (e) {
        await loadDataFiles().catch(() => {});
        throw e;
    }
}

/** after data files changed: the snapshot, the importers' meta, storage, errors, listeners */
async function commitDataFiles(byId: { [id: string]: Script }, data: { [id: string]: DataFile }, importers: string[], extra: Record<string, any> = {}): Promise<void> {
    await withDataSnapshot(data, async () => {
        await recompileMeta(byId, importers, await loadAllParamValues());
        await storageSet({ [STORE_KEY]: byId, [DATA_FILES_KEY]: data, ...extra });
    });
    // they run with the new data from now on
    for (const id of importers) void clearScriptErrors(id);
    notify();
}

/**
 * Create or update a data file (`id` absent: a new one). `path` absent
 * keeps the stored path (a different one renames/moves it), `text` absent
 * the stored text. Its importers (transitively) recompile and hot-apply.
 * Throws on an invalid path, a clash, or a text over MAX_DATA_FILE.
 */
export function saveDataFile(partial: { id?: string; path?: string; text?: string }): Promise<DataFile> {
    return saveDataFileChecked(partial) as Promise<DataFile>;
}

/** {@link saveDataFile}, checking `base` (the text the editor started from) against what's stored when it writes */
export async function saveDataFileChecked(partial: { id?: string; path?: string; text?: string }, base?: string): Promise<DataFile | { conflict: "deleted" } | { conflict: "changed"; text: string }> {
    // a package.json's new dependencies download before the write queue (a switch doesn't wait on the network)
    if (partial.text !== undefined && /(^|\/)package\.json$/i.test(partial.path ?? (partial.id ? (await getDataFile(partial.id))?.path ?? "" : ""))) {
        const path = partial.path ?? (await getDataFile(partial.id!))!.path;
        const root = path.slice(0, -"package.json".length).toLowerCase();
        const bundle = (await listScripts()).filter((x) => x.meta.name.toLowerCase().startsWith(root));
        await ensurePackages(bundle.map((x) => ({ name: x.meta.name, code: x.code })), { data: [{ path, text: partial.text }] });
    }
    return oneStoreWrite(async () => {
        const obj = await storageGet([STORE_KEY, DATA_FILES_KEY, FOLDERS_KEY]);
        const byId: { [id: string]: Script } = obj[STORE_KEY] || {};
        const data: { [id: string]: DataFile } = obj[DATA_FILES_KEY] || {};
        const id = partial.id || newDataFileId();
        const prev = data[id];
        if (base !== undefined && partial.id) {
            if (!prev) return { conflict: "deleted" as const };
            if (prev.text !== base && prev.text !== partial.text) return { conflict: "changed" as const, text: prev.text };
        }
        const path = partial.path ?? prev?.path;
        const text = partial.text ?? prev?.text ?? "";
        if (!path) throw new Error("a data file needs a path");
        const problem = dataFilePathProblem(path);
        if (problem) throw new Error(`invalid data file path "${path}": ${problem}`);
        if (text.length > MAX_DATA_FILE) throw new Error(`data file "${path}" is too large (${(text.length / 1048576).toFixed(1)} MB; at most 5 MB)`);
        const folders = allFolders(obj[FOLDERS_KEY] || [], [...Object.values(byId).map((s) => s.meta.name), ...Object.values(data).filter((d) => d.id !== id).map((d) => d.path)]);
        const clash = dataFileClash(path, data, folders, id);
        if (clash) throw new Error(clash);
        const file: DataFile = { id, path, text, savedAt: Date.now() };
        data[id] = file;
        const importers = dataDependants(path, plain(byId));
        if (prev && prev.path !== path) for (const x of dataDependants(prev.path, plain(byId))) if (!importers.includes(x)) importers.push(x);
        const kept = prev && folderOf(prev.path) !== folderOf(path) ? await keptFolders([prev.path]) : null;
        await commitDataFiles(byId, data, importers, kept ? { [FOLDERS_KEY]: kept } : {});
        return file;
    });
}

export function deleteDataFile(id: string): Promise<void> {
    return oneStoreWrite(async () => {
        const obj = await storageGet([STORE_KEY, DATA_FILES_KEY]);
        const byId: { [id: string]: Script } = obj[STORE_KEY] || {};
        const data: { [id: string]: DataFile } = obj[DATA_FILES_KEY] || {};
        const gone = data[id];
        if (!gone) return;
        delete data[id];
        const kept = await keptFolders([gone.path]);
        await commitDataFiles(byId, data, dataDependants(gone.path, plain(byId)), kept ? { [FOLDERS_KEY]: kept } : {});
    });
}

/** scripts, data files and a folder changed together (a package's files), and what else is written with them */
export interface WorkspaceChange {
    /** (explicit) folders added, empty ones included */
    folders?: string[];
    /** data files written: a new id adds one */
    data?: { id: string; path: string; text: string }[];
    /** scripts written: a new id adds one */
    scripts?: ScriptPartial[];
    deleteScripts?: string[];
    deleteData?: string[];
    /** read in the write queue, written with the same storage write: e.g. the package record */
    extra?: () => Promise<Record<string, any>>;
    /** given: an invalid data file (path, size, clash) is left out and reported here, instead of failing the change */
    onInvalid?: (why: string) => void;
}

/**
 * Write a {@link WorkspaceChange} as one storage write: every script, data
 * file, folder and `extra` key lands, or (the write fails) none does. The
 * scripts and the scripts importing what changed compile against the new
 * state first. Throws on an invalid data file (path, size, clash) unless
 * `onInvalid` takes it; an invalid folder is left out (and reported there).
 */
export function commitWorkspace(change: WorkspaceChange): Promise<Script[]> {
    return whileBusy(async () => {
        const scripts = change.scripts ?? [];
        const data = change.data ?? [];
        // downloads go before the write queue (a switch doesn't wait on the network)
        const known = (await readList()).byId;
        const manifests = data.filter((d) => /(^|\/)package\.json$/i.test(d.path));
        if (scripts.length || manifests.length) await ensurePackages(scripts.map((p) => ({ name: p.name ?? known[p.id]?.meta.name ?? "Untitled script", code: p.code })), { retry: true, ...(manifests.length ? { data: manifests.map(({ path, text }) => ({ path, text })) } : {}) });
        return oneStoreWrite(() => commitWorkspaceNow(change));
    }, "scriptStore:commit");
}

async function commitWorkspaceNow(change: WorkspaceChange): Promise<Script[]> {
    const obj = await storageGet([STORE_KEY, ORDER_KEY, DATA_FILES_KEY, FOLDERS_KEY]);
    const byId: { [id: string]: Script } = obj[STORE_KEY] || {};
    let order: string[] = obj[ORDER_KEY] || Object.keys(byId);
    const files: { [id: string]: DataFile } = obj[DATA_FILES_KEY] || {};
    const explicit: string[] = obj[FOLDERS_KEY] || [];
    const before = plain(byId);
    const keepFolders: string[] = [];
    // names whose importers compile again: scripts and data files changed, moved or gone
    const changedScripts: string[] = [];
    const changedData: string[] = [];

    for (const id of change.deleteScripts ?? []) {
        const gone = byId[id];
        if (!gone) continue;
        delete byId[id];
        changedScripts.push(gone.meta.name);
        keepFolders.push(gone.meta.name);
    }
    order = order.filter((id) => byId[id]);
    for (const id of change.deleteData ?? []) {
        const gone = files[id];
        if (!gone) continue;
        delete files[id];
        changedData.push(gone.path);
        keepFolders.push(gone.path);
    }

    const folders = [...explicit];
    for (const folder of change.folders ?? []) {
        const problem = folderPathProblem(folder);
        if (problem) {
            change.onInvalid?.(`invalid folder name "${folder}": ${problem}`);
            continue;
        }
        const file = [folder, ...ancestorFolders(folder)].find((f) => Object.values(files).some((d) => d.path.toLowerCase() === f.toLowerCase()));
        if (file) change.onInvalid?.(`"${file}" is a data file`);
        else if (!folders.some((f) => f.toLowerCase() === folder.toLowerCase())) folders.push(folder);
    }

    const now = Date.now();
    for (const d of change.data ?? []) {
        const prev = files[d.id];
        const problem = dataFilePathProblem(d.path);
        const all = allFolders(folders, [...Object.values(byId).map((s) => s.meta.name), ...Object.values(files).filter((x) => x.id !== d.id).map((x) => x.path)]);
        const why = problem
            ? `invalid data file path "${d.path}": ${problem}`
            : d.text.length > MAX_DATA_FILE
              ? `data file "${d.path}" is too large (${(d.text.length / 1048576).toFixed(1)} MB; at most 5 MB)`
              : dataFileClash(d.path, files, all, d.id);
        if (why) {
            if (!change.onInvalid) throw new Error(why);
            change.onInvalid(why);
            continue;
        }
        files[d.id] = { id: d.id, path: d.path, text: d.text, savedAt: now };
        if (!prev || prev.text !== d.text || prev.path !== d.path) changedData.push(d.path);
        if (prev && prev.path !== d.path) {
            changedData.push(prev.path);
            if (folderOf(prev.path) !== folderOf(d.path)) keepFolders.push(prev.path);
        }
    }

    const prevById = new Map<string, Script | undefined>();
    for (const partial of change.scripts ?? []) {
        const prev = byId[partial.id];
        prevById.set(partial.id, prev);
        const name = partial.name ?? prev?.meta.name ?? "Untitled script";
        byId[partial.id] = {
            id: partial.id,
            code: partial.code,
            enabled: partial.enabled ?? prev?.enabled ?? true,
            createdAt: prev?.createdAt ?? now,
            updatedAt: now,
            error: prev?.error ?? null,
            meta: prev?.meta ? { ...prev.meta, name } : { name, active: false, routes: [], match: [] },
            paramDefs: prev?.paramDefs,
        };
        if (!order.includes(partial.id)) order.push(partial.id);
        if (!prev || prev.code !== partial.code || prev.meta.name !== name) {
            changedScripts.push(name);
            if (prev && prev.meta.name !== name) changedScripts.push(prev.meta.name);
        }
        if (prev && folderOf(prev.meta.name) !== folderOf(name)) keepFolders.push(prev.meta.name);
    }

    for (const p of keepFolders) {
        const f = folderOf(p);
        if (f && !folders.some((x) => x.toLowerCase() === f.toLowerCase())) folders.push(f);
    }

    const after = plain(byId);
    const toCompile = new Set<string>(prevById.keys());
    for (const id of dependantsOf(changedScripts, after)) toCompile.add(id);
    for (const path of changedData) for (const id of dataDependants(path, after)) toCompile.add(id);
    await withDataSnapshot(files, async () => {
        if (toCompile.size) {
            const compiled = await compileManyForStorage(after, [...toCompile].filter((id) => byId[id]), await loadAllParamValues(), { download: false });
            for (const id of toCompile) {
                const s = byId[id];
                const c = compiled.get(id);
                if (!s || !c || c.error === SANDBOX_COMPILE_FAILED) continue;
                byId[id] = { ...s, meta: { ...c.meta, name: s.meta.name }, paramDefs: c.paramDefs ?? s.paramDefs, error: c.error };
            }
        }
        const extra = (await change.extra?.()) ?? {};
        await storageSet({ ...extra, [STORE_KEY]: byId, [ORDER_KEY]: order, [DATA_FILES_KEY]: files, [FOLDERS_KEY]: folders });
    });

    for (const id of change.deleteScripts ?? []) {
        void clearScriptErrors(id);
        void clearScriptTypeErrors(id);
    }
    void prunePackages(plain(byId));
    for (const [id, prev] of prevById) {
        const cur = byId[id];
        if (prev && prev.meta.name !== cur.meta.name) for (const fn of renameListeners) await fn(prev.meta.name, cur.meta.name);
    }
    // what changed runs new code (or data) from now on: its earlier runtime errors no longer apply
    for (const id of toCompile) if (!prevById.has(id) || prevById.get(id)?.code !== byId[id]?.code) void clearScriptErrors(id);
    for (const id of dependantsOf(changedScripts, before)) if (byId[id]) void clearScriptErrors(id);
    notify();
    return (change.scripts ?? []).map((p) => byId[p.id]);
}

/** add an (empty) folder; its missing parents are implied. Throws on an invalid path or a clash with a data file. */
export function createFolder(path: string): Promise<void> {
    return oneStoreWrite(async () => {
        const problem = folderPathProblem(path);
        if (problem) throw new Error(`invalid folder name "${path}": ${problem}`);
        const data = await loadDataStore();
        const clash = [path, ...ancestorFolders(path)].find((f) => Object.values(data).some((d) => d.path.toLowerCase() === f.toLowerCase()));
        if (clash) throw new Error(`"${clash}" is a data file`);
        const folders = await loadFolderList();
        if (folders.some((f) => f.toLowerCase() === path.toLowerCase())) return;
        await storageSet({ [FOLDERS_KEY]: [...folders, path] });
        notify();
    });
}

/**
 * Rename/move a folder: every script, data file and subfolder in it moves
 * along (scripts keep their settings.json sections, like a script rename).
 * Import specifiers elsewhere are not rewritten. Throws on an invalid
 * target, a move into itself, or a clash.
 */
export function renameFolder(from: string, to: string): Promise<void> {
    return oneStoreWrite(async () => {
        if (from === to) return;
        const problem = folderPathProblem(to);
        if (problem) throw new Error(`invalid folder name "${to}": ${problem}`);
        if (isInFolder(to, from)) throw new Error(`can't move "${from}" into itself`);
        const obj = await storageGet([STORE_KEY, DATA_FILES_KEY, FOLDERS_KEY]);
        const byId: { [id: string]: Script } = obj[STORE_KEY] || {};
        const data: { [id: string]: DataFile } = obj[DATA_FILES_KEY] || {};
        const explicit: string[] = obj[FOLDERS_KEY] || [];
        const scripts = Object.values(byId);
        const files = Object.values(data);
        const existing = allFolders(explicit, [...scripts.map((s) => s.meta.name), ...files.map((d) => d.path)]);
        if (!existing.includes(from)) throw new Error(`no folder "${from}"`);
        // only a case change may land on an existing folder (itself)
        if (to.toLowerCase() !== from.toLowerCase() && existing.some((f) => f.toLowerCase() === to.toLowerCase())) throw new Error(`a folder "${to}" already exists`);
        const dataClash = [to, ...ancestorFolders(to)].find((f) => files.some((d) => !isInFolder(d.path, from) && d.path.toLowerCase() === f.toLowerCase()));
        if (dataClash) throw new Error(`"${dataClash}" is a data file`);
        const before = plain(byId);
        const renamed: [string, string][] = [];
        const moved: string[] = [];
        for (const s of scripts) {
            if (!isInFolder(s.meta.name, from)) continue;
            const next = movedPath(s.meta.name, from, to);
            if (scriptNameProblem(next)) throw new Error(`can't move "${s.meta.name}": ${scriptNameProblem(next)}`);
            renamed.push([s.meta.name, next]);
            moved.push(s.id);
        }
        const takenKeys = new Set(scripts.filter((s) => !isInFolder(s.meta.name, from)).map((s) => scriptFileKey(s.meta.name)));
        const taken = renamed.find(([, next]) => takenKeys.has(scriptFileKey(next)));
        if (taken) throw new Error(`a script named "${taken[1]}" already exists`);
        const movedData: [string, string][] = [];
        for (const d of files) {
            if (!isInFolder(d.path, from)) continue;
            const next = movedPath(d.path, from, to);
            movedData.push([d.path, next]);
            data[d.id] = { ...d, path: next };
        }
        for (const s of scripts) if (moved.includes(s.id)) byId[s.id] = { ...s, meta: { ...s.meta, name: movedPath(s.meta.name, from, to) } };
        const after = plain(byId);
        const folders = explicit.map((f) => (f.toLowerCase() === from.toLowerCase() ? to : movedPath(f, from, to)));
        if (!folders.includes(to)) folders.push(to);
        // the moved scripts resolve their relative imports from the new folder;
        // whatever imported the old or imports the new paths recompiles
        const affected = new Set(moved);
        for (const [a, b] of renamed) for (const id of [...dependantsOf(a, before), ...dependantsOf(b, after)]) affected.add(id);
        for (const [a, b] of movedData) for (const id of [...dependantsOf(a, before, "data"), ...dependantsOf(b, after, "data")]) affected.add(id);
        await withDataSnapshot(data, async () => {
            await recompileMeta(byId, [...affected], await loadAllParamValues());
            await storageSet({ [STORE_KEY]: byId, [DATA_FILES_KEY]: data, [FOLDERS_KEY]: folders });
        });
        for (const [a, b] of renamed) for (const fn of renameListeners) await fn(a, b);
        for (const id of affected) void clearScriptErrors(id);
        notify();
    });
}

/** delete a folder and everything in it; the counts of what went */
export function deleteFolder(path: string): Promise<{ scripts: number; dataFiles: number; folders: number }> {
    return oneStoreWrite(async () => {
        const obj = await storageGet([STORE_KEY, ORDER_KEY, DATA_FILES_KEY, FOLDERS_KEY]);
        const byId: { [id: string]: Script } = obj[STORE_KEY] || {};
        const order: string[] = obj[ORDER_KEY] || Object.keys(byId);
        const data: { [id: string]: DataFile } = obj[DATA_FILES_KEY] || {};
        const explicit: string[] = obj[FOLDERS_KEY] || [];
        const inside = (p: string) => isInFolder(p, path);
        const before = plain(byId);
        const goneScripts = Object.values(byId).filter((s) => inside(s.meta.name));
        const goneData = Object.values(data).filter((d) => inside(d.path));
        const subfolders = allFolders(explicit, [...before.map((s) => s.name), ...Object.values(data).map((d) => d.path)]).filter(inside);
        for (const s of goneScripts) {
            delete byId[s.id];
            void clearScriptErrors(s.id);
            void clearScriptTypeErrors(s.id);
        }
        for (const d of goneData) delete data[d.id];
        const importers = new Set<string>();
        for (const s of goneScripts) for (const id of dependantsOf(s.meta.name, before)) if (byId[id]) importers.add(id);
        for (const d of goneData) for (const id of dependantsOf(d.path, before, "data")) if (byId[id]) importers.add(id);
        const folders = explicit.filter((f) => f.toLowerCase() !== path.toLowerCase() && !inside(f));
        // its parent stays
        const parent = folderOf(path);
        if (parent && !folders.some((f) => f.toLowerCase() === parent.toLowerCase())) folders.push(parent);
        await withDataSnapshot(data, async () => {
            if (importers.size) await recompileMeta(byId, [...importers], await loadAllParamValues());
            await storageSet({
                [STORE_KEY]: byId,
                [ORDER_KEY]: order.filter((id) => byId[id]),
                [DATA_FILES_KEY]: data,
                [FOLDERS_KEY]: folders,
            });
        });
        if (goneScripts.length) void prunePackages(plain(byId));
        notify();
        return { scripts: goneScripts.length, dataFiles: goneData.length, folders: subfolders.length };
    });
}

// ---- per-script KV storage ----
// In IndexedDB, one record per key (engine/storeDb).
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

// ---- per-script layer set by the user (popup, Editor, .tweak/settings.json) ----
const LAYERS_KEY = STORAGE_KEYS.SCRIPT_LAYERS;

/** The user's layer per script id: { scriptId: layer }. */
export async function loadScriptLayers(): Promise<Record<string, Layer>> {
    const all = (await storageGet(LAYERS_KEY))[LAYERS_KEY] || {};
    return Object.fromEntries(Object.entries(all).filter(([, l]) => isLayer(l))) as Record<string, Layer>;
}

/** Sets (or, with undefined, clears) the user's layer for a script and reloads the strategies. */
export function setScriptLayer(scriptId: string, layer: Layer | undefined): Promise<void> {
    // read, changed and written back: one at a time, or two at once would keep only one
    return oneStoreWrite(async () => {
        const all = await loadScriptLayers();
        if (all[scriptId] === layer) return;
        if (layer) all[scriptId] = layer;
        else delete all[scriptId];
        await storageSet({ [LAYERS_KEY]: all });
        notify();
    });
}

// ---- per-script parameter values (tweak.params) ----
const PARAMS_KEY = STORAGE_KEYS.PARAMS;

/** Load all stored param values: { scriptId: { key: value } }. */
export async function loadAllParamValues(): Promise<{ [scriptId: string]: Record<string, any> }> {
    const obj = await storageGet(PARAMS_KEY);
    return obj[PARAMS_KEY] || {};
}

export async function getParamValues(scriptId: string): Promise<Record<string, any>> {
    return (await loadAllParamValues())[scriptId] || {};
}

/**
 * A script's code assigned a param (`cfg.on = false`, shared/paramsProxy):
 * saved like a ⚙ change and logged. `lib`: a library's param, which the
 * script (`scriptId`) must import.
 */
// one write at a time: each reads, changes and writes back all values, so
// two at once (code setting two params in one click) would lose one
let paramWrites: Promise<void> = Promise.resolve();
function oneParamWrite(fn: () => Promise<void>): Promise<void> {
    const run = paramWrites.then(fn);
    paramWrites = run.catch(() => {});
    return run;
}

export function setParamFromCode(scriptId: string, key: unknown, value: unknown, lib?: unknown): Promise<void> {
    return oneParamWrite(() => paramFromCode(scriptId, key, value, lib));
}

async function paramFromCode(scriptId: string, key: unknown, value: unknown, lib?: unknown): Promise<void> {
    const byId: { [id: string]: Script } = (await storageGet(STORE_KEY))[STORE_KEY] || {};
    const s = byId[scriptId];
    if (!s || typeof key !== "string") return;
    let t: Script | undefined = s;
    if (lib !== undefined) {
        const users = typeof lib === "string" ? dependantsOf(lib, plain(byId)) : [];
        t = Object.values(byId).find((x) => x.meta.name === lib && users.includes(scriptId));
        if (!t) return log(`[${s.meta.name}] param ${key}: ${JSON.stringify(lib)} isn't a library this script imports`, { level: "error", scriptId });
    }
    const found = findParamDef(t.paramDefs, key);
    if (!found) return log(`[${t.meta.name}] param ${key}: there's no such parameter`, { level: "error", scriptId });
    if (!isValidParamValue(found.def, value)) return log(`[${t.meta.name}] param ${key} can't be ${JSON.stringify(value)}`, { level: "error", scriptId });
    const now = getParamAtPath(resolveParamValues(t.paramDefs!, await getParamValues(t.id)), found.path);
    if (JSON.stringify(now) === JSON.stringify(value)) return;
    await writeParamValue(t.id, key, value, found.path);
    log(`[${t.meta.name}] param ${key} = ${JSON.stringify(value)} (set by ${t === s ? "the script" : s.meta.name})`, { scriptId: t.id });
}

export function setParamValue(scriptId: string, key: string, value: any): Promise<void> {
    return oneParamWrite(() => writeParamValue(scriptId, key, value));
}

async function writeParamValue(scriptId: string, key: string, value: any, knownPath?: string[]): Promise<void> {
    const obj = await storageGet(STORE_KEY);
    const byId: { [id: string]: Script } = obj[STORE_KEY] || {};
    const s = byId[scriptId];
    const path = knownPath ?? findParamDef(s?.paramDefs, key)?.path ?? (key.includes(".") ? key.split(".") : [key]);
    const all = await loadAllParamValues();
    all[scriptId] = setParamAtPath(all[scriptId], path, value);
    await storageSet({ [PARAMS_KEY]: all });
    // handlers/params may depend on param values (an entry that registers
    // handlers only when a param is on gains its routes): refresh the
    // stored meta of the script and its importers
    const changed = s ? await recompileMeta(byId, [scriptId, ...dependantsOf(s.meta.name, plain(byId)).filter((id) => id !== scriptId)], all) : [];
    if (changed.length) {
        await oneStoreWrite(async () => {
            // re-read: a save may have landed while compiling (MV3: sandbox RPC)
            const fresh: { [id: string]: Script } = (await storageGet(STORE_KEY))[STORE_KEY] || {};
            for (const id of changed) {
                const u = byId[id];
                if (fresh[id]?.code !== u.code) continue;
                // a value the script can't load with (e.g. its `parse` throws) is
                // a compile error: stored below, shown in the Problems view
                fresh[id] = { ...fresh[id], meta: u.meta, paramDefs: u.paramDefs, error: u.error };
            }
            await storageSet({ [STORE_KEY]: fresh });
        });
    }
    notify();
}

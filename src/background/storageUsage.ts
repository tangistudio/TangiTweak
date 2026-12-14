/**
 * Storage and runtime memory overview: measures chrome.storage.local,
 * chrome.storage.session, IndexedDB (tweak data, log archive and store snapshots),
 * in-memory buffers (stores, network, logs) and the engine's in-memory caches,
 * broken down globally and per TangiTweak.
 */
import { listScripts, type Script } from "./engine/scriptStore";
import { DATA_FILES_KEY, ensureDataFiles, localGet, type DataFile } from "./engine/dataFiles";
import { listAllStores, storeOwner } from "./engine/stores";
import { all as snapshotsAll } from "./engine/snapshots";
import * as storeDb from "./engine/storeDb";
import { allLogs, clearLogHistory } from "./engine/logs";
import { clearDebugBuffer, getDebugBuffer } from "../shared/debugLog";
import { clearSaved, savedLines } from "./logArchive";
import { clearNetwork, networkSnapshot } from "./network";
import { clearAnalyzeCache } from "./compileHost";
import { loadedPackages, packageUrlsIn, prunePackages } from "./engine/packageImports";
import { reloadSignatures } from "./engine/pipeline";
import { minifiedHeld } from "./engine/bundleMode";
import { wantedSite } from "./userScripts";
import { loadedSupportFiles } from "./folderSync/supportFiles";
import { cachedParses } from "../shared/scriptSource";
import { cachedCodeOnly } from "../shared/codeScan";
import { PACKAGE_MODULES_KEY, PACKAGE_TYPINGS_KEY, packageClosure, type PackageModules, type StoredTypings } from "../shared/packageImports";
import { bundleOf, dataReader, scriptRoles } from "../shared/tweakBundle";
import { storeWarnBytes, jsonBytes } from "../shared/storeOps";
import {
    STORAGE_KEYS,
    classifyLocalKey,
    findOrphanScriptStoreKeys,
    matchesSessionStoreKey,
    scriptIdFromLocalStoreKey,
} from "./storageRegistry";

export interface HeapUsage {
    used: number;
    total: number;
    limit: number;
}

export interface UsageBucket {
    id: string;
    label: string;
    kind: "storage" | "session" | "memory" | "cache";
    bytes: number;
    detail: string;
    count?: number;
    warn?: boolean;
}

export interface TweakUsage {
    id: string;
    name: string;
    enabled: boolean;
    scriptCount: number;
    fileCount: number;
    codeBytes: number;
    filesBytes: number;
    storeDiskBytes: number;
    storeMemBytes: number;
    sessionBytes: number;
    /** Shared npm module + typing cache referenced by this tweak (not added to totalBytes). */
    sharedPackageBytes: number;
    sharedPackageCount: number;
    /** Direct footprint: code + files + disk stores + live stores + session snapshots/cache. */
    totalBytes: number;
    stores: { global: number; tab: number; page: number };
    /** stores of a quarter of the cap (storeWarnBytes) or more, biggest first (a tab or page store: its biggest copy) */
    bigStores?: { name: string; scope: "global" | "tab" | "page"; bytes: number }[];
}

export interface StorageUsageReport {
    collectedAt: number;
    summary: {
        localBytes: number;
        sessionBytes: number;
        sessionQuota: number;
        idbBytes: number;
        memoryBytes: number;
        /** the engine's in-memory caches (the "cache" buckets): estimated, they can't be cleared */
        cacheBytes: number;
        originUsage: number | null;
        originQuota: number | null;
        bgHeap: HeapUsage | null;
    };
    global: UsageBucket[];
    tweaks: TweakUsage[];
    counts: {
        orphanStores: number;
        orphanBytes: number;
        logLines: number;
        networkEntries: number;
    };
}

export type CleanupAction = "logs" | "network" | "caches";

const DEFAULT_SESSION_QUOTA = 10 * 1024 * 1024;

function approxBytes(value: unknown): number {
    if (value === undefined) return 0;
    try {
        return jsonBytes(value);
    } catch {
        return 0;
    }
}

async function getBytesInUseSafe(area: chrome.storage.StorageArea | undefined): Promise<number | null> {
    if (!area || typeof (area as any).getBytesInUse !== "function") return null;
    try {
        return await new Promise<number | null>((resolve) => {
            let settled = false;
            const done = (n: number) => {
                if (settled) return;
                settled = true;
                void chrome.runtime?.lastError;
                resolve(typeof n === "number" && Number.isFinite(n) ? n : null);
            };
            const ret: any = (area as any).getBytesInUse(null, done);
            if (ret && typeof ret.then === "function") void ret.then(done, () => resolve(null));
        });
    } catch {
        return null;
    }
}

async function sessionGetAll(): Promise<Record<string, any>> {
    const area = (globalThis as any).chrome?.storage?.session;
    if (!area) return {};
    try {
        return await new Promise<Record<string, any>>((resolve) => {
            let settled = false;
            const done = (d: any) => {
                if (settled) return;
                settled = true;
                void chrome.runtime?.lastError;
                resolve(d || {});
            };
            const ret: any = area.get(null, done);
            if (ret && typeof ret.then === "function") void ret.then(done, () => resolve({}));
        });
    } catch {
        return {};
    }
}

function readHeap(): HeapUsage | null {
    const m = (globalThis.performance as any)?.memory;
    if (!m || typeof m.usedJSHeapSize !== "number") return null;
    return { used: m.usedJSHeapSize, total: m.totalJSHeapSize, limit: m.jsHeapSizeLimit };
}

function plural(n: number, one: string, many = `${one}s`): string {
    return `${n} ${n === 1 ? one : many}`;
}

/** a cache row over this warns */
const CACHE_WARN_BYTES = 10 * 1024 * 1024;
/**
 * An Acorn node with its `loc` and `range`. Measured in a heap snapshot of the
 * background worker: 125,043 cached nodes retained 17.9 MB (p10–p90 145–155 B a node).
 */
const AST_NODE_BYTES = 150;

/** V8 keeps a string at 2 bytes a char once any char is above U+00FF */
const strBytes = (s: string): number => (/[^\x00-\xff]/.test(s) ? 2 : 1) * s.length;

/** the bytes of every string `v` holds (keys included; the objects themselves aren't counted) */
function heldStringBytes(v: unknown): number {
    let n = 0;
    const seen = new Set<object>();
    const stack: unknown[] = [v];
    while (stack.length) {
        const x = stack.pop();
        if (typeof x === "string") n += strBytes(x);
        if (!x || typeof x !== "object" || seen.has(x)) continue;
        seen.add(x);
        if (Array.isArray(x)) for (const y of x) stack.push(y);
        else if (x instanceof Map) for (const [k, y] of x) stack.push(k, y);
        else for (const k in x) stack.push(k, (x as any)[k]);
    }
    return n;
}

function astNodeCount(ast: unknown): number {
    let n = 0;
    const seen = new Set<object>();
    const stack: unknown[] = [ast];
    while (stack.length) {
        const x: any = stack.pop();
        if (seen.has(x)) continue;
        seen.add(x);
        if (Array.isArray(x)) {
            for (const y of x) if (y && typeof y === "object") stack.push(y);
        } else {
            if (typeof x.type === "string") n++;
            for (const k in x) if (k !== "loc" && k !== "range" && x[k] && typeof x[k] === "object") stack.push(x[k]);
        }
    }
    return n;
}

/**
 * The engine's in-memory caches, estimated from what they hold: the background
 * worker can't read its own heap (no `performance.memory` there).
 */
async function engineCaches(): Promise<UsageBucket[]> {
    let parses = 0;
    let nodes = 0;
    let esmBytes = 0;
    for (const p of cachedParses()) {
        parses++;
        if (p) {
            nodes += astNodeCount(p.ast);
            esmBytes += strBytes(p.esmJs);
        }
    }
    const scans = [...cachedCodeOnly()];
    const site = wantedSite();
    // a package's unit is one string however many tweaks register it
    const units = new Set(site.flatMap((s) => s.units));
    const unitBytes = [...units].reduce((n, u) => n + strBytes(u), 0);
    const min = minifiedHeld();
    const pkgs = loadedPackages();
    const modCount = Object.keys(pkgs.modules).length;
    const typCount = Object.keys(pkgs.typings).length;
    const support = await loadedSupportFiles();
    const supportCount = support.reduce((n, f) => n + Object.keys(f).length, 0);
    const rows: Omit<UsageBucket, "kind">[] = [
        { id: "parseCache", label: "Parsed script ASTs", bytes: nodes * AST_NODE_BYTES + esmBytes, count: parses, detail: `${plural(parses, "source")}, ${nodes.toLocaleString("en-US")} nodes` },
        { id: "codeScanCache", label: "Code scan cache", bytes: heldStringBytes(scans), count: scans.length, detail: plural(scans.length, "source") },
        { id: "onSiteCode", label: "onSite code", bytes: unitBytes, count: site.length, detail: `${plural(site.length, "script")}, ${plural(units.size, "unit")}` },
        { id: "minifiedCode", label: "Optimized package code", bytes: min.reduce((n, b) => n + strBytes(b), 0), count: min.length, detail: plural(min.length, "minified module") },
        { id: "reloadSignatures", label: "Reload change signatures", bytes: heldStringBytes(reloadSignatures()), detail: "the last reload's" },
        { id: "packagesInMemory", label: "Package code & typings", bytes: heldStringBytes(pkgs), count: modCount + typCount, detail: `${plural(modCount, "module")}, ${plural(typCount, "typing")}` },
        { id: "supportFiles", label: "SDK & built-in typings", bytes: heldStringBytes(support), count: supportCount, detail: support.length ? plural(supportCount, "file") : "not loaded" },
    ];
    return rows.map((r) => ({ ...r, kind: "cache", ...(r.bytes >= CACHE_WARN_BYTES ? { warn: true } : {}) }));
}

/** every tweak's saved keys in IndexedDB, by script id ({} when it can't be read) */
async function tweakDataAll(): Promise<Record<string, Record<string, any>>> {
    try {
        return await storeDb.all();
    } catch {
        return {};
    }
}

/** chrome.storage.local.get that fails when the read does, instead of answering {} */
function localGetOrThrow(keys: string | string[] | null): Promise<Record<string, any>> {
    return new Promise((resolve, reject) =>
        chrome.storage.local.get(keys as any, (d) => {
            const err = chrome.runtime?.lastError;
            if (err || !d) reject(new Error(err?.message ?? "chrome.storage.local read failed"));
            else resolve(d);
        })
    );
}

export async function collectStorageUsage(): Promise<StorageUsageReport> {
    const tweakData = await tweakDataAll();
    const [localAll, sessionAll, snapshots, localNativeBytes, sessionNativeBytes, scripts, saved, originEst] = await Promise.all([
        localGet(null),
        sessionGetAll(),
        typeof indexedDB === "undefined" ? {} : snapshotsAll().catch(() => ({})),
        getBytesInUseSafe((globalThis as any).chrome?.storage?.local),
        getBytesInUseSafe((globalThis as any).chrome?.storage?.session),
        listScripts(),
        savedLines(Infinity),
        navigator.storage?.estimate?.().catch(() => null) ?? Promise.resolve(null),
    ]);
    await ensureDataFiles();
    const liveStores = await listAllStores(scripts);
    const memLogs = allLogs();
    const debugLogs = getDebugBuffer();
    const netEntries = networkSnapshot();

    const scriptsById: Record<string, Script> = localAll[STORAGE_KEYS.SCRIPTS] || {};
    const dataById: Record<string, DataFile> = localAll[DATA_FILES_KEY] || {};
    const dataList = Object.values(dataById);
    const paramsMap: Record<string, any> = localAll[STORAGE_KEYS.PARAMS] || {};
    const layersMap: Record<string, any> = localAll[STORAGE_KEYS.SCRIPT_LAYERS] || {};
    const pkgModules: PackageModules = localAll[PACKAGE_MODULES_KEY] || { aliases: {}, modules: {} };
    const pkgTypings: StoredTypings = localAll[PACKAGE_TYPINGS_KEY] || { files: {}, tops: {} };
    const analyzeCache: Record<string, any> = localAll[STORAGE_KEYS.ANALYZE_CACHE] || {};

    // Measure local storage buckets
    const scriptsBytes = approxBytes(localAll[STORAGE_KEYS.SCRIPTS]) + approxBytes(localAll[STORAGE_KEYS.SCRIPT_ENABLED]);
    const dataFilesBytes = approxBytes(localAll[DATA_FILES_KEY]);
    const pkgModBytes = approxBytes(localAll[PACKAGE_MODULES_KEY]);
    const pkgTypBytes = approxBytes(localAll[PACKAGE_TYPINGS_KEY]);
    const analyzeBytes = approxBytes(localAll[STORAGE_KEYS.ANALYZE_CACHE]);
    const analyzeCount = Object.keys(analyzeCache).length;

    let liveScriptStoreBytes = 0;
    let liveScriptStoreKeys = 0;
    let orphanStores = 0;
    let orphanBytes = 0;
    let syncBytes = 0;
    let otherLocalBytes = 0;
    let localSumBytes = 0;

    for (const [k, v] of Object.entries(localAll)) {
        const b = approxBytes(v);
        localSumBytes += b + k.length;
        const bucket = classifyLocalKey(k);
        if (bucket === "scripts" || bucket === "dataFiles" || bucket === "packageModules" || bucket === "packageTypings" || bucket === "analyzeCache") continue;
        const sid = scriptIdFromLocalStoreKey(k);
        if (sid !== null) {
            if (scriptsById[sid]) {
                liveScriptStoreBytes += b;
                liveScriptStoreKeys += Object.keys(v || {}).length;
            } else {
                orphanStores++;
                orphanBytes += b;
            }
        } else if (bucket === "tweakStores") {
            liveScriptStoreBytes += b;
        } else if (bucket === "folderSync") {
            syncBytes += b;
        } else {
            otherLocalBytes += b;
        }
    }

    for (const [sid, v] of Object.entries(tweakData)) {
        const b = approxBytes(v);
        if (scriptsById[sid]) {
            liveScriptStoreBytes += b;
            liveScriptStoreKeys += Object.keys(v).length;
        } else {
            orphanStores++;
            orphanBytes += b;
        }
    }

    // Measure session storage and the IndexedDB store snapshots
    let sessionOtherBytes = 0;
    let sessionSumBytes = 0;

    for (const [k, v] of Object.entries(sessionAll)) {
        const b = approxBytes(v);
        sessionSumBytes += b + k.length;
        sessionOtherBytes += b;
    }
    const snapshotEntries = Object.entries(snapshots);
    const sessionStoreBytes = snapshotEntries.reduce((sum, [, v]) => sum + approxBytes(v), 0);
    const sessionStoreCount = snapshotEntries.length;

    // Measure IndexedDB log archive + in-memory buffers
    const idbBytes = approxBytes(saved);
    const liveStoresBytes = liveStores.reduce((sum, st) => sum + st.bytes, 0);
    const netBytes = approxBytes(netEntries);
    const logMemBytes = approxBytes(memLogs) + approxBytes(debugLogs);

    // Group scripts & data files by TangiTweak bundle
    const roles = scriptRoles(scripts, dataList);
    const read = dataReader(dataList);
    const entryByLowerName = new Map<string, Script>();
    for (const s of scripts) {
        if (roles.get(s.id)?.role === "entry") entryByLowerName.set(s.meta.name.toLowerCase(), s);
    }

    interface GroupAcc {
        id: string;
        name: string;
        enabled: boolean;
        root: string | null;
        scripts: Script[];
        fileCount: number;
        codeBytes: number;
        filesBytes: number;
        storeDiskBytes: number;
        storeMemBytes: number;
        sessionBytes: number;
        stores: { global: number; tab: number; page: number };
        bigStores: Map<string, { name: string; scope: "global" | "tab" | "page"; bytes: number }>;
    }

    const groups = new Map<string, GroupAcc>();
    const groupByRoot = new Map<string, GroupAcc>();
    const scriptToGroup = new Map<string, GroupAcc>();

    const ensureGroup = (id: string, name: string, enabled: boolean, root: string | null): GroupAcc => {
        let g = groups.get(id);
        if (!g) {
            g = {
                id,
                name,
                enabled,
                root,
                scripts: [],
                fileCount: 0,
                codeBytes: 0,
                filesBytes: 0,
                storeDiskBytes: 0,
                storeMemBytes: 0,
                sessionBytes: 0,
                stores: { global: 0, tab: 0, page: 0 },
                bigStores: new Map(),
            };
            groups.set(id, g);
            if (root !== null) groupByRoot.set(root.toLowerCase(), g);
        }
        return g;
    };

    // First register entries (so module scripts attach cleanly to their entry's group)
    for (const s of scripts) {
        const r = roles.get(s.id);
        if (r?.role === "entry") {
            const b = bundleOf(s.meta.name, read);
            const g = ensureGroup(s.id, r.bundleName || s.meta.name, s.enabled, b?.root ?? null);
            g.scripts.push(s);
            scriptToGroup.set(s.id, g);
        }
    }

    // Attach modules to their entry's group; standalone/rewrite scripts get their own row
    for (const s of scripts) {
        if (scriptToGroup.has(s.id)) continue;
        const r = roles.get(s.id);
        const owner = r?.role === "module" && r.entry ? entryByLowerName.get(r.entry.toLowerCase()) : undefined;
        const g = owner
            ? scriptToGroup.get(owner.id)!
            : ensureGroup(s.id, s.meta.name, s.enabled, bundleOf(s.meta.name, read)?.root ?? null);
        g.scripts.push(s);
        scriptToGroup.set(s.id, g);
    }

    // Attribute per-script code, disk storage, params, layers, and store snapshots
    for (const s of scripts) {
        const g = scriptToGroup.get(s.id)!;
        g.codeBytes += approxBytes(scriptsById[s.id] ?? s);
        const storeVal = tweakData[s.id];
        if (storeVal !== undefined) g.storeDiskBytes += approxBytes(storeVal);
        if (paramsMap[s.id] !== undefined) g.storeDiskBytes += approxBytes(paramsMap[s.id]);
        if (layersMap[s.id] !== undefined) g.storeDiskBytes += approxBytes(layersMap[s.id]);
        if (analyzeCache[s.id] !== undefined) g.storeDiskBytes += approxBytes(analyzeCache[s.id]);
        for (const [k, v] of snapshotEntries) {
            if (matchesSessionStoreKey(k, s.id)) g.sessionBytes += approxBytes(v);
        }
    }

    // Attribute data files to their owning bundle
    let unbundledFiles = 0;
    let unbundledBytes = 0;
    for (const d of dataList) {
        const b = bundleOf(d.path, read);
        const g = b ? groupByRoot.get(b.root.toLowerCase()) : undefined;
        const bytes = approxBytes(d);
        if (g) {
            g.fileCount++;
            g.filesBytes += bytes;
        } else {
            unbundledFiles++;
            unbundledBytes += bytes;
        }
    }

    // Attribute live in-memory stores to their tweak
    for (const st of liveStores) {
        const g = scriptToGroup.get(st.scriptId);
        if (!g) continue;
        g.storeMemBytes += st.bytes;
        g.stores[st.scope]++;
        if (st.bytes >= storeWarnBytes(storeOwner.maxBytes)) {
            const k = `${st.scriptId}\u0000${st.scope}\u0000${st.name}`;
            if ((g.bigStores.get(k)?.bytes ?? -1) < st.bytes) g.bigStores.set(k, { name: st.name, scope: st.scope, bytes: st.bytes });
        }
    }

    // Compute shared package cache footprint referenced by each tweak (memoized per module/typing file)
    const modSize = new Map<string, number>();
    const typSize = new Map<string, number>();
    const moduleBytes = (u: string): number => {
        let n = modSize.get(u);
        if (n === undefined) {
            n = approxBytes(pkgModules.modules?.[u]);
            modSize.set(u, n);
        }
        return n;
    };
    const typingBytes = (p: string): number => {
        let n = typSize.get(p);
        if (n === undefined) {
            n = approxBytes(pkgTypings.files?.[p]);
            typSize.set(p, n);
        }
        return n;
    };

    const tweaks: TweakUsage[] = [...groups.values()].map((g) => {
        const urls = packageUrlsIn(g.scripts.map((s) => ({ name: s.meta.name, code: s.code })));
        let sharedPackageBytes = 0;
        if (urls.size) {
            for (const u of packageClosure(pkgModules, urls)) sharedPackageBytes += moduleBytes(u);
            const typPaths = new Set<string>();
            for (const u of urls) for (const p of pkgTypings.tops?.[u] ?? []) typPaths.add(p);
            for (const p of typPaths) sharedPackageBytes += typingBytes(p);
        }
        const totalBytes = g.codeBytes + g.filesBytes + g.storeDiskBytes + g.storeMemBytes + g.sessionBytes;
        return {
            id: g.id,
            name: g.name,
            enabled: g.enabled,
            scriptCount: g.scripts.length,
            fileCount: g.fileCount,
            codeBytes: g.codeBytes,
            filesBytes: g.filesBytes,
            storeDiskBytes: g.storeDiskBytes,
            storeMemBytes: g.storeMemBytes,
            sessionBytes: g.sessionBytes,
            sharedPackageBytes,
            sharedPackageCount: urls.size,
            totalBytes,
            stores: g.stores,
            ...(g.bigStores.size ? { bigStores: [...g.bigStores.values()].sort((a, b) => b.bytes - a.bytes) } : {}),
        };
    });

    if (unbundledFiles > 0) {
        tweaks.push({
            id: "__unbundled__",
            name: "(Unbundled data files)",
            enabled: false,
            scriptCount: 0,
            fileCount: unbundledFiles,
            codeBytes: 0,
            filesBytes: unbundledBytes,
            storeDiskBytes: 0,
            storeMemBytes: 0,
            sessionBytes: 0,
            sharedPackageBytes: 0,
            sharedPackageCount: 0,
            totalBytes: unbundledBytes,
            stores: { global: 0, tab: 0, page: 0 },
        });
    }

    tweaks.sort((a, b) => b.totalBytes - a.totalBytes || a.name.localeCompare(b.name));

    const modCount = Object.keys(pkgModules.modules || {}).length;
    const typCount = Object.keys(pkgTypings.files || {}).length;
    const sessionQuota = Number((globalThis as any).chrome?.storage?.session?.QUOTA_BYTES) || DEFAULT_SESSION_QUOTA;
    const localBytes = localNativeBytes ?? localSumBytes;
    const sessionBytes = sessionNativeBytes ?? sessionSumBytes;
    const memoryBytes = liveStoresBytes + netBytes + logMemBytes;
    const caches = await engineCaches();

    const global: UsageBucket[] = [
        { id: "scripts", label: "Scripts & code", kind: "storage", bytes: scriptsBytes, count: scripts.length, detail: plural(scripts.length, "file") },
        { id: "dataFiles", label: "Data files", kind: "storage", bytes: dataFilesBytes, count: dataList.length, detail: plural(dataList.length, "file") },
        { id: "tweakStores", label: "Tweak stores & KV", kind: "storage", bytes: liveScriptStoreBytes, count: liveScriptStoreKeys, detail: plural(liveScriptStoreKeys, "key") },
        { id: "packageModules", label: "Package cache", kind: "storage", bytes: pkgModBytes, count: modCount, detail: plural(modCount, "module") },
        { id: "packageTypings", label: "Package typings", kind: "storage", bytes: pkgTypBytes, count: typCount, detail: plural(typCount, "file") },
        { id: "folderSync", label: "Folder sync state", kind: "storage", bytes: syncBytes, detail: "sync hashes & order" },
        { id: "settings", label: "Settings, schedules & UI", kind: "storage", bytes: otherLocalBytes, detail: "prefs, errors & state" },
        ...(orphanStores > 0
            ? [{ id: "orphans", label: "Orphaned script storage", kind: "storage" as const, bytes: orphanBytes, count: orphanStores, detail: `${plural(orphanStores, "deleted script")}`, warn: true }]
            : []),
        { id: "logArchive", label: "Saved log archive (IndexedDB)", kind: "storage", bytes: idbBytes, count: saved.length, detail: plural(saved.length, "line") },
        { id: "analyzeCache", label: "Compile analyze cache", kind: "storage", bytes: analyzeBytes, count: analyzeCount, detail: plural(analyzeCount, "script") },
        { id: "sessionStores", label: "Live store snapshots (IndexedDB)", kind: "session", bytes: sessionStoreBytes, count: sessionStoreCount, detail: plural(sessionStoreCount, "entry", "entries") },
        { id: "sessionOther", label: "Session runtime state", kind: "session", bytes: sessionOtherBytes, detail: "pages, toasts & rules" },
        { id: "liveStores", label: "Live stores (in memory)", kind: "memory", bytes: liveStoresBytes, count: liveStores.length, detail: plural(liveStores.length, "store") },
        { id: "network", label: "Network capture buffer", kind: "memory", bytes: netBytes, count: netEntries.length, detail: plural(netEntries.length, "request") },
        { id: "logs", label: "Log & debug buffers", kind: "memory", bytes: logMemBytes, count: memLogs.length + debugLogs.length, detail: `${memLogs.length} log, ${debugLogs.length} debug` },
        ...caches,
    ];

    return {
        collectedAt: Date.now(),
        summary: {
            localBytes,
            sessionBytes,
            sessionQuota,
            idbBytes,
            memoryBytes,
            cacheBytes: caches.reduce((n, c) => n + c.bytes, 0),
            originUsage: typeof originEst?.usage === "number" ? originEst.usage : null,
            originQuota: typeof originEst?.quota === "number" ? originEst.quota : null,
            bgHeap: readHeap(),
        },
        global,
        tweaks,
        counts: {
            orphanStores,
            orphanBytes,
            logLines: memLogs.length + debugLogs.length + saved.length,
            networkEntries: netEntries.length,
        },
    };
}

/** Safe, non-destructive cleanup actions (never deletes scripts, data files, or active tweak stores). */
export async function cleanupStorage(action: CleanupAction): Promise<StorageUsageReport> {
    if (action === "logs") {
        clearDebugBuffer();
        clearLogHistory();
        await clearSaved();
    } else if (action === "network") {
        clearNetwork();
    } else if (action === "caches") {
        await clearAnalyzeCache();
        const scripts = await listScripts();
        await prunePackages(scripts.map((s) => ({ name: s.meta.name, code: s.code })));
        // Drop the saved data of scripts that no longer exist; a failed read (no
        // script list) would make every tweak's data look orphaned, so then keep it all
        const localAll = await localGetOrThrow(null).catch(() => null);
        const scriptsById = localAll?.[STORAGE_KEYS.SCRIPTS];
        if (!localAll || !scriptsById || typeof scriptsById !== "object") return collectStorageUsage();
        const liveIds = new Set(Object.keys(scriptsById));
        const orphans = findOrphanScriptStoreKeys(localAll, liveIds);
        if (orphans.length && (globalThis as any).chrome?.storage?.local?.remove) {
            await new Promise<void>((resolve) => chrome.storage.local.remove(orphans, () => (void chrome.runtime?.lastError, resolve())));
        }
        const goneData = Object.keys(await tweakDataAll()).filter((id) => !liveIds.has(id));
        if (goneData.length) await storeDb.removeScripts(goneData);
    }
    return collectStorageUsage();
}

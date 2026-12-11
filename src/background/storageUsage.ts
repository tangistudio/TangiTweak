/**
 * Storage and runtime memory overview: measures chrome.storage.local,
 * chrome.storage.session, IndexedDB log archive, and in-memory buffers
 * (stores, network, logs), broken down globally and per TangiTweak.
 */
import { listScripts, type Script } from "./engine/scriptStore";
import { DATA_FILES_KEY, ensureDataFiles, localGet, type DataFile } from "./engine/dataFiles";
import { listAllStores } from "./engine/stores";
import { allLogs, clearLogHistory } from "./engine/logs";
import { clearDebugBuffer, getDebugBuffer } from "../shared/debugLog";
import { clearSaved, savedLines } from "./logArchive";
import { clearNetwork, networkSnapshot } from "./network";
import { clearAnalyzeCache } from "./compileHost";
import { packageUrlsIn, prunePackages } from "./engine/packageImports";
import { PACKAGE_MODULES_KEY, PACKAGE_TYPINGS_KEY, packageClosure, type PackageModules, type StoredTypings } from "../shared/packageImports";
import { bundleOf, dataReader, scriptRoles } from "../shared/tweakBundle";
import { jsonBytes } from "../shared/storeOps";

export interface HeapUsage {
    used: number;
    total: number;
    limit: number;
}

export interface UsageBucket {
    id: string;
    label: string;
    kind: "storage" | "session" | "memory";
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
}

export interface StorageUsageReport {
    collectedAt: number;
    summary: {
        localBytes: number;
        sessionBytes: number;
        sessionQuota: number;
        idbBytes: number;
        memoryBytes: number;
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

const SCRIPT_STORE_PREFIX = "resStore.";
const SESSION_STORE_PREFIX = "ttStores.";
const ANALYZE_CACHE_KEY = "resAnalyzeCache";
const SYNC_KEYS = new Set(["folderSyncKnown", "resFolders", "resScriptOrder", "resMetaVersion"]);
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

export async function collectStorageUsage(): Promise<StorageUsageReport> {
    const [localAll, sessionAll, localNativeBytes, sessionNativeBytes, scripts, saved, originEst] = await Promise.all([
        localGet(null),
        sessionGetAll(),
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

    const scriptsById: Record<string, Script> = localAll.resScripts || {};
    const dataById: Record<string, DataFile> = localAll[DATA_FILES_KEY] || {};
    const dataList = Object.values(dataById);
    const paramsMap: Record<string, any> = localAll.resParams || {};
    const layersMap: Record<string, any> = localAll.resScriptLayers || {};
    const pkgModules: PackageModules = localAll[PACKAGE_MODULES_KEY] || { aliases: {}, modules: {} };
    const pkgTypings: StoredTypings = localAll[PACKAGE_TYPINGS_KEY] || { files: {}, tops: {} };
    const analyzeCache: Record<string, any> = localAll[ANALYZE_CACHE_KEY] || {};

    // Measure local storage buckets
    const scriptsBytes = approxBytes(localAll.resScripts);
    const dataFilesBytes = approxBytes(localAll[DATA_FILES_KEY]);
    const pkgModBytes = approxBytes(localAll[PACKAGE_MODULES_KEY]);
    const pkgTypBytes = approxBytes(localAll[PACKAGE_TYPINGS_KEY]);
    const analyzeBytes = approxBytes(localAll[ANALYZE_CACHE_KEY]);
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
        if (k === "resScripts" || k === DATA_FILES_KEY || k === PACKAGE_MODULES_KEY || k === PACKAGE_TYPINGS_KEY || k === ANALYZE_CACHE_KEY) continue;
        if (k.startsWith(SCRIPT_STORE_PREFIX)) {
            const sid = k.slice(SCRIPT_STORE_PREFIX.length);
            if (scriptsById[sid]) {
                liveScriptStoreBytes += b;
                liveScriptStoreKeys += Object.keys(v || {}).length;
            } else {
                orphanStores++;
                orphanBytes += b;
            }
        } else if (k === "resParams" || k === "resScriptLayers") {
            liveScriptStoreBytes += b;
        } else if (SYNC_KEYS.has(k)) {
            syncBytes += b;
        } else {
            otherLocalBytes += b;
        }
    }

    // Measure session storage buckets
    let sessionStoreBytes = 0;
    let sessionStoreCount = 0;
    let sessionOtherBytes = 0;
    let sessionSumBytes = 0;

    for (const [k, v] of Object.entries(sessionAll)) {
        const b = approxBytes(v);
        sessionSumBytes += b + k.length;
        if (k.startsWith(SESSION_STORE_PREFIX)) {
            sessionStoreBytes += b;
            sessionStoreCount++;
        } else {
            sessionOtherBytes += b;
        }
    }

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

    // Attribute per-script code, disk storage, params, layers, and session caches
    const sessionStoreEntries = Object.entries(sessionAll).filter(([k]) => k.startsWith(SESSION_STORE_PREFIX));
    for (const s of scripts) {
        const g = scriptToGroup.get(s.id)!;
        g.codeBytes += approxBytes(scriptsById[s.id] ?? s);
        const storeVal = localAll[SCRIPT_STORE_PREFIX + s.id];
        if (storeVal !== undefined) g.storeDiskBytes += approxBytes(storeVal);
        if (paramsMap[s.id] !== undefined) g.storeDiskBytes += approxBytes(paramsMap[s.id]);
        if (layersMap[s.id] !== undefined) g.storeDiskBytes += approxBytes(layersMap[s.id]);
        if (analyzeCache[s.id] !== undefined) g.storeDiskBytes += approxBytes(analyzeCache[s.id]);
        const sessKey = SESSION_STORE_PREFIX + s.id;
        const sessPrefix = sessKey + ".";
        for (const [k, v] of sessionStoreEntries) {
            if (k === sessKey || k.startsWith(sessPrefix)) g.sessionBytes += approxBytes(v);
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
        { id: "sessionStores", label: "Live store snapshots", kind: "session", bytes: sessionStoreBytes, count: sessionStoreCount, detail: plural(sessionStoreCount, "tweak") },
        { id: "sessionOther", label: "Session runtime state", kind: "session", bytes: sessionOtherBytes, detail: "pages, toasts & rules" },
        { id: "liveStores", label: "Live stores (in memory)", kind: "memory", bytes: liveStoresBytes, count: liveStores.length, detail: plural(liveStores.length, "store") },
        { id: "network", label: "Network capture buffer", kind: "memory", bytes: netBytes, count: netEntries.length, detail: plural(netEntries.length, "request") },
        { id: "logs", label: "Log & debug buffers", kind: "memory", bytes: logMemBytes, count: memLogs.length + debugLogs.length, detail: `${memLogs.length} log, ${debugLogs.length} debug` },
    ];

    return {
        collectedAt: Date.now(),
        summary: {
            localBytes,
            sessionBytes,
            sessionQuota,
            idbBytes,
            memoryBytes,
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
        // Drop orphaned resStore.<deletedScriptId> keys whose script no longer exists
        const localAll = await localGet(null);
        const liveIds = new Set(Object.keys(localAll.resScripts || {}));
        const orphans = Object.keys(localAll).filter((k) => k.startsWith(SCRIPT_STORE_PREFIX) && !liveIds.has(k.slice(SCRIPT_STORE_PREFIX.length)));
        if (orphans.length && (globalThis as any).chrome?.storage?.local?.remove) {
            await new Promise<void>((resolve) => chrome.storage.local.remove(orphans, () => (void chrome.runtime?.lastError, resolve())));
        }
    }
    return collectStorageUsage();
}

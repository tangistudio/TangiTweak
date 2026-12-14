/**
 * Single declarative registry of chrome.storage.local and chrome.storage.session
 * keys used by the background service worker.
 *
 * Key owners import canonical names from `STORAGE_KEYS`, and `storageUsage.ts`
 * classifies usage buckets and orphan cleanup from `STORAGE_REGISTRY` instead
 * of duplicating raw key strings and prefixes across modules.
 */
import { PACKAGE_MODULES_KEY, PACKAGE_TYPINGS_KEY } from "../shared/packageImports";
import { PACKAGES_KEY } from "../shared/packageModel";
import { DATA_FOLDER_KEY, SCRIPT_ENABLED_KEY } from "../shared/tweakData";

export const STORAGE_KEYS = {
    // ---- chrome.storage.local ----
    SCRIPTS: "resScripts",
    SCRIPT_ENABLED: SCRIPT_ENABLED_KEY,
    DATA_FILES: "resDataFiles",
    FOLDERS: "resFolders",
    SCRIPT_ORDER: "resScriptOrder",
    META_VERSION: "resMetaVersion",
    /** the old home of tweak data, before IndexedDB "tangitweak-stores" (engine/storeDb.ts): copied there once, kept */
    SCRIPT_STORE_PREFIX: "resStore.",
    /** set by the removed move of `resStore.*` to IndexedDB; no longer read */
    STORES_IN_IDB: "resStoresInIdb",
    /** true once every `resStore.*` value's keys are copied to IndexedDB (engine/scriptStore legacyCopied) */
    STORES_COPIED: "resStoresCopied",
    PARAMS: "resParams",
    SCRIPT_LAYERS: "resScriptLayers",
    ANALYZE_CACHE: "resAnalyzeCache",
    FOLDER_SYNC_KNOWN: "folderSyncKnown",
    FOLDER_SYNC_DATA_SIGS: "folderSyncDataSigs",
    PACKAGE_MODULES: PACKAGE_MODULES_KEY,
    PACKAGE_TYPINGS: PACKAGE_TYPINGS_KEY,
    PACKAGES: PACKAGES_KEY,
    DATA_FOLDER: DATA_FOLDER_KEY,
    SCHEDULES: "ttSchedules",
    TOAST_PREFS: "ttToastPrefs",
    USER_PROXY: "resUserProxy",
    MANAGER_OPEN: "resManagerOpen",
    BUNDLE_MODE: "ttBundleMode",
    BUNDLE_STABLE: "ttBundleStable",

    // ---- IndexedDB "tangitweak-snapshots" (engine/snapshots.ts) ----
    SESSION_STORES_PREFIX: "ttStores.",

    // ---- chrome.storage.session ----
    SESSION_SNAPSHOTS_MARK: "ttSnapshotsMark",
    SESSION_PAGES: "ttPages",
    SESSION_RULES_STATE: "ttRulesState",
    SESSION_TOAST_QUEUE: "ttToastQueue",
    SESSION_TOAST_SHOWN: "ttToastShown",
    SESSION_SITE_CSP_NONCE: "ttSiteCspNonce",
    SESSION_SITE_TAB_OVERRIDES: "ttSiteTabOverrides",
    SESSION_SCRIPT_ERRORS: "ttScriptErrors",
    SESSION_SCRIPT_TYPE_ERRORS: "ttScriptTypeErrors",
    SESSION_SCRIPT_RULE_ERRORS: "ttScriptRuleErrors",
    SESSION_SCRIPT_ROUTE_WARNINGS: "ttScriptRouteWarnings",
    SESSION_BADGE_TABS: "badgeTabs",
    SESSION_PAGES_GIVEN: "ttPagesGiven",
    /** hidden tabs a hot update skipped: they catch up when shown (engine/pipeline) */
    SESSION_STALE_TABS: "ttStaleTabs",
} as const;

export type LocalUsageBucket =
    | "scripts"
    | "dataFiles"
    | "tweakStores"
    | "packageModules"
    | "packageTypings"
    | "folderSync"
    | "analyzeCache"
    | "settings";

export type SessionUsageBucket = "sessionOther";

export type StorageRetention = "persistent" | "cache" | "sync-state" | "ephemeral";

export interface StorageKeySpec {
    area: "local" | "session";
    match: "exact" | "prefix";
    key: string;
    bucket: LocalUsageBucket | SessionUsageBucket;
    retention: StorageRetention;
    owner: string;
}

export const STORAGE_REGISTRY: readonly StorageKeySpec[] = [
    // Local: user scripts & assets
    { area: "local", match: "exact", key: STORAGE_KEYS.SCRIPTS, bucket: "scripts", retention: "persistent", owner: "engine/scriptStore" },
    { area: "local", match: "exact", key: STORAGE_KEYS.SCRIPT_ENABLED, bucket: "scripts", retention: "persistent", owner: "engine/scriptStore" },
    { area: "local", match: "exact", key: STORAGE_KEYS.DATA_FILES, bucket: "dataFiles", retention: "persistent", owner: "engine/dataFiles" },
    // Local: per-script stores, params, layers
    { area: "local", match: "prefix", key: STORAGE_KEYS.SCRIPT_STORE_PREFIX, bucket: "tweakStores", retention: "persistent", owner: "engine/scriptStore" },
    { area: "local", match: "exact", key: STORAGE_KEYS.STORES_IN_IDB, bucket: "tweakStores", retention: "persistent", owner: "engine/storeDb" },
    { area: "local", match: "exact", key: STORAGE_KEYS.STORES_COPIED, bucket: "tweakStores", retention: "persistent", owner: "engine/scriptStore" },
    { area: "local", match: "exact", key: STORAGE_KEYS.PARAMS, bucket: "tweakStores", retention: "persistent", owner: "engine/scriptStore" },
    { area: "local", match: "exact", key: STORAGE_KEYS.SCRIPT_LAYERS, bucket: "tweakStores", retention: "persistent", owner: "engine/scriptStore" },
    // Local: caches (safe to prune/clear)
    { area: "local", match: "exact", key: STORAGE_KEYS.PACKAGE_MODULES, bucket: "packageModules", retention: "cache", owner: "engine/packageImports" },
    { area: "local", match: "exact", key: STORAGE_KEYS.PACKAGE_TYPINGS, bucket: "packageTypings", retention: "cache", owner: "engine/packageImports" },
    { area: "local", match: "exact", key: STORAGE_KEYS.ANALYZE_CACHE, bucket: "analyzeCache", retention: "cache", owner: "compileHost" },
    // Local: folder sync metadata & ordering
    { area: "local", match: "exact", key: STORAGE_KEYS.FOLDER_SYNC_KNOWN, bucket: "folderSync", retention: "sync-state", owner: "folderSync" },
    { area: "local", match: "exact", key: STORAGE_KEYS.FOLDER_SYNC_DATA_SIGS, bucket: "folderSync", retention: "sync-state", owner: "folderSync" },
    { area: "local", match: "exact", key: STORAGE_KEYS.FOLDERS, bucket: "folderSync", retention: "sync-state", owner: "engine/dataFiles" },
    { area: "local", match: "exact", key: STORAGE_KEYS.SCRIPT_ORDER, bucket: "folderSync", retention: "sync-state", owner: "engine/scriptStore" },
    { area: "local", match: "exact", key: STORAGE_KEYS.META_VERSION, bucket: "folderSync", retention: "sync-state", owner: "engine/scriptStore" },
    // Local: settings, schedules & preferences
    { area: "local", match: "exact", key: STORAGE_KEYS.PACKAGES, bucket: "settings", retention: "persistent", owner: "engine/packages" },
    { area: "local", match: "exact", key: STORAGE_KEYS.DATA_FOLDER, bucket: "settings", retention: "persistent", owner: "tweakDataFiles" },
    { area: "local", match: "exact", key: STORAGE_KEYS.SCHEDULES, bucket: "settings", retention: "persistent", owner: "engine/schedules" },
    { area: "local", match: "exact", key: STORAGE_KEYS.TOAST_PREFS, bucket: "settings", retention: "persistent", owner: "engine/toastCenter" },
    { area: "local", match: "exact", key: STORAGE_KEYS.USER_PROXY, bucket: "settings", retention: "persistent", owner: "helperRouting" },
    { area: "local", match: "exact", key: STORAGE_KEYS.BUNDLE_MODE, bucket: "settings", retention: "persistent", owner: "engine/bundleMode" },
    { area: "local", match: "exact", key: STORAGE_KEYS.BUNDLE_STABLE, bucket: "settings", retention: "cache", owner: "engine/bundleMode" },
    { area: "local", match: "exact", key: STORAGE_KEYS.MANAGER_OPEN, bucket: "settings", retention: "ephemeral", owner: "background" },

    // Session: runtime state
    { area: "session", match: "exact", key: STORAGE_KEYS.SESSION_SNAPSHOTS_MARK, bucket: "sessionOther", retention: "ephemeral", owner: "engine/snapshots" },
    { area: "session", match: "exact", key: STORAGE_KEYS.SESSION_PAGES, bucket: "sessionOther", retention: "ephemeral", owner: "engine/pages" },
    { area: "session", match: "exact", key: STORAGE_KEYS.SESSION_PAGES_GIVEN, bucket: "sessionOther", retention: "ephemeral", owner: "engine/pipeline" },
    { area: "session", match: "exact", key: STORAGE_KEYS.SESSION_STALE_TABS, bucket: "sessionOther", retention: "ephemeral", owner: "engine/pipeline" },
    { area: "session", match: "exact", key: STORAGE_KEYS.SESSION_RULES_STATE, bucket: "sessionOther", retention: "ephemeral", owner: "engine/strategies/rulesStrategy" },
    { area: "session", match: "exact", key: STORAGE_KEYS.SESSION_TOAST_QUEUE, bucket: "sessionOther", retention: "ephemeral", owner: "engine/toastCenter" },
    { area: "session", match: "exact", key: STORAGE_KEYS.SESSION_TOAST_SHOWN, bucket: "sessionOther", retention: "ephemeral", owner: "engine/toastCenter" },
    { area: "session", match: "exact", key: STORAGE_KEYS.SESSION_SITE_CSP_NONCE, bucket: "sessionOther", retention: "ephemeral", owner: "engine/siteRules" },
    { area: "session", match: "exact", key: STORAGE_KEYS.SESSION_SITE_TAB_OVERRIDES, bucket: "sessionOther", retention: "ephemeral", owner: "engine/siteRules" },
    { area: "session", match: "exact", key: STORAGE_KEYS.SESSION_SCRIPT_ERRORS, bucket: "sessionOther", retention: "ephemeral", owner: "engine/logs" },
    { area: "session", match: "exact", key: STORAGE_KEYS.SESSION_SCRIPT_TYPE_ERRORS, bucket: "sessionOther", retention: "ephemeral", owner: "engine/logs" },
    { area: "session", match: "exact", key: STORAGE_KEYS.SESSION_SCRIPT_RULE_ERRORS, bucket: "sessionOther", retention: "ephemeral", owner: "engine/logs" },
    { area: "session", match: "exact", key: STORAGE_KEYS.SESSION_SCRIPT_ROUTE_WARNINGS, bucket: "sessionOther", retention: "ephemeral", owner: "engine/logs" },
    { area: "session", match: "exact", key: STORAGE_KEYS.SESSION_BADGE_TABS, bucket: "sessionOther", retention: "ephemeral", owner: "background" },
];

const LOCAL_EXACT = new Map<string, LocalUsageBucket>(
    STORAGE_REGISTRY.filter((s) => s.area === "local" && s.match === "exact").map((s) => [s.key, s.bucket as LocalUsageBucket])
);

const LOCAL_PREFIXES = STORAGE_REGISTRY.filter((s) => s.area === "local" && s.match === "prefix") as readonly (StorageKeySpec & {
    bucket: LocalUsageBucket;
})[];

export function classifyLocalKey(key: string): LocalUsageBucket {
    const exact = LOCAL_EXACT.get(key);
    if (exact) return exact;
    for (const spec of LOCAL_PREFIXES) {
        if (key.startsWith(spec.key)) return spec.bucket;
    }
    return "settings";
}

export function scriptIdFromLocalStoreKey(key: string): string | null {
    return key.startsWith(STORAGE_KEYS.SCRIPT_STORE_PREFIX) ? key.slice(STORAGE_KEYS.SCRIPT_STORE_PREFIX.length) : null;
}

export function matchesSessionStoreKey(key: string, scriptId: string): boolean {
    const base = STORAGE_KEYS.SESSION_STORES_PREFIX + scriptId;
    return key === base || key.startsWith(base + ".");
}

export function findOrphanScriptStoreKeys(localAll: Record<string, unknown>, liveScriptIds: ReadonlySet<string>): string[] {
    const out: string[] = [];
    for (const key of Object.keys(localAll)) {
        const sid = scriptIdFromLocalStoreKey(key);
        if (sid !== null && !liveScriptIds.has(sid)) out.push(key);
    }
    return out;
}

export function registeredKeysForArea(area: "local" | "session"): readonly StorageKeySpec[] {
    return STORAGE_REGISTRY.filter((s) => s.area === area);
}

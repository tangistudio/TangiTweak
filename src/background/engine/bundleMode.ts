/**
 * Development and optimized onSite code.
 *
 * A tweak's onSite code is its own code, its library scripts and the package
 * modules it imports (engine/bundleSnapshot.ts `siteScripts`). Packages are
 * most of it (91% measured) and nobody edits them, so optimized code is the
 * same tweak with each package module minified (shared/minifyModule.ts):
 * the measured tangiray's packages went from 2.6 MB to 1.1 MB. The tweak's
 * own code and library scripts stay as written, so error lines, stack traces
 * and the debugger still point at what the user wrote.
 *
 * Modes: Auto (the default) optimizes a tweak once its code has not changed
 * for {@link AUTO_OPTIMIZE_MS}, and any edit takes it back to development at
 * once; Development and Optimized are always that. The setting is global,
 * with an override per tweak.
 *
 * Minifying runs in a worker (background/minifierWorker.ts), one module at a
 * time with a pause as long as the module took, and each result is kept in
 * IndexedDB by the module's key, so a module is minified once per version.
 */
import { STORAGE_KEYS } from "../storageRegistry";
import { minifyInWorker, type MinifyResult } from "../minifierWorker";
import { sandboxLink } from "../sandboxLink";
import type { SiteScript } from "../userScripts";
import { logger } from "../../shared/debugLog";

export type BundleMode = "auto" | "dev" | "optimized";

/** the bundle-mode setting: global, with per-tweak overrides */
export interface BundleModeSettings {
    mode: BundleMode;
    /** Tweaks that don't follow `mode`, by tweak id. */
    tweaks?: Record<string, Exclude<BundleMode, "auto">>;
}

/** what engine/bundleSnapshot.ts `siteScripts` asks while building */
export interface BundleModes {
    /** Whether tweak `id`, whose development code is `devSig`, gets optimized code. */
    optimize(id: string, devSig: string): boolean;
    /** A package module's minified body, by its key, once it has one. */
    minified(key: string): string | undefined;
}

/** a tweak's onSite code as built: what {@link observeSite} reads ({@link SiteScript}`.bundle`) */
export interface SiteBundle {
    /** The identity of its development code: changes on any edit of it, its libraries or its packages. */
    devSig: string;
    /** Its package modules, by key. */
    mods: { key: string; js: string }[];
    /** Whether this build gave it optimized code. */
    optimize: boolean;
    /** Its package modules kept as written although it's optimized: a tweak in development imports them too (a page has one copy of each). */
    shared?: string[];
}

/** how long a tweak's code goes unchanged before Auto optimizes it */
export const AUTO_OPTIMIZE_MS = 30 * 60_000;
const ALARM = "ttBundleOptimize";
const DB = "tangitweak-minified";
const STORE = "modules";
const SETTINGS_KEY = STORAGE_KEYS.BUNDLE_MODE;
const STABLE_KEY = STORAGE_KEYS.BUNDLE_STABLE;

let settings: BundleModeSettings = { mode: "auto" };
/**
 * since when each tweak's development code has been what it is, and its
 * package modules' keys as last built: a tweak turned off keeps its minified
 * modules for when it's turned on again
 */
let stable: Record<string, { sig: string; since: number; mods?: string[] }> = {};
/** package module key → its minified body */
const minifiedBodies = new Map<string, string>();
/** package module key → why it isn't minified (it runs as written) */
const unminifiable = new Map<string, string>();
/** the minifier wasn't reached for these: tried again on the next build */
const retry = new Set<string>();
let loading: Promise<void> | null = null;
let listeners: (() => void)[] = [];
let last: { id: string; bundle: SiteBundle }[] = [];
let queue: { key: string; js: string }[] = [];
let running: Promise<void> | null = null;

// ---- IndexedDB: minified bodies, or why a module wasn't ----
let db: Promise<IDBDatabase> | null = null;
function openDb(): Promise<IDBDatabase> {
    db ??= new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(DB, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE);
        req.onsuccess = () => {
            req.result.onclose = () => (db = null);
            resolve(req.result);
        };
        req.onerror = () => reject(req.error);
    }).catch((e) => {
        db = null;
        throw e;
    });
    return db;
}
async function withStore(mode: IDBTransactionMode, f: (s: IDBObjectStore) => void): Promise<void> {
    const tx = (await openDb()).transaction(STORE, mode);
    f(tx.objectStore(STORE));
    await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
}

type Saved = { min: string } | { error: string };

/** loads the setting, the stability records and the minified bodies (once): before the first build, or it registers development code and then optimized code again */
export function loadBundleModes(): Promise<void> {
    loading ??= (async () => {
        const got: Record<string, any> =
            (await Promise.resolve()
                .then(() => chrome.storage.local.get([SETTINGS_KEY, STABLE_KEY]))
                .catch(() => undefined)) ?? {};
        settings = normalizeSettings(got[SETTINGS_KEY]);
        stable = got[STABLE_KEY] && typeof got[STABLE_KEY] === "object" ? got[STABLE_KEY] : {};
        try {
            await withStore("readonly", (s) => {
                const req = s.openCursor();
                req.onsuccess = () => {
                    const c = req.result;
                    if (!c) return;
                    const v = c.value as Saved;
                    if ("min" in v) minifiedBodies.set(String(c.key), v.min);
                    else unminifiable.set(String(c.key), v.error);
                    c.continue();
                };
            });
        } catch (e) {
            logger("pipeline").warn("optimized code: can't read saved modules", { error: e });
        }
    })();
    return loading;
}

function normalizeSettings(v: any): BundleModeSettings {
    const ok = (m: any): m is BundleMode => m === "auto" || m === "dev" || m === "optimized";
    const tweaks: Record<string, "dev" | "optimized"> = {};
    for (const [id, m] of Object.entries(v?.tweaks ?? {})) if (m === "dev" || m === "optimized") tweaks[id] = m;
    return {
        mode: ok(v?.mode) ? v.mode : "auto",
        ...(Object.keys(tweaks).length ? { tweaks } : {}),
    };
}

/** the mode tweak `id` follows: its override, else the global one */
export const modeOf = (id: string): BundleMode => settings.tweaks?.[id] ?? settings.mode;

/** the {@link BundleModes} of the loaded state */
export const bundleModes: BundleModes = {
    optimize(id, devSig) {
        const m = modeOf(id);
        if (m !== "auto") return m === "optimized";
        const s = stable[id];
        return !!s && s.sig === devSig && Date.now() - s.since >= AUTO_OPTIMIZE_MS;
    },
    minified: (key) => minifiedBodies.get(key),
};

/** `cb` runs when a build would come out differently: a module got minified, a tweak turned stable, the setting changed */
export function onBundleModesChanged(cb: () => void): () => void {
    listeners.push(cb);
    return () => (listeners = listeners.filter((l) => l !== cb));
}
const changed = () => {
    for (const l of listeners) l();
};

/**
 * After a build: notes which tweaks' code changed (restarting their wait),
 * wakes the background when the next one turns stable, minifies the modules
 * of tweaks that get optimized code, and forgets modules no tweak uses
 * (a tweak turned off still does: its modules wait for it).
 *
 * @param site - The build's onSite scripts.
 * @param ids - Every tweak's id: the records of tweaks that are gone are dropped.
 */
export function observeSite(site: readonly SiteScript[], ids: readonly string[]): void {
    const now = Date.now();
    last = site.flatMap((s) => (s.bundle ? [{ id: s.id, bundle: s.bundle }] : []));
    const known = new Set(ids);
    let dirty = false;
    for (const id of Object.keys(stable))
        if (!known.has(id)) {
            delete stable[id];
            dirty = true;
        }
    let next = Infinity;
    for (const { id, bundle } of last) {
        const s = stable[id];
        if (!s || s.sig !== bundle.devSig) {
            stable[id] = { sig: bundle.devSig, since: now };
            dirty = true;
        }
        const mods = bundle.mods.map((m) => m.key);
        const had = stable[id].mods;
        if (!had || had.length !== mods.length || had.some((k, i) => k !== mods[i])) {
            stable[id].mods = mods;
            dirty = true;
        }
        if (bundle.optimize) for (const m of bundle.mods) want(m);
        else if (modeOf(id) === "auto") next = Math.min(next, stable[id].since + AUTO_OPTIMIZE_MS);
    }
    if (dirty)
        void Promise.resolve()
            .then(() => chrome.storage.local.set({ [STABLE_KEY]: stable }))
            .catch(() => {});
    if (next < Infinity)
        (chrome as any).alarms?.create(ALARM, {
            when: Math.max(next, now + 1000),
        });
    retry.clear();
    pruneUnused();
    if (queue.length) running ??= drain().finally(() => (running = null));
}

function want(m: { key: string; js: string }): void {
    if (!minifiedBodies.has(m.key) && !unminifiable.has(m.key) && !retry.has(m.key) && !queue.some((q) => q.key === m.key)) queue.push(m);
}

/** drops the modules no tweak imports, built this time or (turned off) before */
function pruneUnused(): void {
    const used = new Set([...last.flatMap((s) => s.bundle.mods.map((m) => m.key)), ...Object.values(stable).flatMap((s) => s.mods ?? [])]);
    const gone = [...minifiedBodies.keys(), ...unminifiable.keys()].filter((k) => !used.has(k));
    if (!gone.length) return;
    for (const k of gone) (minifiedBodies.delete(k), unminifiable.delete(k));
    void withStore("readwrite", (s) => gone.forEach((k) => s.delete(k))).catch(() => {});
}

/** `js` minified: in a worker, the test's `__ttMinify`, or the offscreen document's worker */
async function minify(js: string): Promise<MinifyResult> {
    const hook = (globalThis as any).__ttMinify as ((js: string) => Promise<MinifyResult>) | undefined;
    if (hook) return hook(js);
    if (typeof Worker === "function") return minifyInWorker(js);
    try {
        await sandboxLink().ensure();
    } catch (e: any) {
        return { error: String(e?.message || e), transient: true };
    }
    return new Promise((resolve) =>
        chrome.runtime.sendMessage({ type: "__resMinify", js }, (r: MinifyResult | undefined) => {
            const err = chrome.runtime.lastError;
            resolve(
                err || !r
                    ? {
                          error: err?.message || "no answer from the minifier",
                          transient: true,
                      }
                    : r
            );
        })
    );
}

/** minifies the queue one module at a time, resting as long as each took (half a core at most), then asks for a build */
async function drain(): Promise<void> {
    let done = 0;
    while (queue.length) {
        const m = queue.shift()!;
        if (minifiedBodies.has(m.key) || unminifiable.has(m.key)) continue;
        const t = performance.now();
        const r = await minify(m.js);
        const took = performance.now() - t;
        if (r.transient) retry.add(m.key);
        else {
            // a body that didn't get smaller isn't worth the unreadable code
            const saved: Saved = r.min !== undefined && r.min.length < m.js.length ? { min: r.min } : { error: r.error ?? "not smaller" };
            if ("min" in saved) minifiedBodies.set(m.key, saved.min);
            else unminifiable.set(m.key, saved.error);
            done++;
            void withStore("readwrite", (s) => s.put(saved, m.key)).catch(() => {});
        }
        await new Promise((res) => setTimeout(res, Math.max(10, took)));
    }
    if (done) changed();
}

/** resolves when the minifying started so far is done (tests) */
export const bundleModesIdle = async (): Promise<void> => {
    while (running) await running;
};

let installed: object | null = null;
/** listens for the alarm and the setting (once per `chrome`) */
export function installBundleModes(): void {
    if (installed === chrome) return;
    installed = chrome;
    (chrome as any).alarms?.onAlarm?.addListener((a: { name: string }) => {
        if (a.name === ALARM) changed();
    });
    chrome.storage?.local?.onChanged?.addListener((ch) => {
        if (!(SETTINGS_KEY in ch)) return;
        settings = normalizeSettings(ch[SETTINGS_KEY].newValue);
        changed();
    });
}

// ---- the setting and each tweak's state (Settings, the Editor) ----

export async function getBundleModeSettings(): Promise<BundleModeSettings> {
    await loadBundleModes();
    return settings;
}

/** saves the setting; the next build follows it */
export async function setBundleModeSettings(next: BundleModeSettings): Promise<void> {
    settings = normalizeSettings(next);
    await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
}

/** a tweak's onSite code: which kind it runs and how big each kind is */
export interface BundleStatus {
    /** The mode it follows. */
    mode: BundleMode;
    /** What it runs: "optimizing" while it should be optimized but some modules aren't yet. */
    state: "dev" | "optimizing" | "optimized";
    /** When Auto optimizes it (epoch ms), while it waits. */
    optimizesAt?: number;
    /** Its package modules' size as written, and once optimized. */
    devBytes: number;
    optimizedBytes: number;
    /** Its package modules, and how many are done: minified, or found not worth it (they run as written). */
    modules: number;
    done: number;
}

/** each onSite tweak's {@link BundleStatus}, as of the last build */
export function bundleStatuses(): Record<string, BundleStatus> {
    const out: Record<string, BundleStatus> = {};
    for (const { id, bundle } of last) {
        let devBytes = 0;
        let optimizedBytes = 0;
        let done = 0;
        const shared = new Set(bundle.shared);
        for (const m of bundle.mods) {
            const min = shared.has(m.key) ? undefined : minifiedBodies.get(m.key);
            devBytes += m.js.length;
            optimizedBytes += (min ?? m.js).length;
            if (min !== undefined || unminifiable.has(m.key) || shared.has(m.key)) done++;
        }
        const mode = modeOf(id);
        const wants = bundle.optimize || mode === "optimized";
        const state = !wants ? "dev" : done < bundle.mods.length || !bundle.optimize ? "optimizing" : "optimized";
        const s = stable[id];
        out[id] = {
            mode,
            state,
            ...(mode === "auto" && !wants && s ? { optimizesAt: s.since + AUTO_OPTIMIZE_MS } : {}),
            devBytes,
            optimizedBytes,
            modules: bundle.mods.length,
            done,
        };
    }
    return out;
}

/** the minified bodies held in memory (Settings → Storage & memory) */
export const minifiedHeld = (): string[] => [...minifiedBodies.values()];

/** test reset */
export function resetBundleModes(): void {
    settings = { mode: "auto" };
    stable = {};
    minifiedBodies.clear();
    unminifiable.clear();
    retry.clear();
    loading = null;
    listeners = [];
    last = [];
    queue = [];
    running = null;
    void db?.then((d) => d.close()).catch(() => {});
    db = null;
}

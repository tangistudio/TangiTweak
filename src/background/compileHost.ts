/**
 * SW-side access to script compilation/execution.
 *
 * The background's CSP forbids eval, so compilation and handler execution
 * are RPCs into the sandbox (src/background/sandboxLink.ts), the only
 * eval-permitted context:
 *
 *   compileForStorage                  → sandbox 'compileOne'
 *   compileManyForStorage              → sandbox 'compileMany'
 *   analyzeScripts                     → sandbox 'analyze'
 *   runBodyOp                          → sandbox 'run'
 *   probeRules                         → sandbox 'rules'
 *
 * scriptStore and the pipeline never call compileScript directly; they go
 * through this module.
 */
import { withData, type DataFileSource } from "../shared/compile";
import { defaultMeta, type ResMeta } from "../shared/metaParser";
import type { ParamTree } from "../shared/scriptDef";
import { dlogLevel, logger } from "../shared/debugLog";
import { SW_EPOCH, sandboxLink, serveSandbox } from "./sandboxLink";
// the background's end of the sandbox's store link: the scripts the sandbox runs use their stores
import "./engine/stores";
import type { ScriptRules } from "../shared/rulesProbe";
import { dataFilesSig, ensureDataFiles, localGet } from "./engine/dataFiles";
import { createBundleIndex, dataReader, gateCompiled } from "../shared/tweakBundle";
import { ensurePackages, loadPackages, packagesSig, packagesSnapshot } from "./engine/packageImports";
import { log } from "./engine/logs";
import { scriptGraph } from "../shared/moduleGraph";
import { STORAGE_KEYS } from "./storageRegistry";

interface PlainScript {
    id: string;
    name: string;
    code: string;
    updatedAt: number;
    enabled: boolean;
    /** the user's and package.json layer (handler order) */
    layers?: { user?: "base" | "site" | "override"; pkg?: "base" | "site" | "override" };
}

export interface Analyzed {
    meta: ResMeta;
    paramDefs: ParamTree;
    error: string | null;
    syntaxError?: string;
    deps: string[];
}

type ParamValues = { [scriptId: string]: Record<string, any> };

// ---- RPC ----

/** one call; rejects when the sandbox reports an error or the call is lost */
async function sandboxCall(payload: any): Promise<any> {
    // the epoch tells the sandbox when the background (the store owner) restarted
    const resp = await sandboxLink().call({ ...payload, epoch: SW_EPOCH });
    if (resp?.error) throw new Error(resp.error);
    return resp;
}

/**
 * RPC that compiles against the data files and package modules: the
 * sandbox keeps the last set it got and answers `needDataFiles` when its
 * signature differs; then (only) the files ride along.
 */
async function sandboxCallWithData(payload: any): Promise<any | null> {
    const dataFiles = await ensureDataFiles();
    await loadPackages();
    const dataSig = dataFilesSig() + "." + packagesSig();
    const out = await sandboxCallSafe({ ...payload, dataSig });
    return out?.needDataFiles ? sandboxCallSafe({ ...payload, dataSig, dataFiles, packages: packagesSnapshot() }) : out;
}

/**
 * RPC with a null fallback: callers treat null as graceful passthrough.
 * On failure the host is torn down and the call retried once with a fresh
 * one (heals a dead/zombie document, e.g. after an extension reload or a
 * Chrome shutdown race).
 */
async function sandboxCallSafe(payload: any): Promise<any | null> {
    const link = sandboxLink();
    try {
        await link.ensure();
        return await sandboxCall(payload);
    } catch (e: any) {
        dlogLevel("compile", "warn", `sandbox RPC failed (${payload?.op}) — recreating the sandbox host: ${e?.message || e}`);
        await link.close();
        try {
            await link.ensure(true);
            const out = await sandboxCall(payload);
            dlogLevel("compile", "info", `sandbox RPC recovered after host recreation (${payload?.op})`);
            return out;
        } catch (e2: any) {
            dlogLevel("compile", "warn", `sandbox RPC retry failed (${payload?.op}): ${e2?.message || e2}`);
            return null;
        }
    }
}

// reverse calls from the sandbox: storage + logging
serveSandbox({
    reverse: async (payload: any) => {
        if (payload.op === "log") {
            log(payload.msg, { tabId: typeof payload.tabId === "number" ? payload.tabId : -1, level: payload.level || "info", scriptId: payload.scriptId, kind: payload.netKind === "observed" || payload.netKind === "modified" || payload.netKind === "missed" ? payload.netKind : undefined, requestId: typeof payload.requestId === "string" ? payload.requestId : undefined });
            return {};
        }
        if (payload.op === "paramSet") {
            const { setParamFromCode } = await import("./engine/scriptStore");
            await setParamFromCode(payload.scriptId, payload.key, payload.value).catch(() => {});
            return {};
        }
        const { scriptStorageGet, scriptStorageSet } = await import("./engine/scriptStore");
        if (payload.op === "storageGet") return { value: await scriptStorageGet(payload.scriptId, payload.key) };
        if (payload.op === "storageSet") await scriptStorageSet(payload.scriptId, payload.key, payload.value);
        return {};
    },
});

// ---- public API ----

/** compileForStorage error when the sandbox host itself failed (not user code). */
export const SANDBOX_COMPILE_FAILED = "sandbox compile failed";

/** the stored scripts a save-time compile resolves imports against */
export interface StorageCompileContext {
    /** the saved script's id (it replaces its stored copy in `scripts`) */
    id: string;
    scripts: { id: string; name: string; code: string }[];
    /** every script's stored param values (libraries compile with theirs) */
    paramValues?: ParamValues;
    /** data files that aren't stored (yet) — a package being installed; they shadow stored ones at the same path */
    data?: DataFileSource[];
    /** compile it even if its package.json asks for a newer TangiTweak (installing shows that apart) */
    anyVersion?: boolean;
}

/**
 * Compile a saved script for storage: meta + paramDefs (saveScript path).
 * Imports resolve against the stored scripts in `ctx` (so e.g. a param
 * definition imported from a module is captured with its real type);
 * imports with no matching (or a broken) module resolve to inert stubs —
 * routes built from those come out empty until the reload-time analyze.
 * Package URLs it imports are downloaded first.
 */
export async function compileForStorage(
    code: string,
    name?: string,
    paramValues?: Record<string, any>,
    ctx?: StorageCompileContext
): Promise<{ meta: ResMeta; paramDefs: ParamTree; error: string | null }> {
    const label = name || "x";
    const id = ctx?.id ?? "x";
    const target = { id, name: label, code };
    const scripts = (ctx?.scripts ?? []).filter((s) => s.id !== id);
    const values: ParamValues = { ...(ctx?.paramValues ?? {}), [id]: paramValues ?? {} };
    const data = withData(await ensureDataFiles(), ctx?.data);
    const gate = (c: StorageCompiled): StorageCompiled => gateCompiled(label, c, [label, ...scripts.map((s) => s.name)], dataReader(data), ctx?.anyVersion ? null : undefined);
    // a save retries the script's own failed package downloads
    await ensurePackages([target], { retry: true, data: ctx?.data });
    await ensurePackages(scripts, { data: ctx?.data });
    const resp = await sandboxCallWithData({ op: "compileOne", target, scripts, paramValues: values, extraData: ctx?.data });
    const r = resp?.result;
    if (!r) {
        logger("compile", { tweak: label, tweakId: ctx?.id }).warn(`compileForStorage "${label}": sandbox compile returned nothing — script meta NOT updated`);
        return { meta: defaultMeta(), paramDefs: {}, error: SANDBOX_COMPILE_FAILED };
    }
    logger("compile", { tweak: label, tweakId: ctx?.id }).debug(
        `compiled "${label}" → active=${r.meta.active} match=${JSON.stringify(r.meta.match)} params=[${Object.keys(r.paramDefs || {}).join(", ")}] deps=[${(r.deps || []).join(", ")}]${r.error ? " — compile error (in the Problems view)" : ""}`
    );
    return gate({ meta: r.meta, paramDefs: r.paramDefs, error: r.error });
}

type StorageCompiled = { meta: ResMeta; paramDefs: ParamTree; error: string | null };

/**
 * `compileForStorage` for several stored scripts at once (the importers of
 * a changed library): one compile pass and, in MV3, one sandbox call, so
 * the shared libraries are transpiled and run once. A script missing from
 * the result failed in the sandbox host (keep what's stored).
 */
export async function compileManyForStorage(
    scripts: { id: string; name: string; code: string }[],
    ids: string[],
    paramValues: ParamValues,
    opts: { download?: boolean } = {}
): Promise<Map<string, StorageCompiled>> {
    const out = new Map<string, StorageCompiled>();
    if (!ids.length) return out;
    const t0 = performance.now();
    // false: the caller downloaded what's new before (a compile in the script store's write queue mustn't wait on the network)
    if (opts.download !== false) await ensurePackages(scripts);
    else await loadPackages();
    const dataFiles = await ensureDataFiles();
    const bundles = createBundleIndex(
        scripts.map((s) => s.name),
        dataFiles
    );
    const byId = new Map(scripts.map((s) => [s.id, s]));
    const ungated = new Map<string, Analyzed>();
    const note = (id: string, r: Analyzed) => {
        const name = byId.get(id)?.name;
        logger("compile", { tweak: name, tweakId: id }).debug(`compiled "${name}" → active=${r.meta.active} match=${JSON.stringify(r.meta.match)} params=[${Object.keys(r.paramDefs || {}).join(", ")}] deps=[${(r.deps || []).join(", ")}]${r.error ? " — compile error (in the Problems view)" : ""}`);
        ungated.set(id, { meta: r.meta, paramDefs: r.paramDefs || {}, error: r.error, ...(r.syntaxError ? { syntaxError: r.syntaxError } : {}), deps: r.deps || [] });
        out.set(id, bundles.gateCompiled(name ?? "", { meta: r.meta, paramDefs: r.paramDefs || {}, error: r.error }));
    };
    // Use sandbox "analyze" so stores are primed and the sandbox's compile cache
    // is warmed alongside resAnalyzeCache: the immediate pipeline.reload() after
    // save hits 100% cache even for scripts that use globalStore/tabStore/pageStore.
    const resp = await sandboxCallWithData({
        op: "analyze",
        ids,
        scripts: scripts.map((s) => ({ ...s, updatedAt: 0, enabled: true })),
        paramValues,
    });
    for (const id of ids) {
        const r = resp?.results?.[id];
        if (r) note(id, r);
        else logger("compile", { tweak: byId.get(id)?.name, tweakId: id }).warn(`compileManyForStorage: sandbox returned nothing for "${byId.get(id)?.name}" — its meta is NOT updated`);
    }
    if (ungated.size) {
        const cached = await readAnalyzeCache();
        const depsMap = new Map<string, string[]>();
        if (cached) {
            for (const s of scripts) {
                const deps = cached[s.id]?.analyzed?.deps;
                if (deps) depsMap.set(s.id, deps);
            }
        }
        for (const [id, a] of ungated) depsMap.set(id, a.deps);
        const graph = scriptGraph(scripts, paramValues, dataFiles, packagesSnapshot(), depsMap);
        const toCache: { id: string; closureSig: string; analyzed: Analyzed }[] = [];
        for (const [id, a] of ungated) {
            const s = byId.get(id);
            if (!s?.name) continue;
            toCache.push({ id, closureSig: graph.sigs.get(id)!, analyzed: a });
        }
        if (toCache.length) await persistAnalyzeCache(toCache);
    }
    dlogLevel("compile", "debug", `timing: compiled ${ids.length} importer(s) in one pass — ${Math.round(performance.now() - t0)} ms`);
    return out;
}

// Same scripts, same params: callers share one sandbox pass and reuse the
// last complete result in memory until any script, param, data file or
// package changes. After an extension reload every open frame asks for its
// bundle at once (100+ in a busy profile), and subsequent navigations would
// otherwise re-read chrome.storage.session and recompute scriptGraph every time.
const analyzing = new Map<string, Promise<Map<string, Analyzed>>>();
let lastAnalyzed: { key: string; codes: string[]; map: Map<string, Analyzed> } | null = null;

function analyzeKey(
    scripts: { id: string; name: string; code: string; updatedAt: number }[],
    paramValues?: ParamValues
): string {
    return (
        JSON.stringify(paramValues ?? null) +
        "." +
        dataFilesSig() +
        "." +
        packagesSig() +
        "|" +
        scripts.map((s) => `${s.id}:${s.updatedAt}:${s.name}:${s.code.length}`).join(",")
    );
}

/**
 * Analyze ALL scripts (meta.routes/paramDefs/deps) with the stored param
 * values — routes may be built from params. Reload + getHookBundle path.
 */
export async function analyzeScripts(scripts: { id: string; name: string; code: string; updatedAt: number }[], paramValues?: ParamValues): Promise<Map<string, Analyzed>> {
    if (!scripts.length) return new Map();
    const dataFiles = await ensureDataFiles();
    const hitKey = analyzeKey(scripts, paramValues);
    if (
        lastAnalyzed &&
        lastAnalyzed.key === hitKey &&
        lastAnalyzed.codes.length === scripts.length &&
        lastAnalyzed.codes.every((c, i) => c === scripts[i].code)
    ) {
        return new Map(lastAnalyzed.map);
    }
    const out = await analyzeUngated(scripts, paramValues, dataFiles);
    const bundles = createBundleIndex(
        scripts.map((s) => s.name),
        dataFiles
    );
    for (const s of scripts) {
        const a = out.get(s.id);
        if (a) out.set(s.id, bundles.gateCompiled(s.name, a));
    }
    // only cache complete passes — never pin a partial/failed sandbox response
    if (out.size === scripts.length) {
        lastAnalyzed = {
            key: analyzeKey(scripts, paramValues),
            codes: scripts.map((s) => s.code),
            map: new Map(out),
        };
    }
    return out;
}

/** analyzeScripts, every script as it compiles on its own (before bundle roles) */
async function analyzeUngated(
    scripts: { id: string; name: string; code: string; updatedAt: number }[],
    paramValues: ParamValues | undefined,
    dataFiles: DataFileSource[]
): Promise<Map<string, Analyzed>> {
    if (!scripts.length) return new Map();
    // imports resolve by name (relative paths) and into the data files
    await ensurePackages(scripts);
    const pkgs = packagesSnapshot();
    const key = analyzeKey(scripts, paramValues);
    let run = analyzing.get(key);
    if (!run) {
        run = analyzeNow(scripts, paramValues, dataFiles, pkgs).finally(() => analyzing.delete(key));
        analyzing.set(key, run);
    }
    // each caller gets its own copy: analyzeScripts gates the entries in place
    return new Map(await run);
}

async function analyzeNow(
    scripts: { id: string; name: string; code: string; updatedAt: number }[],
    paramValues: ParamValues | undefined,
    dataFiles: DataFileSource[],
    pkgs: ReturnType<typeof packagesSnapshot>
): Promise<Map<string, Analyzed>> {
    const out = new Map<string, Analyzed>();
    const cached = await readAnalyzeCache();
    const cachedDeps = new Map<string, string[]>();
    if (cached) {
        for (const s of scripts) {
            const deps = cached[s.id]?.analyzed?.deps;
            if (deps) cachedDeps.set(s.id, deps);
        }
    }
    const sigs = scriptGraph(scripts, paramValues || {}, dataFiles, pkgs, cachedDeps).sigs;
    // FAST PATH: per-script chrome.storage.session cache keyed by transitive
    // dependency closure signature. Unchanged scripts hit even when another
    // script is saved; only cache-miss scripts round-trip to the sandbox.
    const missing: typeof scripts = [];
    for (const s of scripts) {
        const hit = cached?.[s.id];
        if (hit && hit.closureSig === sigs.get(s.id)) out.set(s.id, hit.analyzed);
        else missing.push(s);
    }
    if (!missing.length) {
        dlogLevel("compile", "debug", `analyze cache hit — ${scripts.length} script(s) served from session storage (no sandbox round-trip)`);
        return out;
    }
    const t0 = performance.now();
    const missingIds = missing.map((s) => s.id);
    const resp = await sandboxCallWithData({ op: "analyze", ids: missingIds, scripts: scripts.map((s) => ({ ...s, enabled: true })), paramValues: paramValues || {} });
    if (!resp) {
        dlogLevel("compile", "error", `sandbox analyze FAILED for ${missing.length}/${scripts.length} script(s) — the page bundle serves WITHOUT them (no interception/onDocument until the next successful analyze)`);
        return out;
    }
    const nextDeps = new Map(cachedDeps);
    for (const s of missing) {
        const r = resp?.results?.[s.id];
        if (r) {
            out.set(s.id, r);
            nextDeps.set(s.id, r.deps || []);
        } else logger("compile", { tweak: s.name, tweakId: s.id }).warn(`sandbox analyze returned no result for "${s.name}" — it will not intercept in this bundle`);
    }
    dlogLevel("compile", "debug", `timing: sandbox analyzed ${missing.length}/${scripts.length} script(s) (${scripts.length - missing.length} cached) — ${Math.round(performance.now() - t0)} ms`);
    const finalSigs = scriptGraph(scripts, paramValues || {}, dataFiles, pkgs, nextDeps).sigs;
    await persistAnalyzeCache(
        missing.filter((s) => out.has(s.id)).map((s) => ({ id: s.id, closureSig: finalSigs.get(s.id)!, analyzed: out.get(s.id)! }))
    );
    return out;
}

// ---- analyze cache (MV3): local storage so it survives extension reloads ----

const ANALYZE_CACHE_KEY = STORAGE_KEYS.ANALYZE_CACHE;

type AnalyzeCache = Record<string, { closureSig?: string; analyzed: Analyzed }>;

let memAnalyzeCache: AnalyzeCache | null = null;
let memAnalyzeLoaded = false;

async function readAnalyzeCache(): Promise<AnalyzeCache | null> {
    if (memAnalyzeLoaded) return memAnalyzeCache;
    try {
        const got = await localGet(ANALYZE_CACHE_KEY);
        memAnalyzeCache = got?.[ANALYZE_CACHE_KEY] ?? null;
        memAnalyzeLoaded = true;
        return memAnalyzeCache;
    } catch {
        return null;
    }
}

let persistChain: Promise<void> = Promise.resolve();

async function persistAnalyzeCache(entries: { id: string; closureSig: string; analyzed: Analyzed }[]): Promise<void> {
    const next = persistChain.then(async () => {
        try {
            // keyed by script id; each write overwrites that id's older entry
            const cached = { ...((await readAnalyzeCache()) ?? {}) };
            for (const e of entries) cached[e.id] = { closureSig: e.closureSig, analyzed: e.analyzed };
            // bound growth while comfortably fitting large synced folders (250+ scripts)
            const ids = Object.keys(cached);
            if (ids.length > 1000) for (const id of ids.slice(0, ids.length - 1000)) delete cached[id];
            memAnalyzeCache = cached;
            memAnalyzeLoaded = true;
            await chrome.storage.local.set({ [ANALYZE_CACHE_KEY]: cached });
            // drop any legacy copy left in session storage
            void chrome.storage.session?.remove(ANALYZE_CACHE_KEY)?.catch?.(() => {});
        } catch (e: any) {
            dlogLevel("compile", "warn", `analyze cache write failed: ${e?.message || e}`);
        }
    });
    persistChain = next.catch(() => {});
    return next;
}

/** Drop the in-memory and persistent analyze cache (rebuilds lazily on the next compile). */
export async function clearAnalyzeCache(): Promise<void> {
    const next = persistChain.then(async () => {
        memAnalyzeCache = null;
        memAnalyzeLoaded = true;
        try {
            await chrome.storage.local?.remove(ANALYZE_CACHE_KEY);
        } catch {}
        try {
            await chrome.storage.session?.remove(ANALYZE_CACHE_KEY);
        } catch {}
    });
    persistChain = next.catch(() => {});
    return next;
}

/**
 * Run a body op (requestDecision / transform / responseHeaders)
 * in the sandbox. Returns null
 * on any failure (callers treat it as passthrough).
 */
export async function runBodyOp(
    scripts: PlainScript[],
    paramValues: Record<string, any>,
    op: "requestDecision" | "transform" | "responseHeaders",
    args: Record<string, any>
): Promise<any | null> {
    const out = await sandboxCallWithData({ op: "run", runOp: op, scripts, paramValues, args });
    dlogLevel("compile", "debug", `runBodyOp ${op} → ${JSON.stringify(out)?.slice(0, 120)}`);
    return out;
}

/**
 * One background hook of one script in the sandbox: a `tweak.every`
 * run, an interval read or the `tweak.onToastAction` handlers
 * (src/shared/everyRun.ts). Throws when the sandbox can't run it.
 */
export async function runHookOp(scripts: PlainScript[], paramValues: Record<string, any>, args: Record<string, any>): Promise<any> {
    const out = await sandboxCallWithData({ op: "hook", scripts, paramValues, args });
    if (!out) throw new Error("the sandbox didn't answer");
    if (out.error) throw new Error(out.error);
    return out;
}

/**
 * Run every enabled script's `rules` handlers once in the sandbox and
 * translate them (src/shared/rulesProbe.ts). null on failure.
 */
export async function probeRules(scripts: PlainScript[], paramValues: Record<string, any>, tabIds?: number[], storeSnaps?: Record<string, any>): Promise<Record<string, ScriptRules> | null> {
    const out = await sandboxCallWithData({ op: "rules", scripts, paramValues, tabIds, storeSnaps });
    return out?.results ?? null;
}

/**
 * Evaluate the user's proxy decision (`__resUser` source from shared/pac)
 * for one URL in the sandbox (needs eval). "DIRECT" on
 * failure.
 */
export async function evalProxyDecision(source: string, url: string, host: string): Promise<string> {
    const out = await sandboxCallSafe({ op: "pac", source, args: { url, host } });
    return typeof out?.result === "string" ? out.result : "DIRECT";
}

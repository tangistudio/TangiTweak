/**
 * Immutable per-generation compiled bundle snapshot and frame-bundle builder.
 *
 * Extracted from `pipeline.ts` so snapshot compilation, library shipping,
 * `isoRunsFor`, and `hookBundle` assembly are decoupled from Chrome event
 * listeners and reload orchestration.
 */
import type { Script } from "./scriptStore";
import { loadScriptLayers } from "./scriptStore";
import { dataFilesSnapshot } from "./dataFiles";
import { createBundleIndex } from "../../shared/tweakBundle";
import { layerOf } from "../../shared/packageMetadata";
import { packagesSig } from "./packageImports";
import { isUrlSpec, packageClosure, type PackageModules } from "../../shared/packageImports";
import { packageKey, packageUnits, scriptUnit, siteKey, siteScriptSig } from "../../shared/siteCode";
import type { BundleModes } from "./bundleMode";
import { logger } from "../../shared/debugLog";
import { syntaxErrorOf, toRunnableJs } from "../../shared/compile";
import { needsReact } from "../../shared/builtins";
import { resolveParamValues } from "../../shared/scriptDef";
import type { ShippedLib } from "../../shared/scriptImports";
import { effectiveStrategy, hookCanSee, isShadowOverlay, isSiteRoute, pageWorld, routeMayMatch, runsInFrame, type RouteMeta, type ScriptLayers } from "../../shared/route";
import type { Analyzed } from "../compileHost";
import { getTextTypes } from "../../shared/bodyKind";
import type { IsoRun, OverlayRun } from "./overlayLinks";
import { canRunPanes, type SiteScript } from "../userScripts";
import { USER_SCRIPTS_OFF, debuggerFriendly, type UserScriptsStatus } from "../../shared/userScriptsStatus";
import { contentHash } from "../../shared/folderSync";

export interface HookBundleResult {
    bundle: {
        count: number;
        routes: RouteMeta[];
        textTypes: readonly string[];
        domHandlers: { scriptId: string; name: string; src: string; params: Record<string, any>; v: string; fk?: string; depFks?: string[]; codeHash?: string; layers?: ScriptLayers }[];
        isoHandlers: { scriptId: string; name: string; shadowOverlay?: boolean | "all" }[];
        overlays: { scriptId: string; name: string; routes: RouteMeta[]; codeHash: string; fullPage?: boolean; debuggerSafe?: boolean; react?: boolean }[];
        libs: ShippedLib[];
        rev: string;
        isoOff?: string;
        siteOff?: string;
        siteNoExecute?: boolean;
        site?: { scriptId: string; name: string; debuggerSafe: boolean; cspNonce?: string; exclude: string[] };
        shadowPanes?: boolean;
    };
    overlayRuns: Map<string, OverlayRun>;
    isoRuns: Map<string, IsoRun>;
    previewWhy: string;
}

export interface CompiledScriptInfo {
    src: string;
    params: Record<string, any>;
    v: string;
    deps: Set<string>;
    libs: ShippedLib[];
    isoCodeHash: string;
    isoCodeHashAll: string;
    overlayReact: boolean;
    overlayCodeHash: string;
}

export interface ActiveEntry {
    s: Script;
    a: Analyzed;
    hasIsoCandidate: boolean;
}

export interface BundleSnapshot {
    pkgsSig: string;
    textTypes: readonly string[];
    shadowAll: boolean;
    shadowPanesBase: boolean;
    usOk: boolean;
    pageScripts: Script[];
    scriptById: Map<string, Script>;
    paramValues: { [scriptId: string]: Record<string, any> };
    analyzed: Map<string, Analyzed>;
    pkgs: PackageModules;
    layers: Map<string, ScriptLayers>;
    libsOf: (depNames: Set<string>) => ShippedLib[];
    activeEntries: ActiveEntry[];
    isoCandidates: ActiveEntry[];
    compiled: Map<string, CompiledScriptInfo>;
    bundleCache: Map<string, HookBundleResult>;
    isoCache: Map<string, Map<string, IsoRun>>;
    /** the minified package bodies the onSite registrations of this snapshot use (see {@link siteScripts}) */
    siteMinified: ReadonlyMap<string, string>;
}

export const BUNDLE_CACHE_MAX = 200;

/** stored scripts with their meta replaced by the analyzed one (real params + imports) */
export function withAnalyzedMeta(scripts: Script[], analyzed: Map<string, Analyzed>): Script[] {
    return scripts.map((s) => {
        const a = analyzed.get(s.id);
        return a ? { ...s, meta: { ...a.meta, name: s.meta.name } } : s;
    });
}

/** each script's explicit layers: the user's setting and its package.json `tangitweak.layer` (data files must be loaded) */
export async function scriptLayersOf(scripts: Script[]): Promise<Map<string, ScriptLayers>> {
    const user = await loadScriptLayers();
    const bundles = createBundleIndex(
        scripts.map((s) => s.meta.name),
        dataFilesSnapshot()
    );
    const idOf = new Map(scripts.map((s) => [s.meta.name, s.id]));
    const out = new Map<string, ScriptLayers>();
    for (const s of scripts) {
        const l: ScriptLayers = {};
        const r = bundles.roleOf(s.meta.name);
        const u = user[s.id] ?? (r.role === "module" ? user[idOf.get(r.entry) ?? ""] : undefined);
        if (u) l.user = u;
        const pkg = layerOf(r.role !== "rewrite" ? r.bundle.pkg : undefined);
        if (pkg) l.pkg = pkg;
        out.set(s.id, l);
    }
    return out;
}

/** `libsOf(deps)`: the library sources, data files and package modules a set of imports ships (transitively) */
export function shippedLibs(
    pageScripts: Script[],
    analyzed: Map<string, Analyzed>,
    dataFiles: { path: string; text: string }[],
    pkgs: PackageModules,
    paramValues: { [scriptId: string]: Record<string, any> }
): (depNames: Set<string>) => ShippedLib[] {
    const scriptByName = new Map<string, Script>();
    for (const s of pageScripts) if (!scriptByName.has(s.meta.name)) scriptByName.set(s.meta.name, s);
    const dataByPath = new Map<string, { path: string; text: string }>();
    for (const d of dataFiles) if (!dataByPath.has(d.path)) dataByPath.set(d.path, d);
    const builtScriptLib = new Map<string, ShippedLib>();
    return (depNames) => {
        const libs = new Map<string, ShippedLib>();
        const urls = [...depNames].filter(isUrlSpec);
        for (const u of urls) if (pkgs.aliases[u]) libs.set(u, { name: u, alias: pkgs.aliases[u] });
        for (const u of packageClosure(pkgs, urls)) libs.set(u, { name: u, pkg: pkgs.modules[u] });
        for (const depName of depNames) {
            if (isUrlSpec(depName)) continue;
            const lib = scriptByName.get(depName);
            const data = !lib ? dataByPath.get(depName) : undefined;
            if (data && !libs.has(data.path)) libs.set(data.path, { name: data.path, json: data.text });
            if (!lib || libs.has(lib.meta.name)) continue;
            let built = builtScriptLib.get(lib.id);
            if (!built) {
                const defs = analyzed.get(lib.id)?.paramDefs || {};
                const src = toRunnableJs(lib.code);
                const syntaxError = analyzed.get(lib.id)?.syntaxError ?? syntaxErrorOf(lib.code) ?? undefined;
                built = { id: lib.id, name: lib.meta.name, src, ...(syntaxError ? { syntaxError } : {}), params: resolveParamValues(defs, paramValues[lib.id]) };
                builtScriptLib.set(lib.id, built);
            }
            libs.set(lib.meta.name, built);
        }
        return [...libs.values()];
    };
}

/** a shipped library or package module with its user-script unit's key (shared/siteCode.ts) */
const withUnitKey = (l: ShippedLib): ShippedLib => (l.src !== undefined ? { ...l, fk: siteKey(l.name, l.src) } : l.pkg ? { ...l, fk: packageKey(l.name, l.pkg) } : l);

/** `https://unpkg.com/@scope/name@1.2.3/dist/x.js` → `@scope/name@1.2.3`: the package version a module is from */
const packageOf = (url: string): string => /^https:\/\/unpkg\.com\/((?:@[^/]+\/)?[^/@]+@[^/]+)/.exec(url)?.[1] ?? url;

/**
 * The package units of the last {@link siteScripts}, by their modules' keys:
 * a tweak's package modules go in one unit per package version, built once and
 * shared by every tweak that imports the same modules of it, and by the next
 * build while they're unchanged. (One unit of all a tweak's modules was a
 * fresh copy per tweak and build: ~1.5 MB of a measured 17.6 MB repeated.)
 */
let packageUnitCache = new Map<string, string>();

type PackageMod = { url: string; js: string; key: string; min?: boolean };

/** a tweak's package modules as units, one per package version, with their keys (see {@link packageUnitCache}) */
function packageGroupUnits(mods: PackageMod[], cache: Map<string, string>, used: Map<string, string>): { unit: string; key: string }[] {
    const groups = new Map<string, PackageMod[]>();
    for (const m of mods) {
        const p = packageOf(m.url);
        const g = groups.get(p);
        if (g) g.push(m);
        else groups.set(p, [m]);
    }
    return [...groups.values()].map((g) => {
        const key = g.map((m) => (m.min ? `${m.key}\0min` : m.key)).join("\n");
        const unit = used.get(key) ?? cache.get(key) ?? packageUnits(g);
        used.set(key, unit);
        return { unit, key };
    });
}

/**
 * the user-script registrations of the scripts with onSite handlers
 * (any page's): each script's unit, then its imports' (background/userScripts.ts).
 *
 * @param modes - Which tweaks get optimized code: their package modules'
 *   minified bodies (engine/bundleMode.ts). Without it, all are as written.
 * @param minified - Filled with the minified bodies these registrations use,
 *   by module key: a frame asking for a unit ({@link bundleSiteUnits}) gets the
 *   body its registration has. A module keeps its key either way (the hook
 *   finds it by that), and its group's key gets a mark so the registration
 *   changes. It goes with the bundle snapshot these registrations go with.
 */
export function siteScripts(scripts: Script[], analyzed: Map<string, Analyzed>, pkgs: PackageModules, modes?: BundleModes, minified = new Map<string, string>()): SiteScript[] {
    const libsOf = shippedLibs(scripts, analyzed, [], pkgs, {});
    const used = new Map<string, string>();
    const minUsed = minified;
    const planned: { s: Script; routes: SiteScript["routes"]; units: string[]; keys: string[]; pkgMods: PackageMod[]; devSig: string; optimize: boolean }[] = [];
    for (const s of scripts) {
        const a = analyzed.get(s.id);
        if (!s.enabled || !a || a.error || !a.meta.active) continue;
        const routes = a.meta.routes.filter((r) => r.kind === "onDocument" && pageWorld(r) !== "isolated");
        if (!routes.length) continue;
        const js = toRunnableJs(s.code);
        const units = [scriptUnit(s.meta.name, js, a.syntaxError)];
        const keys = [siteKey(s.meta.name, js)];
        const pkgMods: PackageMod[] = [];
        for (const l of libsOf(new Set(a.deps))) {
            if (l.src !== undefined) {
                units.push(scriptUnit(l.name, l.src, l.syntaxError));
                keys.push(siteKey(l.name, l.src));
            } else if (l.pkg)
                pkgMods.push({
                    url: l.name,
                    js: l.pkg.js,
                    key: packageKey(l.name, l.pkg),
                });
        }
        const devSig = siteScriptSig({
            units: [],
            keys: [...keys, ...pkgMods.map((m) => m.key)],
        });
        planned.push({ s, routes, units, keys, pkgMods, devSig, optimize: !!modes?.optimize(s.id, devSig) });
    }
    // A page has one function per package module (by its key), whichever tweak's registration
    // runs first: a module a tweak in development imports stays as written for every tweak
    const asWritten = new Set(planned.flatMap((p) => (p.optimize ? [] : p.pkgMods.map((m) => m.key))));
    const out: SiteScript[] = [];
    for (const { s, routes, units, keys, pkgMods, devSig, optimize } of planned) {
        const mods = pkgMods.map((m) => ({ key: m.key, js: m.js }));
        const built = !optimize
            ? pkgMods
            : pkgMods.map((m) => {
                  const min = asWritten.has(m.key) ? undefined : modes!.minified(m.key);
                  if (min === undefined) return m;
                  minUsed.set(m.key, min);
                  return { ...m, js: min, min: true };
              });
        for (const g of packageGroupUnits(built, packageUnitCache, used)) {
            units.push(g.unit);
            keys.push(g.key);
        }
        out.push({
            id: s.id,
            units,
            keys,
            routes,
            bundle: { devSig, mods, optimize, ...(optimize && pkgMods.some((m) => asWritten.has(m.key)) ? { shared: pkgMods.filter((m) => asWritten.has(m.key)).map((m) => m.key) } : {}) },
        });
    }
    packageUnitCache = used;
    return out;
}

/**
 * the units (shared/siteCode.ts) of a page bundle's onSite code that
 * have one of `keys`: what a hook lacking them asked for. `minified`: the
 * bundle snapshot's (see {@link siteScripts}).
 */
export function bundleSiteUnits(
    bundle: {
        domHandlers: {
            name: string;
            src: string;
            fk?: string;
            syntaxError?: string;
        }[];
        libs: ShippedLib[];
    },
    keys: Set<string>,
    minified: ReadonlyMap<string, string> = new Map()
): string[] {
    const units: string[] = [];
    const pkgMods: PackageMod[] = [];
    for (const h of bundle.domHandlers) if (h.fk && keys.has(h.fk)) units.push(scriptUnit(h.name, h.src, h.syntaxError));
    for (const l of bundle.libs) {
        if (!l.fk || !keys.has(l.fk)) continue;
        if (l.src !== undefined) units.push(scriptUnit(l.name, l.src, l.syntaxError));
        else if (l.pkg) {
            const min = minified.get(l.fk);
            pkgMods.push(min === undefined ? { url: l.name, js: l.pkg.js, key: l.fk } : { url: l.name, js: min, key: l.fk, min: true });
        }
    }
    for (const g of packageGroupUnits(pkgMods, packageUnitCache, new Map())) units.push(g.unit);
    return units;
}

/**
 * A page bundle as it goes to its frame: without the onSite code. The hook
 * runs that code from user-script units by key (`fk`) and asks for the units
 * it lacks ({@link bundleSiteUnits}); the code would be megabytes per reply
 * (a big tweak's every module), and on a change every frame of every tab asks.
 * A package module keeps how it requires the others; its `js` is empty.
 */
export function frameBundle(bundle: HookBundleResult["bundle"]) {
    return {
        ...bundle,
        domHandlers: bundle.domHandlers.map(({ src: _src, ...h }) => h),
        libs: bundle.libs.map(({ src: _src, ...l }): ShippedLib => (l.pkg ? { ...l, pkg: { js: "", requires: l.pkg.requires } } : l)),
    };
}

export function makeBundleSnapshot(
    pageScripts: Script[],
    paramValues: { [scriptId: string]: Record<string, any> },
    analyzed: Map<string, Analyzed>,
    dataFiles: { path: string; text: string }[],
    pkgs: PackageModules,
    layers: Map<string, ScriptLayers>,
    usStatus: UserScriptsStatus,
    debuggerOverlays: boolean,
    unchangedCode?: Pick<BundleSnapshot, "libsOf" | "compiled">,
    siteMinified: ReadonlyMap<string, string> = new Map()
): BundleSnapshot {
    const friendly = debuggerFriendly(debuggerOverlays, usStatus, canRunPanes());
    const shadowAll = friendly.overlays;
    const scriptById = new Map<string, Script>();
    const activeEntries: ActiveEntry[] = [];
    const isoCandidates: ActiveEntry[] = [];
    for (const s of pageScripts) {
        scriptById.set(s.id, s);
        if (!s.enabled) continue;
        const a = analyzed.get(s.id);
        if (!a || a.error || !a.meta.active) continue;
        const hasIsoCandidate = a.meta.routes.some(
            (r) => (r.kind === "onDocument" && pageWorld(r) === "isolated") || (r.kind === "onOverlay" && !isSiteRoute(r) && isShadowOverlay(r, shadowAll))
        );
        const entry: ActiveEntry = { s, a, hasIsoCandidate };
        activeEntries.push(entry);
        if (hasIsoCandidate) isoCandidates.push(entry);
    }
    return {
        pkgsSig: packagesSig(),
        textTypes: getTextTypes(),
        shadowAll,
        shadowPanesBase: friendly.panes,
        usOk: usStatus === "ok",
        pageScripts,
        scriptById,
        paramValues,
        analyzed,
        pkgs,
        layers,
        libsOf: unchangedCode?.libsOf ?? shippedLibs(pageScripts, analyzed, dataFiles, pkgs, paramValues),
        activeEntries,
        isoCandidates,
        compiled: unchangedCode?.compiled ?? new Map(),
        bundleCache: new Map(),
        isoCache: new Map(),
        siteMinified,
    };
}

export function getCompiled(snap: BundleSnapshot, s: Script, a: Analyzed): CompiledScriptInfo {
    let info = snap.compiled.get(s.id);
    if (info) return info;
    const src = toRunnableJs(s.code);
    const params = resolveParamValues(a.paramDefs || {}, snap.paramValues[s.id]);
    const v = contentHash(JSON.stringify([src, params]));
    const deps = new Set(a.deps);
    const libs = snap.libsOf(deps);
    const libParts = libs.map((l) => [l.name, l.src ?? l.json ?? l.alias ?? ""]);
    const isoCodeHash = contentHash(JSON.stringify([src, params, libParts]));
    const isoCodeHashAll = contentHash(JSON.stringify([src, params, libParts, "all"]));
    const overlayReact = needsReact([s.code, src, ...libs.map((l) => l.src ?? "")], snap.pkgs);
    info = { src, params, v, deps, libs, isoCodeHash, isoCodeHashAll, overlayReact, overlayCodeHash: isoCodeHash };
    snap.compiled.set(s.id, info);
    return info;
}

/** Fast path for `iso.load` (overlayLinks.ts): skips full bundle assembly and caches per `(top, url)`. */
export function buildIsoRuns(snap: BundleSnapshot, url: string, top: boolean): Map<string, IsoRun> {
    const key = `${top ? 1 : 0}\0${url}`;
    const hit = snap.isoCache.get(key);
    if (hit) return hit;
    const isoRuns = new Map<string, IsoRun>();
    for (const { s, a } of snap.isoCandidates) {
        let iso = false;
        let shadowOver = false;
        let hasOverlay = false;
        for (const r of a.meta.routes) {
            if (r.kind === "onDocument") {
                if (pageWorld(r) === "isolated" && runsInFrame(r, top) && routeMayMatch(r, url)) iso = true;
            } else if (r.kind === "onOverlay" && top && routeMayMatch(r, url) && !isSiteRoute(r)) {
                if (isShadowOverlay(r, snap.shadowAll)) {
                    shadowOver = true;
                    iso = true;
                } else {
                    hasOverlay = true;
                }
            }
        }
        if (!iso) continue;
        const c = getCompiled(snap, s, a);
        const shadowOverlay = shadowOver ? (snap.shadowAll ? ("all" as const) : true) : undefined;
        isoRuns.set(s.id, {
            name: s.meta.name,
            src: c.src,
            siteV: c.v,
            params: c.params,
            libs: c.libs,
            codeHash: shadowOverlay === "all" ? c.isoCodeHashAll : c.isoCodeHash,
            overlay: hasOverlay,
            ...(shadowOverlay ? { shadowOverlay } : {}),
        });
    }
    if (snap.isoCache.size >= BUNDLE_CACHE_MAX) snap.isoCache.clear();
    snap.isoCache.set(key, isoRuns);
    return isoRuns;
}

export interface ActiveSiteMatch {
    scriptId: string;
    scriptName: string;
    debuggerSafe: boolean;
    route: RouteMeta;
}

export async function buildHookBundle(opts: {
    snap: BundleSnapshot;
    url: string;
    top: boolean;
    preview?: string;
    pane?: boolean | "preview";
    activeSite: ActiveSiteMatch | null;
    getCspNonce: () => Promise<string>;
}): Promise<HookBundleResult> {
    const { snap, url, top, preview, pane, activeSite, getCspNonce } = opts;
    const t0 = performance.now();
    const cacheKey = preview === undefined && !pane
        ? `${top ? 1 : 0}\0${activeSite ? `${activeSite.scriptId}:${activeSite.debuggerSafe ? 1 : 0}` : ""}\0${url}`
        : undefined;
    if (cacheKey) {
        const cached = snap.bundleCache.get(cacheKey);
        if (cached) {
            logger("compile", { url, bundle: cached.bundle.rev }).debug(`timing: page bundle — ${Math.round(performance.now() - t0)} ms (cached)`);
            return cached;
        }
    }
    const domHandlers: { scriptId: string; name: string; src: string; params: Record<string, any>; v: string; fk?: string; depFks?: string[]; codeHash?: string; layers?: ScriptLayers }[] = [];
    const isoHandlers: { scriptId: string; name: string; shadowOverlay?: boolean | "all" }[] = [];
    const isoRuns = new Map<string, IsoRun>();
    const overlays: { scriptId: string; name: string; routes: RouteMeta[]; codeHash: string; fullPage?: boolean; debuggerSafe?: boolean; react?: boolean }[] = [];
    const overlayRuns = new Map<string, OverlayRun>();
    const routes: RouteMeta[] = [];
    const shadowAll = snap.shadowAll;
    const shadowPanes = snap.shadowPanesBase && top && preview === undefined;
    const mainDeps = new Set<string>();
    const mainCompiled = new Map<string, CompiledScriptInfo>();
    let previewWhy = "no such script";

    if (preview !== undefined || pane) {
        for (const s of snap.pageScripts) {
            const a = snap.analyzed.get(s.id);
            if (preview !== undefined) {
                if (s.id !== preview) continue;
                previewWhy = !a || a.error ? "the script doesn't compile" : pane ? "the script has no tweak.toastPane" : "the script has no overlay or site handler (tweak.onOverlay / tweak.site)";
                if (pane === true && !s.enabled) {
                    previewWhy = "the script is off";
                    continue;
                }
            } else if (!s.enabled) continue;
            if (pane) {
                if (a && !a.error && a.meta.toast?.panes?.length) {
                    const c = getCompiled(snap, s, a);
                    overlays.push({ scriptId: s.id, name: s.meta.name, routes: [], codeHash: c.overlayCodeHash, ...(c.overlayReact ? { react: true } : {}) });
                    overlayRuns.set(s.id, { name: s.meta.name, code: c.src, routes: [], params: c.params, libs: c.libs, react: c.overlayReact, codeHash: c.overlayCodeHash, panes: [...a.meta.toast.panes] });
                }
                continue;
            }
            if (!a || a.error || !a.meta.active) continue;
            const over = a.meta.routes.filter((r) => r.kind === "onOverlay");
            if (over.length) {
                const fullPage = over.some(isSiteRoute);
                const c = getCompiled(snap, s, a);
                overlays.push({ scriptId: s.id, name: s.meta.name, routes: over, codeHash: c.overlayCodeHash, ...(fullPage ? { fullPage: true } : {}), ...(c.overlayReact ? { react: true } : {}) });
                overlayRuns.set(s.id, {
                    name: s.meta.name,
                    code: c.src,
                    routes: over,
                    params: c.params,
                    libs: c.libs,
                    react: c.overlayReact,
                    codeHash: c.overlayCodeHash,
                    ...(fullPage ? { fullPage: true } : {}),
                });
            }
        }
    } else {
        for (const { s, a } of snap.activeEntries) {
            let main = false;
            let iso = false;
            let shadowOver = false;
            const over: RouteMeta[] = [];
            const siteOver: RouteMeta[] = [];
            for (const r of a.meta.routes) {
                if (r.kind === "onDocument") {
                    if (!runsInFrame(r, top) || !routeMayMatch(r, url)) continue;
                    if (pageWorld(r) === "isolated") iso = true;
                    else main = true;
                } else if (r.kind === "onOverlay") {
                    if (top && routeMayMatch(r, url)) {
                        if (isSiteRoute(r)) {
                            if (activeSite && activeSite.scriptId === s.id) siteOver.push(r);
                        } else if (isShadowOverlay(r, shadowAll)) {
                            shadowOver = true;
                            iso = true;
                        } else {
                            over.push(r);
                        }
                    }
                } else if (r.kind !== "onResponseHeaders" && effectiveStrategy(r) === "page" && hookCanSee(r)) routes.push(r);
            }
            const combinedOver = [...over, ...siteOver];
            const c = combinedOver.length || main || iso ? getCompiled(snap, s, a) : undefined;
            if (combinedOver.length && c) {
                const fullPage = siteOver.length > 0;
                const debuggerSafe = fullPage && !!activeSite?.debuggerSafe;
                overlays.push({ scriptId: s.id, name: s.meta.name, routes: combinedOver, codeHash: c.overlayCodeHash, ...(fullPage ? { fullPage: true } : {}), ...(debuggerSafe ? { debuggerSafe: true } : {}), ...(c.overlayReact ? { react: true } : {}) });
                overlayRuns.set(s.id, {
                    name: s.meta.name,
                    code: c.src,
                    routes: combinedOver,
                    params: c.params,
                    libs: c.libs,
                    react: c.overlayReact,
                    codeHash: c.overlayCodeHash,
                    ...(fullPage ? { fullPage: true } : {}),
                    ...(debuggerSafe ? { debuggerSafe: true } : {}),
                });
            }
            if ((!main && !iso) || !c) continue;
            const h = { scriptId: s.id, name: s.meta.name, src: c.src, params: c.params, v: c.v };
            if (main) {
                domHandlers.push(h);
                mainCompiled.set(s.id, c);
                for (const d of c.deps) mainDeps.add(d);
            }
            const shadowOverlay = shadowOver ? (shadowAll ? ("all" as const) : true) : undefined;
            if (iso) {
                isoHandlers.push({ scriptId: s.id, name: s.meta.name, ...(shadowOverlay ? { shadowOverlay } : {}) });
                isoRuns.set(s.id, {
                    name: s.meta.name,
                    src: c.src,
                    siteV: c.v,
                    params: c.params,
                    libs: c.libs,
                    codeHash: shadowOverlay === "all" ? c.isoCodeHashAll : c.isoCodeHash,
                    overlay: !!combinedOver.length,
                    ...(shadowOverlay ? { shadowOverlay } : {}),
                });
            }
        }
    }
    const libs = mainDeps.size ? snap.libsOf(mainDeps).map(withUnitKey) : [];
    const libFk = new Map<string, string>();
    for (const l of libs) if (l.fk) libFk.set(l.name, l.fk);
    const libRev = (l: ShippedLib) => [l.name, l.pkg ? packageKey(l.name, l.pkg) : siteKey(l.name, l.src ?? l.json ?? l.alias ?? ""), l.params, l.syntaxError ?? ""];
    if (domHandlers.length) {
        for (const h of domHandlers) {
            const l = snap.layers.get(h.scriptId);
            if (l?.user || l?.pkg) h.layers = l;
        }
    }
    for (const h of domHandlers) {
        h.fk = siteKey(h.name, h.src);
        const c = mainCompiled.get(h.scriptId);
        const depLibs = c ? c.libs : [];
        if (c) {
            const fks: string[] = [];
            for (const l of depLibs) {
                const fk = libFk.get(l.name);
                if (fk) fks.push(fk);
            }
            h.depFks = fks;
        }
        h.codeHash = contentHash(JSON.stringify([h.name, h.src, h.params, h.layers ?? null, depLibs.map(libRev)]));
    }
    const isoOff = isoRuns.size && !snap.usOk ? USER_SCRIPTS_OFF : undefined;
    const siteOff = domHandlers.length && !snap.usOk ? USER_SCRIPTS_OFF : undefined;
    const siteNoExecute = domHandlers.length && !siteOff && !canRunPanes() ? true : undefined;
    const siteOverlay = activeSite && overlays.find((o) => o.scriptId === activeSite.scriptId && o.fullPage);
    const siteInfo = siteOverlay && activeSite
        ? {
              scriptId: activeSite.scriptId,
              name: activeSite.scriptName,
              debuggerSafe: activeSite.debuggerSafe,
              ...(activeSite.debuggerSafe ? { cspNonce: await getCspNonce() } : {}),
              exclude: activeSite.route.exclude || [],
          }
        : undefined;
    const rev = contentHash(JSON.stringify([routes, snap.textTypes, domHandlers.map((h) => [h.scriptId, h.v]), libs.map(libRev), isoHandlers.map((h) => [h.scriptId, h.shadowOverlay ?? false]), isoOff, siteOff, siteInfo?.scriptId ?? null, !!siteInfo?.debuggerSafe, shadowPanes]));
    const result: HookBundleResult = { bundle: { count: routes.length, routes, textTypes: snap.textTypes, domHandlers, isoHandlers, overlays, libs, rev, ...(isoOff ? { isoOff } : {}), ...(siteOff ? { siteOff } : {}), ...(siteNoExecute ? { siteNoExecute } : {}), ...(siteInfo ? { site: siteInfo } : {}), ...(shadowPanes ? { shadowPanes } : {}) }, overlayRuns, isoRuns, previewWhy };
    if (cacheKey) {
        if (snap.bundleCache.size >= BUNDLE_CACHE_MAX) snap.bundleCache.clear();
        snap.bundleCache.set(cacheKey, result);
    }
    logger("compile", { url, bundle: rev }).debug(`timing: page bundle — ${Math.round(performance.now() - t0)} ms`);
    return result;
}

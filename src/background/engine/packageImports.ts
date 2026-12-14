/**
 * Package imports, background side: downloads the module graph of every
 * package a tweak imports by name (its package.json dependency's unpkg
 * URL) and its TypeScript declarations, and keeps them in chrome.storage.local, so compiles stay
 * synchronous, offline and deterministic. Pinned versions are immutable:
 * a stored module is never re-fetched. A failed download isn't stored;
 * the next save (or a later compile) retries it.
 *
 *   resPackageModules  { aliases: {requested URL → final URL}, modules: {final URL → {js, requires}} }
 *   resPackageTypings  { files: {path → text}, tops: {package URL → paths it needs} }
 *
 * Typings paths mirror unpkg (`unpkg.com/<name>@<version>/…`) under the
 * typings root; bare type dependencies get `node_modules/<dep>/package.json`
 * pointers into that mirror.
 */
import { transform } from "sucrase";
import { importSpecs } from "../../shared/scriptImports";
import { dlogLevel, logger } from "../../shared/debugLog";
import { beginBusy, whileBusy } from "./busy";
import {
    PACKAGE_MODULES_KEY,
    PACKAGE_ORIGIN,
    PACKAGE_TYPINGS_KEY,
    TYPINGS_FORMAT,
    withoutStubs,
    aliasTarget,
    builtinFallbacks,
    builtinMessage,
    builtinName,
    classifyNested,
    declarationCandidates,
    declarationRefs,
    dependencyRange,
    exportsFile,
    fallbackKey,
    finalUrl,
    isEsModule,
    isNodeBuiltin,
    isUrlSpec,
    naturalDeclaration,
    normalizePath,
    packageClosure,
    packageRoot,
    parsePackageUrl,
    rangeUrl,
    relativePath,
    requireSpecs,
    splitBare,
    stubPath,
    typesCandidates,
    typesPackageName,
    typingsStub,
    importsTarget,
    plainImportCalls,
    type PackageModule,
    type PackageModules,
    type PackageStatus,
    type PackageUrl,
    type StoredTypings,
} from "../../shared/packageImports";
import { bareImportUrls, dataReader, dependenciesOf } from "../../shared/tweakBundle";
import { dataFilesSnapshot, localRead } from "./dataFiles";

const TIMEOUT_MS = 15000;
const MAX_FILE = 5 * 1024 * 1024;
const MAX_MODULES = 1000;
const MAX_GRAPH_BYTES = 20 * 1024 * 1024;
const MAX_TYPINGS_FILES = 500;
const MAX_TYPINGS_BYTES = 10 * 1024 * 1024;
const RETRY_MS = 60000;
const CONCURRENCY = 8;
/**
 * The version of how a package's modules are converted and resolved.
 * Bump it when either improves: loading an older graph converts its code
 * again ({@link plainImportCalls}), and the nested requires an older
 * version failed get one retry on the next ensure (otherwise only a save
 * of the script that imports the package retries them).
 */
const RESOLVER_FORMAT = 3;

let state: { aliases: Record<string, string>; modules: Record<string, PackageModule> } = { aliases: {}, modules: {} };
/** stored modules with a nested require an older resolver failed */
let stale = new Set<string>();
const storedState = () => ({ ...state, v: stale.size ? 0 : RESOLVER_FORMAT });
let typings: StoredTypings = { files: {}, tops: {} };
/** the package code and typings loaded into memory, sized by Settings → Storage & memory */
export const loadedPackages = () => ({ modules: state.modules, typings: typings.files });
let loaded: Promise<void> | null = null;
/** package URLs whose download failed (not stored: retried) */
const failed = new Map<string, { reason: string; at: number }>();
const typingsFailed = new Map<string, { reason: string; at: number }>();
/** package URLs whose download is queued or under way */
const downloading = new Set<string>();
/** package URLs whose typings are queued or being fetched */
const typingsPending = new Set<string>();
/** when each package URL was last ensured: a prune racing a save that stores its importer later keeps it */
const ensuredAt = new Map<string, number>();
let snapshot: PackageModules = { aliases: {}, modules: {} };
let sig = "";
let chain: Promise<unknown> = Promise.resolve();
let typingsChain: Promise<unknown> = Promise.resolve();

function hash(s: string): string {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = (((h << 5) + h + s.charCodeAt(i)) | 0) >>> 0;
    return h.toString(36);
}

function serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = chain.then(fn, fn);
    chain = p.catch(() => {});
    return p;
}

function rebuildSnapshot(): void {
    const f = Object.fromEntries([...failed].map(([u, x]) => [u, x.reason]));
    snapshot = { aliases: state.aliases, modules: state.modules, failed: f };
    sig = hash(JSON.stringify([Object.keys(state.aliases).sort().map((k) => [k, state.aliases[k]]), Object.keys(state.modules).sort(), Object.entries(f).sort()]));
}

function storageGet(keys: string[]): Promise<Record<string, any>> {
    return localRead(keys);
}

function storageSet(items: Record<string, any>): Promise<void> {
    if (typeof chrome === "undefined" || !chrome?.storage?.local) return Promise.resolve();
    return new Promise((resolve) =>
        chrome.storage.local.set(items, () => {
            const err = chrome.runtime?.lastError;
            if (err) dlogLevel("packages", "error", `storing package imports failed: ${err.message}`);
            resolve();
        })
    );
}

/** read the store into the snapshot (once per context; `force` re-reads; a failed read is tried again next time) */
export function loadPackages(force = false): Promise<void> {
    if (!loaded || force) {
        const read = storageGet([PACKAGE_MODULES_KEY, PACKAGE_TYPINGS_KEY]).then((d) => {
            const m = d[PACKAGE_MODULES_KEY];
            state = { aliases: m?.aliases || {}, modules: m?.modules || {} };
            const old = m && m.v !== RESOLVER_FORMAT;
            stale = new Set(old ? Object.keys(state.modules).filter((u) => Object.values(state.modules[u].requires).some((r) => r.startsWith("!") && !isBuiltinFailure(r))) : []);
            if (old) for (const mod of Object.values(state.modules)) mod.js = plainImportCalls(mod.js);
            const t = d[PACKAGE_TYPINGS_KEY];
            typings = { files: t?.files || {}, tops: t?.tops || {} };
            if (t && t.v !== TYPINGS_FORMAT) typings = withoutStubs(typings);
            rebuildSnapshot();
            if (old) return storageSet({ [PACKAGE_MODULES_KEY]: storedState() });
        });
        loaded = read;
        // without the stored modules, the next download's write would drop them all
        read.catch(() => {
            if (loaded === read) loaded = null;
        });
    }
    return loaded;
}

/** the downloaded modules (and current failures) as the compilers see them */
export function packagesSnapshot(): PackageModules {
    return snapshot;
}

/** signature of the snapshot (MV3: does the sandbox have these modules?) */
export function packagesSig(): string {
    return sig;
}

/** a script to scan for imports (a bundle file: its bare imports name its package.json's dependencies) */
export type ImportingScript = { name: string; code: string };

/** the built-in fallbacks of the tweaks that import a package (see builtinFallbacks), by key */
type Fallbacks = Map<string, Record<string, string>>;

/**
 * The package URLs the scripts' bare imports go to (their package.json
 * dependencies' ranges), each with the built-in fallbacks of the tweaks
 * that import it (where a Node.js built-in it needs comes from — per
 * tweak: two tweaks may give `events` different packages).
 */
function packageTops(items: Iterable<ImportingScript>, extraData?: { path: string; text: string }[]): Map<string, Fallbacks> {
    const out = new Map<string, Fallbacks>();
    const read = dataReader([...(extraData ?? []), ...dataFilesSnapshot()]);
    for (const item of items) {
        const urls = bareImportUrls(item.name, importSpecs(item.code), read);
        const fb = urls.length ? builtinFallbacks(dependenciesOf(item.name, read)) : undefined;
        for (const u of urls) {
            if (!out.has(u)) out.set(u, new Map());
            if (fb) out.get(u)!.set(JSON.stringify(fb), fb);
        }
    }
    return out;
}

/** the package URLs the scripts import (see packageTops) */
export function packageUrlsIn(items: Iterable<ImportingScript>): Set<string> {
    return new Set(packageTops(items).keys());
}

// ---- fetching ----

let active = 0;
const waiting: (() => void)[] = [];

async function limited<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= CONCURRENCY) await new Promise<void>((r) => waiting.push(r));
    active++;
    try {
        return await fn();
    } finally {
        active--;
        waiting.shift()?.();
    }
}

class HttpError extends Error {
    constructor(
        message: string,
        public status: number
    ) {
        super(message);
    }
}

let packageFetch: typeof fetch = (input, init) => fetch(input, init);

/** where downloads come from (the test loader serves unpkg URLs from node_modules) */
export function setPackageFetch(fn: typeof fetch | undefined): void {
    packageFetch = fn ?? ((input, init) => fetch(input, init));
}

/** GET a file from unpkg (redirects followed): its final URL and text */
function fetchText(url: string): Promise<{ url: string; text: string }> {
    return limited(async () => {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
        try {
            const res = await packageFetch(url, { signal: ctl.signal, credentials: "omit", redirect: "follow" });
            if (!res.ok) throw new HttpError(`HTTP ${res.status}${res.status === 404 ? " — no such package, version or file" : ""}`, res.status);
            const final = res.url || url;
            if (!final.startsWith(PACKAGE_ORIGIN)) throw new Error(`redirected away from unpkg (${final})`);
            if (/text\/html/i.test(res.headers.get("content-type") || "")) throw new Error("got an HTML page, not a module");
            if (Number(res.headers.get("content-length") || 0) > MAX_FILE) throw new Error("file larger than 5 MB");
            const text = await res.text();
            if (text.length > MAX_FILE) throw new Error("file larger than 5 MB");
            return { url: final, text };
        } catch (e: any) {
            if (e?.name === "AbortError") throw new Error(`timed out after ${TIMEOUT_MS / 1000} s`);
            throw e;
        } finally {
            clearTimeout(timer);
        }
    });
}

const pkgJsons = new Map<string, Promise<any>>();

/** a package version's package.json ({} when it can't be read) */
function packageJson(name: string, version: string): Promise<any> {
    const key = `${name}@${version}`;
    let p = pkgJsons.get(key);
    if (!p) {
        p = fetchText(`${packageRoot({ name, version })}/package.json`)
            .then((r) => JSON.parse(r.text))
            .catch(() => {
                pkgJsons.delete(key);
                return {};
            });
        pkgJsons.set(key, p);
    }
    return p;
}

/** the exact version a dependency range resolves to (unpkg redirects to it) */
export async function resolveVersion(name: string, range: string): Promise<string> {
    const url = rangeUrl(name, range, "package.json");
    if (!url) throw new HttpError(`unsupported dependency range "${range}"`, 400);
    const r = await fetchText(url);
    const p = parsePackageUrl(r.url);
    if (typeof p === "string") throw new Error(`unexpected redirect to ${r.url}`);
    if (!pkgJsons.has(`${p.name}@${p.version}`)) pkgJsons.set(`${p.name}@${p.version}`, Promise.resolve(JSON.parse(r.text)));
    return p.version;
}

/**
 * The file URL a package subpath maps to through the package's `exports`
 * (`@radix-ui/primitive/is-development` → `…/dist/internal/is-development.false.mjs`);
 * unpkg serves only real paths. Undefined when `exports` doesn't map it.
 */
async function viaExports(name: string, range: string | undefined, sub: string): Promise<string | undefined> {
    try {
        const version = await resolveVersion(name, range ?? "");
        const file = exportsFile(await packageJson(name, version), sub);
        return file ? `${packageRoot({ name, version })}/${file}` : undefined;
    } catch {
        return undefined;
    }
}

/**
 * A folder's own entry point (`react-remove-scroll-bar/constants` →
 * its `constants/package.json` → `../dist/es5/constants.js`), which
 * unpkg doesn't follow. Undefined when there's none.
 */
async function folderEntry(url: string): Promise<string | undefined> {
    try {
        const r = await fetchText(`${url.replace(/\/$/, "")}/package.json`);
        const pkg = JSON.parse(r.text);
        const main = typeof pkg.browser === "string" ? pkg.browser : (pkg.module ?? pkg.main);
        return typeof main === "string" && main ? new URL(main, r.url).href : undefined;
    } catch {
        return undefined;
    }
}

/** library code → CommonJS run by makePackageLoader */
function toCommonJs(url: string, text: string): string {
    const path = new URL(url).pathname;
    if (/\.json$/i.test(path)) {
        JSON.parse(text);
        return `module.exports = ${text};`;
    }
    // a stylesheet: the overlay adds it as a <style> (elsewhere it's ignored)
    if (/\.css$/i.test(path)) return `__ttStyle(${JSON.stringify(text)}, ${JSON.stringify(url)});`;
    if (!isEsModule(text)) return text;
    const meta = text.replace(/\bimport\.meta\.url\b/g, JSON.stringify(url)).replace(/\bimport\.meta\b/g, `({ url: ${JSON.stringify(url)} })`);
    return plainImportCalls(transform(meta, { transforms: ["imports"], filePath: url, disableESTransforms: true }).code);
}

/** the ranges the importing tweaks give a Node.js built-in a package requires without depending on it */
function fallbackRanges(spec: string, fallbacks: Fallbacks | undefined): string[] {
    const name = builtinName(spec);
    return [...new Set([...(fallbacks?.values() ?? [])].map((fb) => fb[name]).filter((r): r is string => r !== undefined))];
}

const isBuiltinFailure = (target: string | undefined) => !!target?.startsWith("!") && target.includes("Node.js built-in");

/**
 * A module's nested require to resolve (again): one that failed (a Node.js
 * built-in: once a tweak gives it), or (`retry` unset) only a built-in
 * fallback never tried for a range a tweak gives.
 */
function unresolved(mod: PackageModule, spec: string, fallbacks: Fallbacks | undefined, retry = true): boolean {
    const t = mod.requires[spec];
    if (t === undefined || !t.startsWith("!")) return false;
    if (!isBuiltinFailure(t)) return retry;
    return fallbackRanges(spec, fallbacks).some((r) => {
        const f = mod.requires[fallbackKey(spec, r)];
        return f === undefined || (retry && f.startsWith("!"));
    });
}

/** does a stored package's module graph have a nested require to resolve (again)? */
function hasUnresolved(url: string, fallbacks: Fallbacks | undefined, retry: boolean): boolean {
    for (const u of packageClosure(state, [url])) if (Object.keys(state.modules[u].requires).some((s) => unresolved(state.modules[u], s, fallbacks, retry || stale.has(u)))) return true;
    return false;
}

/**
 * Download the module graph of a package URL into `into` (new modules
 * only), and retry the failed nested requires of the stored modules it
 * loads (copies go into `into`); resolves to its final URL.
 */
async function downloadGraph(top: string, into: { aliases: Record<string, string>; modules: Record<string, PackageModule> }, fallbacks?: Fallbacks): Promise<string> {
    let count = 0;
    let bytes = 0;
    let overCap = "";
    const inflight = new Map<string, Promise<string>>();
    const pending = new Set<Promise<void>>();
    const known = (u: string) => into.modules[u] || state.modules[u];
    const track = (p: Promise<void>) => {
        pending.add(p);
        void p.finally(() => pending.delete(p));
    };
    const fetchModule = (requested: string): Promise<string> => {
        const alias = into.aliases[requested] ?? state.aliases[requested] ?? (known(requested) ? requested : undefined);
        if (alias && known(alias)) return Promise.resolve(alias);
        let p = inflight.get(requested);
        if (!p) {
            p = (async () => {
                const r = await fetchText(requested).catch(async (e) => {
                    const entry = e instanceof HttpError && e.status === 404 ? await folderEntry(requested) : undefined;
                    if (!entry) throw e;
                    return fetchText(entry);
                });
                if (r.url !== requested) into.aliases[requested] = r.url;
                // another specifier redirected to the same file first
                if (known(r.url)) return r.url;
                if (++count > MAX_MODULES) throw new Error((overCap = `the package needs more than ${MAX_MODULES} modules`));
                if ((bytes += r.text.length) > MAX_GRAPH_BYTES) throw new Error((overCap = "the package is larger than 20 MB"));
                const mod: PackageModule = { js: toCommonJs(r.url, r.text), requires: {} };
                into.modules[r.url] = mod;
                track(resolveRequires(r.url, mod));
                return r.url;
            })();
            inflight.set(requested, p);
        }
        return p;
    };
    /** `builtinRange`: a Node.js built-in's fallback (the tweak's own dependency of that name, Browserify's convention) */
    const resolveNested = async (spec: string, from: string, builtinRange?: string): Promise<string> => {
        if (spec.startsWith("#")) {
            const own = parsePackageUrl(from);
            const target = typeof own === "string" ? undefined : importsTarget(await packageJson(own.name, own.version), spec);
            if (!target || typeof own === "string") throw new Error(`cannot import "${spec}": its package.json "imports" doesn't map it`);
            return target.startsWith("./") ? fetchModule(`${packageRoot(own)}/${target.slice(2)}`) : resolveNested(target, from);
        }
        const c = classifyNested(spec.replace(/^node:/, ""), from);
        if ("error" in c) throw new Error(c.error);
        if ("url" in c) return fetchModule(c.url);
        const owner = parsePackageUrl(from);
        const own = typeof owner === "string" ? undefined : owner;
        const range = builtinRange ?? (spec.startsWith("node:") ? undefined : own && own.name === c.bare ? own.version : own ? dependencyRange(await packageJson(own.name, own.version), c.bare) : undefined);
        if (range === undefined && isNodeBuiltin(spec)) throw new Error(builtinMessage(spec));
        const dep = aliasTarget(c.bare, range);
        const url = (c.sub && (await viaExports(dep.name, dep.range, c.sub))) || rangeUrl(dep.name, dep.range, c.sub);
        if (!url) throw new Error(`cannot import "${spec}": unsupported dependency range "${range}"`);
        return fetchModule(url);
    };
    const failure = (spec: string, url: string, e: any) => {
        const msg = String(e?.message ?? e);
        return "!" + (msg.startsWith("cannot import") || msg.includes("Node.js built-in") ? msg : `cannot import "${spec}" (required by ${url}): ${msg}`);
    };
    const resolveRequires = async (url: string, mod: PackageModule, only?: (spec: string) => boolean) => {
        await Promise.all(
            requireSpecs(mod.js)
                .filter((spec) => !only || only(spec))
                .map(async (spec) => {
                    try {
                        mod.requires[spec] = await resolveNested(spec, url);
                    } catch (e: any) {
                        mod.requires[spec] = failure(spec, url, e);
                    }
                    // the module is shared: each importing tweak's fallback goes under its own key
                    if (!isBuiltinFailure(mod.requires[spec])) return;
                    await Promise.all(
                        fallbackRanges(spec, fallbacks).map(async (range) => {
                            try {
                                mod.requires[fallbackKey(spec, range)] = await resolveNested(spec, url, range);
                            } catch (e: any) {
                                mod.requires[fallbackKey(spec, range)] = failure(spec, url, e);
                            }
                        })
                    );
                })
        );
    };
    const p = parsePackageUrl(top);
    const start = typeof p !== "string" && p.sub ? ((await viaExports(p.name, p.version, p.sub)) ?? top) : top;
    const final = await fetchModule(start);
    for (const u of packageClosure(state, [final])) {
        const stored = state.modules[u];
        if (!Object.keys(stored.requires).some((s) => unresolved(stored, s, fallbacks))) continue;
        const mod: PackageModule = { js: stored.js, requires: { ...stored.requires } };
        into.modules[u] = mod;
        track(resolveRequires(u, mod, (spec) => unresolved(stored, spec, fallbacks)));
    }
    while (pending.size) await Promise.all([...pending]);
    if (overCap) throw new Error(overCap);
    return final;
}

// ---- ensure / prune ----

/**
 * Download every package the scripts import that isn't stored yet (a
 * no-op when all are). Failed downloads are retried when `retry` is set
 * (a save) or a minute later. Resolves to whether anything changed.
 */
export async function ensurePackages(items: Iterable<ImportingScript>, opts?: { retry?: boolean; data?: { path: string; text: string }[] }): Promise<boolean> {
    await loadPackages();
    // a dependency's range is pinned by its download (the alias it leaves)
    const tops = packageTops(items, opts?.data);
    return ensureUrls([...tops.keys()], opts, tops);
}

/** ensurePackages for valid package URLs (after loadPackages); what's due is `downloading` right away */
async function ensureUrls(tops: string[], opts?: { retry?: boolean }, fallbacks?: Map<string, Fallbacks>): Promise<boolean> {
    for (const u of tops) ensuredAt.set(u, Date.now());
    const mayRetry = (u: string) => opts?.retry || !failed.has(u) || Date.now() - failed.get(u)!.at > RETRY_MS;
    const due = (u: string) => (finalUrl(state, u) ? (!!opts?.retry || mayRetry(u)) && hasUnresolved(u, fallbacks?.get(u), !!opts?.retry) : mayRetry(u));
    let changed = false;
    const queued = tops.filter((u) => due(u) && !downloading.has(u));
    for (const u of queued) downloading.add(u);
    if (tops.some(due))
        changed = await whileBusy(() => serial(async () => {
            const todo = tops.filter(due);
            if (!todo.length) return false;
            const into = { aliases: {} as Record<string, string>, modules: {} as Record<string, PackageModule> };
            await Promise.all(
                todo.map(async (u) => {
                    const t0 = Date.now();
                    const own = { aliases: {} as Record<string, string>, modules: {} as Record<string, PackageModule> };
                    try {
                        const f = await downloadGraph(u, own, fallbacks?.get(u));
                        if (f !== u) own.aliases[u] = f;
                        Object.assign(into.aliases, own.aliases);
                        Object.assign(into.modules, own.modules);
                        // another top's download may have resolved other fallbacks of the same stored module meanwhile
                        const modules = { ...state.modules };
                        for (const [m, mod] of Object.entries(own.modules)) modules[m] = modules[m] ? { js: mod.js, requires: { ...modules[m].requires, ...mod.requires } } : mod;
                        state = { aliases: { ...state.aliases, ...own.aliases }, modules };
                        for (const m of Object.keys(own.modules)) stale.delete(m);
                        rebuildSnapshot();
                        failed.delete(u);
                        logger("packages", { url: u }).info(`downloaded ${u} (${Object.keys(own.modules).length} module(s), ${Date.now() - t0} ms)`);
                    } catch (e: any) {
                        failed.set(u, { reason: `download failed (${e?.message ?? e})`, at: Date.now() });
                        logger("packages", { url: u }).warn(`downloading ${u} failed: ${e?.message ?? e}`);
                    } finally {
                        downloading.delete(u);
                    }
                })
            );
            if (Object.keys(into.modules).length || Object.keys(into.aliases).length) await storageSet({ [PACKAGE_MODULES_KEY]: storedState() });
            rebuildSnapshot();
            return true;
        }), "packages:download").finally(() => {
            for (const u of queued) downloading.delete(u);
        });
    ensureTypings(tops);
    return changed;
}

/**
 * The install page's view of the package URLs a tweak imports: each one's
 * status, after starting the download (and typings) of those that need
 * it. URLs that aren't pinned are left out.
 */
export async function requestPackages(urls: string[]): Promise<Record<string, PackageStatus>> {
    await loadPackages();
    const tops = [...new Set(urls)].filter((u) => isUrlSpec(u) && typeof parsePackageUrl(u) !== "string");
    void ensureUrls(tops);
    return Object.fromEntries(tops.map((u) => [u, packageStatus(u)]));
}

/** where a valid package URL stands (see PackageStatus) */
export function packageStatus(u: string): PackageStatus {
    if (downloading.has(u)) return { state: "downloading" };
    if (!finalUrl(state, u)) return failed.has(u) ? { state: "failed", reason: failed.get(u)!.reason } : { state: "missing" };
    if (typings.tops[u]) return { state: "ready" };
    const tf = typingsFailed.get(u);
    return tf && !typingsPending.has(u) ? { state: "untyped", reason: tf.reason } : { state: "typing" };
}

/** drop stored modules and typings no script imports any more */
export async function prunePackages(items: Iterable<ImportingScript>): Promise<void> {
    await loadPackages();
    const live = packageUrlsIn(items);
    for (const [u, at] of ensuredAt) {
        if (Date.now() - at < RETRY_MS) live.add(u);
        else ensuredAt.delete(u);
    }
    await serial(async () => {
        for (const u of [...failed.keys()]) if (!live.has(u)) failed.delete(u);
        const keep = packageClosure(state, live);
        const modules = Object.fromEntries(Object.entries(state.modules).filter(([u]) => keep.has(u)));
        const aliases = Object.fromEntries(Object.entries(state.aliases).filter(([, f]) => keep.has(f)));
        const dropped = Object.keys(state.modules).length - Object.keys(modules).length + Object.keys(state.aliases).length - Object.keys(aliases).length;
        state = { aliases, modules };
        for (const u of stale) if (!keep.has(u)) stale.delete(u);
        if (dropped) await storageSet({ [PACKAGE_MODULES_KEY]: storedState() });
        rebuildSnapshot();
    });
    await (typingsChain = typingsChain.then(async () => {
        const tops = Object.fromEntries(Object.entries(typings.tops).filter(([u]) => live.has(u)));
        if (Object.keys(tops).length === Object.keys(typings.tops).length) return;
        const used = new Set(Object.values(tops).flat());
        typings = { files: Object.fromEntries(Object.entries(typings.files).filter(([p]) => used.has(p))), tops };
        await storageSet({ [PACKAGE_TYPINGS_KEY]: { ...typings, v: TYPINGS_FORMAT } });
    }));
}

// ---- typings ----

/** fetch (in the background) the typings of downloaded package URLs that have none yet */
function ensureTypings(tops: string[]): void {
    const due = (u: string) => !typings.tops[u] && !!finalUrl(state, u) && !typingsPending.has(u) && Date.now() - (typingsFailed.get(u)?.at ?? 0) > RETRY_MS;
    const todo = tops.filter(due);
    if (!todo.length) return;
    for (const u of todo) typingsPending.add(u);
    const end = beginBusy("packages:typings");
    typingsChain = typingsChain.then(async () => {
        let changed = false;
        for (const u of todo) {
            const t0 = Date.now();
            try {
                const files = await crawlTypings(u, typings.files);
                typings = { files: { ...typings.files, ...Object.fromEntries(files) }, tops: { ...typings.tops, [u]: [...files.keys()].sort() } };
                changed = true;
                typingsFailed.delete(u);
                logger("packages", { url: u }).debug(`typings for ${u}: ${files.size} file(s) — ${Date.now() - t0} ms`);
            } catch (e: any) {
                typingsFailed.set(u, { reason: String(e?.message ?? e), at: Date.now() });
                logger("packages", { url: u }).warn(`fetching the typings of ${u} failed: ${e?.message ?? e}`);
            }
        }
        if (changed) await storageSet({ [PACKAGE_TYPINGS_KEY]: { ...typings, v: TYPINGS_FORMAT } });
    }).finally(() => {
        for (const u of todo) typingsPending.delete(u);
        end();
    });
}

/** resolves once pending typings downloads are stored (tests) */
export function packageTypingsIdle(): Promise<void> {
    return typingsChain.then(() => {});
}

/** the stored typings (tests, folder sync reads storage directly) */
export function packageTypings(): StoredTypings {
    return typings;
}

const dirOf = (p: { name: string; version: string }) => `unpkg.com/${p.name}@${p.version}`;

/** a downloaded range URL (`<name>@%5E1.0.0/sub`) as the pinned version it resolved to */
function rangeTop(top: string): PackageUrl {
    const final = parsePackageUrl(finalUrl(state, top) ?? "");
    if (typeof final === "string") throw new Error(`${top} is not downloaded`);
    const sub = /^(?:@[^/]+\/)?[^/]+?(?:\/(.*))?$/.exec(top.slice(PACKAGE_ORIGIN.length))?.[1] ?? "";
    return { name: final.name, version: final.version, sub };
}

/** typings path → owning package (`unpkg.com/<name>@<version>/…`) */
function ownerOf(path: string): PackageUrl | undefined {
    const p = parsePackageUrl(`https://${path}`);
    return typeof p === "string" ? undefined : p;
}

/**
 * The declaration files a package URL needs (path → text), crawled from
 * its types entry: relative references, `/// <reference>`s and bare
 * type dependencies. Files already in `existing` are reused, not fetched.
 */
async function crawlTypings(top: string, existing: Record<string, string>): Promise<Map<string, string>> {
    const pinned = parsePackageUrl(top);
    const p = typeof pinned === "string" ? rangeTop(top) : pinned;
    const files = new Map<string, string>();
    const missing = new Set<string>();
    const pending = new Set<Promise<void>>();
    const deps = new Map<string, { version: string; types?: string }>();
    const depSubs = new Set<string>();
    let bytes = 0;
    let capped = false;
    const track = (fn: () => Promise<void>) => {
        const t = fn();
        pending.add(t);
        void t.finally(() => pending.delete(t));
    };
    const add = (path: string, text: string): boolean => {
        if (files.has(path)) return true;
        if (files.size >= MAX_TYPINGS_FILES || bytes + text.length > MAX_TYPINGS_BYTES) {
            capped = true;
            return false;
        }
        bytes += text.length;
        files.set(path, text);
        return true;
    };
    const decl = async (path: string): Promise<boolean> => {
        if (files.has(path)) return true;
        if (missing.has(path)) return false;
        let text = existing[path];
        if (text === undefined) {
            try {
                const r = await fetchText(`https://${path}`);
                if (r.url !== `https://${path}`) throw new HttpError("redirected", 404);
                text = r.text;
            } catch (e) {
                if (e instanceof HttpError && e.status === 404) {
                    missing.add(path);
                    return false;
                }
                throw e;
            }
        }
        if (files.has(path)) return true;
        if (!add(path, text)) return false;
        track(() => scan(path, text!));
        return true;
    };
    const firstDecl = async (paths: string[]): Promise<string | undefined> => {
        for (const c of paths) if (await decl(c)) return c;
        return undefined;
    };
    /** a package's own declarations for `sub` */
    const ownTypes = async (name: string, version: string, sub: string) =>
        firstDecl(typesCandidates(await packageJson(name, version), sub).map((c) => `${dirOf({ name, version })}/${normalizePath(c)}`));
    /** declarations for a package's `sub`: its own, else its `@types` package (same major, then latest) */
    const entryFor = async (name: string, version: string, sub: string): Promise<string | undefined> => {
        const own = await ownTypes(name, version, sub);
        if (own || name.startsWith("@types/")) return own;
        const tn = typesPackageName(name);
        for (const range of [version.split(".")[0], "latest"]) {
            try {
                const e = await ownTypes(tn, await resolveVersion(tn, range), sub);
                if (e) return e;
            } catch (e) {
                if (!(e instanceof HttpError && e.status === 404)) throw e;
            }
        }
        return undefined;
    };
    const pointer = (folder: string, fields: Record<string, string>, entry: string | undefined) =>
        add(`${folder}/package.json`, JSON.stringify({ ...fields, ...(entry ? { types: relativePath(folder, entry) } : {}) }, null, 2) + "\n");
    const sources = new Map<string, Promise<{ name: string; version: string }>>();
    /** the package (the dependency itself or its `@types`) and version a bare type dependency comes from */
    const sourceOf = (name: string, from: string) => {
        let s = sources.get(name);
        if (!s)
            sources.set(
                name,
                (s = (async () => {
                    // another package URL's crawl already chose one
                    const prior = existing[`node_modules/${name}/package.json`];
                    const types = prior ? JSON.parse(prior).types : undefined;
                    const o = typeof types === "string" ? ownerOf(normalizePath(`node_modules/${name}/${types}`)) : undefined;
                    if (o) return { name: o.name === typesPackageName(name) ? o.name : name, version: o.version };
                    const owner = ownerOf(from);
                    if (owner?.name === name) return { name, version: owner.version };
                    const pkg = owner ? await packageJson(owner.name, owner.version) : {};
                    let range = dependencyRange(pkg, name);
                    let src = name;
                    const tr = range === undefined ? dependencyRange(pkg, typesPackageName(name)) : undefined;
                    if (tr !== undefined) [range, src] = [tr, typesPackageName(name)];
                    return { name: src, version: await resolveVersion(src, range ?? "latest") };
                })())
            );
        return s;
    };
    const typeDep = async (spec: string, from: string) => {
        if (spec === "node" || isUrlSpec(spec) || isNodeBuiltin(spec) || depSubs.has(spec)) return;
        if (!("bare" in classifyNested(spec, PACKAGE_ORIGIN))) return;
        depSubs.add(spec);
        const { name, sub } = splitBare(spec);
        try {
            const src = await sourceOf(name, from);
            const e = src.name === name ? await entryFor(name, src.version, sub) : await ownTypes(src.name, src.version, sub);
            const dep = deps.get(name) ?? { version: src.version };
            deps.set(name, dep);
            if (!sub) dep.types = e;
            else if (e) pointer(`node_modules/${name}/${sub}`, {}, e);
        } catch (e) {
            // a dependency without (findable) typings: its imports stay unresolved
            if (!(e instanceof HttpError && e.status < 500)) throw e;
        }
    };
    const scan = async (path: string, text: string) => {
        const { specs, paths, types } = declarationRefs(text);
        const folder = path.slice(0, path.lastIndexOf("/"));
        const rel = async (spec: string) => firstDecl(declarationCandidates(normalizePath(`${folder}/${spec}`)));
        await Promise.all([
            ...specs.map((s) => (/^\.\.?(\/|$)/.test(s) ? rel(s) : typeDep(s, path))),
            ...paths.map((s) => rel(/^\.\.?\//.test(s) ? s : `./${s}`)),
            ...types.map((s) => typeDep(s, path)),
        ]);
    };

    const dir = dirOf(p);
    const entry = await entryFor(p.name, p.version, p.sub);
    while (pending.size) await Promise.all([...pending]);
    // the stub declares the URLs an import resolving to it can have: the requested one and the pinned one
    const stub = typingsStub(top, `${PACKAGE_ORIGIN}${p.name}@${p.version}${p.sub ? `/${p.sub}` : ""}`);
    if (!p.sub) {
        if (!entry) add(`${dir}/index.d.ts`, stub);
        pointer(dir, { name: p.name, version: p.version }, entry ?? `${dir}/index.d.ts`);
    } else if (!entry) add(`${dir}/${stubPath(p.sub)}`, stub);
    else if (!naturalDeclaration(p.sub).some((n) => `${dir}/${n}` === entry)) pointer(`${dir}/${p.sub}`, {}, entry);
    for (const [name, d] of deps) pointer(`node_modules/${name}`, { name, version: d.version }, d.types);
    // a range URL (a bundle's bare import) points at what its pinned version gives
    if (typeof pinned === "string") pointer(`unpkg.com/${top.slice(PACKAGE_ORIGIN.length)}`, {}, entry ?? `${dir}/${stubPath(p.sub)}`);
    if (capped) dlogLevel("packages", "warn", `the typings of ${top} were cut off at ${MAX_TYPINGS_FILES} files / 10 MB`);
    return files;
}

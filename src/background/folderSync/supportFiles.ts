/**
 * Generated editor support files for synced folders: `tsconfig.json`, root
 * `package.json`, ESLint config + plugin, the bundled `tangitweak` SDK, and
 * package + built-in `.d.ts` typings under `.tangitweak/types/`.
 *
 * Extracted from `folderSync.ts` so support-file scaffolding is isolated from
 * user-script synchronization.
 */
import { contentHash } from "../../shared/folderSync";
import { logger } from "../../shared/debugLog";
import {
    API_DTS_FILE,
    BUILTIN_TYPINGS_ROOT,
    ESLINT_CONFIG_FILE,
    ESLINT_PLUGIN_FILE,
    GENERATED_NOTE,
    OLD_TEST_PKG_ROOT,
    PACKAGE_JSON_FILE,
    SDK_BUILTIN_TYPINGS,
    SDK_ROOT,
    TSCONFIG_FILE,
    eslintConfigText,
    eslintPluginText,
    packageJsonText,
    tsconfigText,
} from "../../shared/generatedFiles";
import { PACKAGE_TYPINGS_KEY, TYPINGS_ROOT, type StoredTypings } from "../../shared/packageImports";
import { SCHEMA_FILE } from "../../shared/settingsJson";
import {
    SUPPORT_CONCURRENCY,
    baseName,
    ensureFileIn,
    filesFingerprint,
    folderExistsIn,
    makeDirLookup,
    parentDir,
    runPool,
} from "./fsAdapter";

export interface SupportFilesDeps {
    getDirHandle: () => any;
    readTextOrNull: (fileName: string) => Promise<string | null>;
    writeFile: (fileName: string, content: string, track?: boolean) => Promise<boolean>;
    removeFile: (fileName: string) => Promise<void>;
    storageLocal: () => chrome.storage.LocalStorageArea | null;
    signalWrite: () => void;
    getSdkHash: () => string | null;
    setSdkHash: (hash: string | null) => void;
    getTypingsHashes: () => Map<string, string> | null;
    setTypingsHashes: (hashes: Map<string, string> | null) => void;
    persistState: () => Promise<void>;
}

/** the SDK this build ships (lib/tangitweak-sdk.json), read once */
let sdkBundle: Promise<Record<string, string>> | null = null;
function sdkBundleFiles(): Promise<Record<string, string>> {
    if (typeof chrome === "undefined" || !chrome.runtime?.getURL) return Promise.resolve({});
    sdkBundle ??= Promise.resolve()
        .then(() => fetch(chrome.runtime.getURL("lib/tangitweak-sdk.json")))
        .then((r) => {
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            return r.json();
        })
        .catch((e: any) => {
            sdkBundle = null;
            logger("sync").warn(`Folder sync: could not read the SDK's files: ${e?.message || e}`);
            return {};
        });
    return sdkBundle;
}

/** the built-in modules' typings (lib/builtin-types.json), read once */
let builtinTypings: Promise<Record<string, string>> | null = null;
function builtinTypingFiles(): Promise<Record<string, string>> {
    builtinTypings ??= Promise.resolve()
        .then(() => fetch(chrome.runtime.getURL("lib/builtin-types.json")))
        .then((r) => {
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            return r.json();
        })
        .catch((e: any) => {
            builtinTypings = null;
            logger("sync").warn(`Folder sync: could not read the built-in modules' typings: ${e?.message || e}`);
            return {};
        });
    return builtinTypings;
}

/** the SDK and built-in typings files read so far (kept in memory), sized by Settings → Storage & memory */
export const loadedSupportFiles = (): Promise<Record<string, string>[]> =>
    Promise.all([sdkBundle, builtinTypings].filter((p): p is Promise<Record<string, string>> => p !== null));

export function createSupportFilesManager(deps: SupportFilesDeps) {
    /** write a TangiTweak-owned file unless it already has exactly this content */
    async function ensureFile(fileName: string, content: string): Promise<void> {
        const dirHandle = deps.getDirHandle();
        if (!dirHandle) return;
        try {
            const f = await (await dirHandle.getFileHandle(fileName)).getFile();
            if ((await f.text()) === content) return;
        } catch {
            // missing → write below
        }
        await deps.writeFile(fileName, content);
    }

    /** a file TangiTweak no longer writes (settings.schema.json, tt-api.d.ts): the one it wrote goes, a user's own stays */
    async function removeOldGeneratedFile(fileName: string): Promise<void> {
        const text = await deps.readTextOrNull(fileName);
        if (text?.includes(GENERATED_NOTE)) await deps.removeFile(fileName);
    }

    async function ensurePackageJsonFile(): Promise<void> {
        if (!deps.getDirHandle()) return;
        const raw = await deps.readTextOrNull(PACKAGE_JSON_FILE);
        let existing: Record<string, any> | undefined;
        if (raw && raw.trim()) {
            try {
                const parsed = JSON.parse(raw);
                if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                    logger("sync", { file: PACKAGE_JSON_FILE }).warn(`Folder sync: ${PACKAGE_JSON_FILE} on disk is not a JSON object — leaving it untouched`);
                    return;
                }
                existing = parsed;
            } catch {
                logger("sync", { file: PACKAGE_JSON_FILE }).warn(`Folder sync: ${PACKAGE_JSON_FILE} on disk has a JSON error — leaving it untouched until fixed`);
                return;
            }
        }
        const next = packageJsonText(existing);
        if (raw !== next) await deps.writeFile(PACKAGE_JSON_FILE, next);
    }

    /** scriptLint's rules as an ESLint plugin, for external editors */
    async function ensureEslintPlugin(): Promise<void> {
        try {
            const text = eslintPluginText();
            if ((await deps.readTextOrNull(ESLINT_PLUGIN_FILE)) !== text) await deps.writeFile(ESLINT_PLUGIN_FILE, text);
        } catch (e: any) {
            logger("sync", { file: ESLINT_PLUGIN_FILE }).warn(`Folder sync: could not write ${ESLINT_PLUGIN_FILE}: ${e?.message || e}`);
        }
    }

    /**
     * The SDK under SDK_ROOT, the same files as the npm package `tangitweak`
     * (its typings of the built-ins come from lib/builtin-types.json). The
     * `@tangitweak/test` harness that came before it goes.
     */
    async function ensureSdkFiles(): Promise<{ changed: boolean; summary: string }> {
        const dirHandle = deps.getDirHandle();
        if (!dirHandle) return { changed: false, summary: "none" };
        const t0 = Date.now();
        const files = Object.entries(await sdkBundleFiles());
        if (!files.length) return { changed: false, summary: "none" };
        for (const [p, text] of Object.entries(await builtinTypingFiles())) files.push([`${SDK_BUILTIN_TYPINGS}/${p}`, text]);
        const hash = filesFingerprint(files);
        if (deps.getSdkHash() === hash && (await folderExistsIn(SDK_ROOT, dirHandle))) return { changed: false, summary: "skipped" };
        const getDir = makeDirLookup(dirHandle);
        let allOk = true;
        await runPool(files, SUPPORT_CONCURRENCY, async ([p, text]) => {
            if (!(await ensureFileIn(getDir, `${SDK_ROOT}/${p}`, text, deps.signalWrite))) allOk = false;
        });
        try {
            await (await parentDir(OLD_TEST_PKG_ROOT, false, dirHandle)).removeEntry(baseName(OLD_TEST_PKG_ROOT), { recursive: true });
        } catch {
            // not there
        }
        const summary = `${files.length} checked ${Date.now() - t0} ms`;
        if (!allOk) return { changed: false, summary };
        deps.setSdkHash(hash);
        return { changed: true, summary };
    }

    /**
     * The package imports' typings under .tangitweak/types/ (the tsconfig maps
     * package URLs there), as stored, and the built-ins' (valtio, React) under
     * .tangitweak/types/builtin/; package typings no script needs any more go.
     */
    async function ensurePackageTypingsFiles(): Promise<{ changed: boolean; summary: string }> {
        const dirHandle = deps.getDirHandle();
        const area = deps.storageLocal();
        if (!dirHandle || !area) return { changed: false, summary: "none" };
        const t0 = Date.now();
        const stored: StoredTypings | undefined = (await new Promise<any>((r) => area.get(PACKAGE_TYPINGS_KEY, r)))?.[PACKAGE_TYPINGS_KEY];
        const want = new Map(Object.entries(stored?.files ?? {}).map(([p, text]) => [`${TYPINGS_ROOT}/${p}`, text]));
        for (const [p, text] of Object.entries(await builtinTypingFiles())) want.set(`${BUILTIN_TYPINGS_ROOT}/${p}`, text);
        const wantHashes = new Map<string, string>();
        for (const [path, text] of want) wantHashes.set(path, contentHash(text));
        let prev = deps.getTypingsHashes();
        if (prev && prev.size > 0 && !(await folderExistsIn(TYPINGS_ROOT, dirHandle))) {
            deps.setTypingsHashes(null);
            prev = null;
        }
        const toWrite = [...want].filter(([path]) => prev?.get(path) !== wantHashes.get(path));
        const hasRemoved = prev === null || [...prev.keys()].some((path) => !want.has(path));
        if (prev !== null && !toWrite.length && !hasRemoved) return { changed: false, summary: "skipped" };
        const next = new Map(prev ?? []);
        let allOk = true;
        let pruned = 0;
        try {
            if (toWrite.length) {
                const getDir = makeDirLookup(dirHandle);
                await runPool(toWrite, SUPPORT_CONCURRENCY, async ([path, text]) => {
                    if (await ensureFileIn(getDir, path, text, deps.signalWrite)) next.set(path, wantHashes.get(path)!);
                    else allOk = false;
                });
            }
            if (hasRemoved) {
                let root: any;
                try {
                    root = await parentDir(`${TYPINGS_ROOT}/x`, false, dirHandle);
                } catch {
                    const summary = `${toWrite.length} checked, 0 pruned ${Date.now() - t0} ms`;
                    if (allOk) {
                        for (const p of [...next.keys()]) if (!want.has(p)) next.delete(p);
                        deps.setTypingsHashes(next);
                        return { changed: true, summary };
                    }
                    return { changed: false, summary };
                }
                const prune = async (dir: any, prefix: string): Promise<boolean> => {
                    const entries: any[] = [];
                    for await (const e of dir.values()) entries.push(e);
                    let kept = false;
                    await runPool(entries, SUPPORT_CONCURRENCY, async (e) => {
                        const path = prefix + e.name;
                        if (e.kind === "directory" ? await prune(await dir.getDirectoryHandle(e.name), path + "/") : want.has(path)) kept = true;
                        else {
                            await dir.removeEntry(e.name, e.kind === "directory" ? { recursive: true } : undefined);
                            next.delete(path);
                            pruned++;
                            deps.signalWrite();
                        }
                    });
                    return kept;
                };
                if (!(await prune(root, `${TYPINGS_ROOT}/`))) {
                    const owner = await parentDir(TYPINGS_ROOT, false, dirHandle);
                    await owner.removeEntry(baseName(TYPINGS_ROOT), { recursive: true });
                    if (owner !== dirHandle && (await owner.values().next()).done) {
                        await (await parentDir(TYPINGS_ROOT.slice(0, TYPINGS_ROOT.lastIndexOf("/")), false, dirHandle)).removeEntry(owner.name);
                    }
                }
                for (const p of [...next.keys()]) if (!want.has(p)) next.delete(p);
            }
            const summary = `${toWrite.length} checked, ${pruned} pruned ${Date.now() - t0} ms`;
            if (!allOk) return { changed: false, summary };
            deps.setTypingsHashes(next);
            return { changed: true, summary };
        } catch (e: any) {
            logger("sync").warn(`Folder sync: could not update the package typings in ${TYPINGS_ROOT}/: ${e?.message || e}`);
            return { changed: false, summary: "failed" };
        }
    }

    /**
     * tsconfig + the SDK (with the API typings) for VS Code, refreshed on every
     * start — so an extension update (new APIs) reaches an already-synced folder.
     */
    async function ensureSupportFiles(): Promise<string> {
        await Promise.all([
            ensureFile(TSCONFIG_FILE, tsconfigText()),
            ensurePackageJsonFile(),
            ensureFile(ESLINT_CONFIG_FILE, eslintConfigText()),
            ensureEslintPlugin(),
            removeOldGeneratedFile(SCHEMA_FILE),
            removeOldGeneratedFile(API_DTS_FILE),
        ]);
        const sdk = await ensureSdkFiles();
        const typings = await ensurePackageTypingsFiles();
        if (sdk.changed || typings.changed) await deps.persistState();
        return `sdk ${sdk.summary}, typings ${typings.summary}`;
    }

    return { ensureSupportFiles, ensurePackageTypingsFiles };
}

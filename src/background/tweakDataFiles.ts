/**
 * Tweak data folders ⇄ storage (shared/tweakData.ts). The files are
 * rendered from storage, never stored: each bundle's entry owns its
 * folder's settings.json (enable switch, layer setting, non-default params) and one
 * stores/<id>.json per persisted global store, except `{ sync: false }` ones
 * (kept in this browser). A file edited in the Editor or on disk applies only
 * when all of it is valid.
 */
import { listDataFiles, listFolders, listScripts, loadAllParamValues, loadScriptLayers, onScriptsChanged, setEnabled, setParamValue, setScriptLayer, type Script } from "./engine/scriptStore";
import { storeOwner } from "./engine/stores";
import { StoreRefusedError } from "./engine/storeOwner";
import { localRead } from "./engine/dataFiles";
import { bundleOf, dataReader, entryName } from "../shared/tweakBundle";
import { STORE_ID } from "../shared/tweakApi";
import {
    DATA_FOLDER_KEY,
    dataFileTarget,
    dataFolderName,
    dataFolderProblem,
    parseStoreFile,
    planTweakSettings,
    renderStoreFile,
    renderTweakSettings,
    storeFilePath,
    tweakSettingsPath,
    withScriptSwitch,
} from "../shared/tweakData";

/** a bundle whose entry owns a data folder */
export interface TweakTarget {
    /** the bundle's folder, with a trailing "/" */
    root: string;
    script: Script;
}

let cachedTargets: TweakTarget[] | null = null;
let pendingTargets: Promise<TweakTarget[]> | null = null;

/** Clear the cached bundle-entry list (called automatically on script/data-file changes). */
export function invalidateTweakTargets(): void {
    cachedTargets = null;
    pendingTargets = null;
}
onScriptsChanged((switches) => {
    if (!switches || !cachedTargets) return invalidateTweakTargets();
    cachedTargets = cachedTargets.map((t) => ({ root: t.root, script: withScriptSwitch(t.script, switches) }));
});

/** the bundles' entries, by bundle folder (cached until scripts or data files change) */
export async function tweakTargets(): Promise<TweakTarget[]> {
    if (cachedTargets) return cachedTargets;
    if (pendingTargets) return pendingTargets;
    const p = (async () => {
        const [scripts, dataFiles] = await Promise.all([listScripts(), listDataFiles()]);
        const read = dataReader(dataFiles);
        const names = new Set(scripts.map((s) => s.meta.name));
        const out: TweakTarget[] = [];
        for (const s of scripts) {
            const b = bundleOf(s.meta.name, read);
            if (b && entryName(b, (n) => names.has(n)) === s.meta.name) out.push({ root: b.root, script: s });
        }
        return out;
    })();
    pendingTargets = p;
    try {
        const res = await p;
        // Only pin if nothing invalidated while we were reading storage
        if (pendingTargets === p) cachedTargets = res;
        return res;
    } finally {
        if (pendingTargets === p) pendingTargets = null;
    }
}

export async function getDataFolder(): Promise<string> {
    // where every tweak's data files are: a failed read must not mean the default folder
    const d = await localRead([DATA_FOLDER_KEY]);
    return dataFolderName(d[DATA_FOLDER_KEY]);
}

/** rename every bundle's data folder (Folder Sync moves them on disk); refused when a bundle has files at the new name */
export async function setDataFolder(name: unknown): Promise<{ error?: string }> {
    const problem = dataFolderProblem(name);
    if (problem) return { error: problem };
    const df = name as string;
    if (df === (await getDataFolder())) return {};
    const [targets, scripts, dataFiles, folders] = await Promise.all([tweakTargets(), listScripts(), listDataFiles(), listFolders()]);
    const paths = [...scripts.map((s) => s.meta.name), ...dataFiles.map((d) => d.path), ...folders].map((p) => p.toLowerCase());
    for (const t of targets) {
        const at = `${t.root}${df}`.toLowerCase();
        if (paths.some((p) => p === at || p.startsWith(at + "/"))) return { error: `${t.root}${df} already exists — pick another name` };
    }
    await new Promise<void>((r) => chrome.storage.local.set({ [DATA_FOLDER_KEY]: df }, () => r()));
    return {};
}

/** a data folder file: `path` in full; `root` the tweak's folder; `scriptId` its entry's */
export interface TweakDataFile {
    path: string;
    text: string;
    root: string;
    scriptId: string;
}

/** The canonical settings files, without reading any persisted stores. */
export async function tweakSettingsFiles(only?: TweakTarget[]): Promise<{ files: TweakDataFile[]; dataFolder: string }> {
    const [df, targets, values, layers] = await Promise.all([getDataFolder(), only ? Promise.resolve(only) : tweakTargets(), loadAllParamValues(), loadScriptLayers()]);
    const files = targets.map(({ root, script }) => ({
        root,
        scriptId: script.id,
        path: tweakSettingsPath(root, df),
        text: renderTweakSettings(script.enabled, script.paramDefs, values[script.id], layers[script.id]),
    }));
    return { files, dataFolder: df };
}

/** each bundle's data folder files */
export async function tweakDataFiles(only?: TweakTarget[]): Promise<TweakDataFile[]> {
    const { files: settings, dataFolder } = await tweakSettingsFiles(only);
    const persisted = settings.length ? await storeOwner.exportPersisted(settings.map(({ scriptId }) => ({ id: scriptId, name: scriptId }))) : {};
    const out: TweakDataFile[] = [];
    for (const file of settings) {
        out.push(file);
        const { root, scriptId } = file;
        const stores = persisted[scriptId] ?? {};
        for (const id of Object.keys(stores).sort()) if (STORE_ID.test(id)) out.push({ root, scriptId, path: storeFilePath(root, dataFolder, id), text: renderStoreFile(stores[id] as Record<string, any>) });
    }
    return out;
}

/** a data folder file without its text: what the Editor's Explorer lists */
export type TweakDataEntry = Omit<TweakDataFile, "text">;

/** the files {@link tweakDataFiles} has, without rendering them (the stores aren't copied) */
export async function listTweakDataFiles(): Promise<TweakDataEntry[]> {
    const [df, targets] = await Promise.all([getDataFolder(), tweakTargets()]);
    const names = targets.length ? await storeOwner.persistedNames(targets.map(({ script }) => script.id)) : {};
    const out: TweakDataEntry[] = [];
    for (const { root, script } of targets) {
        out.push({ root, scriptId: script.id, path: tweakSettingsPath(root, df) });
        for (const id of [...(names[script.id] ?? [])].sort()) if (STORE_ID.test(id)) out.push({ root, scriptId: script.id, path: storeFilePath(root, df, id) });
    }
    return out;
}

/** these files' texts (null: there's no such file), rendering only the tweaks they're in */
export async function readTweakDataFiles(paths: readonly string[]): Promise<{ path: string; text: string | null }[]> {
    const [df, targets] = await Promise.all([getDataFolder(), tweakTargets()]);
    const wanted = new Set(paths);
    const roots = new Set(paths.map((p) => dataFileTarget(p, df, targets.map((t) => t.root))?.root));
    const only = targets.filter((t) => roots.has(t.root));
    const files = only.length ? await tweakDataFiles(only) : [];
    const texts = new Map(files.filter((f) => wanted.has(f.path)).map((f) => [f.path, f.text]));
    return paths.map((path) => ({ path, text: texts.get(path) ?? null }));
}

/** `path` is the file a `{ sync: false }` store would have: Folder Sync neither applies nor removes it (another browser's, or from before) */
export async function isLocalStoreFile(path: string): Promise<boolean> {
    const [df, targets] = await Promise.all([getDataFolder(), tweakTargets()]);
    const where = dataFileTarget(path, df, targets.map((t) => t.root));
    if (!where || !("store" in where)) return false;
    const target = targets.find((t) => t.root === where.root);
    return !!target && storeOwner.isLocal(target.script.id, where.store);
}

/**
 * Apply a data folder file's text (null: it was deleted — the setting or
 * store goes back to its default). Nothing applies when it's invalid: that
 * answers `{ error }`. Storage that can't be read or written throws (the
 * file isn't wrong, and applying it again later works).
 */
export async function applyTweakDataFile(path: string, text: string | null): Promise<{ error?: string }> {
    const [df, targets] = await Promise.all([getDataFolder(), tweakTargets()]);
    const where = dataFileTarget(path, df, targets.map((t) => t.root));
    const target = where && targets.find((t) => t.root === where.root);
    if (!where || !target) return { error: `${path} isn't in a tweak's ${df} folder` };
    if ("error" in where) return { error: where.error };
    const { script } = target;
    const invalid = (e: any) => ({ error: String(e?.message ?? e).split("\n")[0] });
    if ("settings" in where) {
        const [layers, values] = await Promise.all([loadScriptLayers(), loadAllParamValues()]);
        let plan: ReturnType<typeof planTweakSettings>;
        try {
            plan = planTweakSettings(text ?? "{}", { enabled: script.enabled, layer: layers[script.id], defs: script.paramDefs, values: values[script.id] });
        } catch (e) {
            return invalid(e);
        }
        for (const [k, v] of Object.entries(plan.params)) await setParamValue(script.id, k, v);
        if (plan.layer !== undefined) await setScriptLayer(script.id, plan.layer ?? undefined);
        if (plan.enabled !== undefined) await setEnabled(script.id, plan.enabled);
        return {};
    }
    if (text === null) {
        await storeOwner.deleteStore(script.id, where.store);
        return {};
    }
    let data: Record<string, any>;
    try {
        data = parseStoreFile(text);
    } catch (e) {
        return invalid(e);
    }
    try {
        await storeOwner.replace(script.id, where.store, data);
    } catch (e) {
        if (e instanceof StoreRefusedError) return invalid(e);
        throw e;
    }
    return {};
}

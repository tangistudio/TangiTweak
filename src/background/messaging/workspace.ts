/**
 * The Editor's and popup's requests about the workspace: the scripts (with
 * what the UI shows next to each), data files and folders, and changes to
 * them. Saves of an open file check `base` (the text the Editor loaded) in
 * the store's write queue: a copy that moved on since is a conflict.
 */
import { analyzeScripts, type Analyzed } from "../compileHost";
import { importFiles } from "../engine/importFiles";
import { getScriptErrors, getScriptRouteWarnings, getScriptRuleErrors, getScriptStoreWarnings, getScriptTypeErrors } from "../engine/logs";
import { listPackages } from "../engine/packages";
import {
    createFolder,
    deleteDataFile,
    deleteFolder,
    deleteScript,
    listDataFiles,
    listFolders,
    listScripts,
    loadAllParamValues,
    newId,
    renameFolder,
    saveDataFile,
    saveDataFileChecked,
    saveScriptChecked,
    setEnabled,
} from "../engine/scriptStore";
import { resolveWorkspaceIcons } from "../../shared/packageModel";
import { scriptRoles } from "../../shared/tweakBundle";
import type { Route } from "./router";

/** the scripts as the Editor and popup list them: role, icon, params, and their problems */
async function listScriptsForUi(): Promise<unknown[]> {
    const scripts = await listScripts();
    // scripts saved before params existed have no stored paramDefs: compiled on
    // the fly so the UI can offer ⚙ (with every script: imported param definitions resolve)
    const missing = scripts.some((s) => s.paramDefs === undefined);
    const analyzed = missing ? await analyzeScripts(scripts.map((s) => ({ id: s.id, name: s.meta.name, code: s.code, updatedAt: s.updatedAt })), await loadAllParamValues()) : new Map<string, Analyzed>();
    const [errors, typeErrors, ruleErrors, routeWarnings, storeWarnings, dataFiles, installedPkgs] = await Promise.all([
        getScriptErrors(),
        getScriptTypeErrors(),
        getScriptRuleErrors(),
        getScriptRouteWarnings(),
        getScriptStoreWarnings(),
        listDataFiles(),
        listPackages(),
    ]);
    const roles = scriptRoles(scripts, dataFiles);
    const { scriptIcons } = resolveWorkspaceIcons(scripts, dataFiles, installedPkgs);
    return scripts.map((s) => {
        const iconUrl = scriptIcons.get(s.id);
        return {
            ...s,
            ...roles.get(s.id)!,
            ...(iconUrl ? { iconUrl } : {}),
            paramDefs: s.paramDefs === undefined ? analyzed.get(s.id)?.paramDefs || {} : s.paramDefs,
            runtimeError: errors.get(s.id) ?? null,
            typeErrors: typeErrors.get(s.id) ?? [],
            ruleErrors: ruleErrors.get(s.id) ?? [],
            routeWarnings: routeWarnings.get(s.id) ?? [],
            storeWarnings: storeWarnings.get(s.id) ?? [],
        };
    });
}

/** `base` when the message has one for a stored file (a new one has nothing to conflict with) */
const baseOf = (msg: any): string | undefined => (typeof msg.base === "string" && msg.id ? msg.base : undefined);

export const workspaceRoutes: Record<string, Route> = {
    listScripts: () => listScriptsForUi(),
    saveScript: (msg) => saveScriptChecked({ id: msg.id || newId(), code: msg.code, name: msg.name, enabled: msg.enabled }, baseOf(msg)),
    deleteScript: (msg) => deleteScript(msg.id),
    setEnabled: (msg) => setEnabled(msg.id, msg.enabled),
    // data files and folders (the Explorer); changes notify like script changes (chrome.storage resDataFiles / resFolders)
    listDataFiles: () => listDataFiles(),
    listFolders: () => listFolders(),
    saveDataFile: (msg) => saveDataFileChecked({ id: msg.id, path: msg.path, text: msg.text }, baseOf(msg)),
    renameDataFile: (msg) => saveDataFile({ id: msg.id, path: msg.path }),
    deleteDataFile: (msg) => deleteDataFile(msg.id),
    createFolder: (msg) => createFolder(msg.path),
    renameFolder: (msg) => renameFolder(msg.from, msg.to),
    deleteFolder: (msg) => deleteFolder(msg.path),
    // the Editor's Import…: everything picked, as one change
    importFiles: (msg) => importFiles(msg.files),
};

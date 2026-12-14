import type { PanelTab } from "../state/layout";
import type { Problem } from "../problems";
import type { TreeRow } from "../explorerTree";
import type { NewKind } from "../state/explorer";
import type { LaunchMode } from "../bundle";
import type { QuickOpenItem } from "../quickOpen";
import type { SampleScript } from "../samples";

/**
 * Editor commands the components call; editor.ts fills them in at startup
 * (components can't import editor.ts, which imports them).
 */
export const actions = {
    showPanelTab(_which: PanelTab): void {},
    setPanelHidden(_hidden: boolean): void {},
    setSidebarHidden(_hidden: boolean): void {},
    /** clear the Log and the Network recording */
    clearPanel(): void {},
    runDiagnostics(): void {},
    openProblem(_id: string, _p: Problem): void {},
    /** dismiss a script's runtime error */
    dismissError(_id: string): void {},
    focusEditor(): void {},
    /** status-bar message (`cls`: "error") */
    status(_text: string, _cls?: string): void {},
    // ---- the Code view's toolbar ----
    save(): void {},
    /** turn the open script on / off */
    toggleEnabled(): void {},
    /** reconnects a saved folder, else opens Settings → Synced folder */
    folderSyncButton(): void {},
    /** ↗: open the file in VS Code (or the custom editor) */
    openInEditor(): void {},
    // ---- explorer ----
    /** open a file (`pin`: in a tab that stays, not the preview tab) */
    select(_id: string, _pin?: boolean): void {},
    // ---- the Code view's tabs ----
    /** close these tabs (asks before dropping unsaved changes) */
    closeTabs(_ids: string[]): void {},
    /** keep a preview tab open */
    pinTab(_id: string): void {},
    /** asks, then deletes */
    deleteRows(_rows: TreeRow[]): void {},
    /** Export Package…: download a tweak's package.json (path) and what it brings, as a .zip */
    exportPackage(_start: string): void {},
    /** rename / move rows */
    moveRows(_plan: { item: TreeRow; to: string }[]): Promise<void> {
        return Promise.resolve();
    },
    /** why `path` can't be the new path of a `kind` item (other than `selfId`), or "" */
    itemPathProblem(_kind: NewKind, _path: string, _selfId?: string): string {
        return "";
    },
    createItem(_kind: NewKind, _path: string): void {},
    /** shows the explorer, then the inline name input */
    startCreate(_kind: NewKind, _folder?: string): void {},
    setScriptEnabled(_id: string, _enabled: boolean): void {},
    /** delete a tweak's data folder file (asks): its setting or store goes back to the defaults */
    resetTweakData(_path: string): void {},
    // ---- dialogs ----
    /** ⌘P's list: settings.json, the scripts, the data files, the tweaks' data folder files */
    quickOpenItems(): QuickOpenItem[] {
        return [];
    },
    /** a ⌘P pick: open it and focus the editor */
    openQuick(_id: string): void {},
    /** add a sample as a new (enabled) script and open it; resolves with its id */
    addSample(_sample: SampleScript): Promise<string> {
        return Promise.resolve("");
    },
    /** add a sample, wait until it runs, then open its page (`url`) in a new tab */
    trySample(_sample: SampleScript, _url: string | null): Promise<void> {
        return Promise.resolve();
    },
    /** back from the welcome page to the scripts */
    closeWelcome(): void {},
    // ---- settings ----
    /** Settings → Choose / Change Folder… (or Reconnect) */
    folderButton(): void {},
    /** Settings → Disconnect: stop syncing the folder */
    folderDisconnect(): void {},
    /** Settings → Cancel: stop a just-picked folder's first sync */
    folderCancel(): void {},
    setVscodePath(_path: string): void {},
    setLaunchMode(_mode: LaunchMode): void {},
    setEditorUrl(_url: string): void {},
    setMonacoVerbose(_on: boolean): void {},
    /** rename every tweak's data folder; resolves with why it can't, else "" */
    setDataFolder(_name: string): Promise<string> {
        return Promise.resolve("");
    },
    /** pick what to export, then download the zip */
    exportBundle(): void {},
    /** pick a zip / script file, then what of it to import */
    importBundle(): void {},
};

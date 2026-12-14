/**
 * Background-side scripts-folder sync — the ONLY code that touches the
 * folder. Owns the directory handle and the polling loop (the background
 * never gets timer-throttled, so external edits apply immediately).
 *
 * Model:
 *  - storage is the source of truth for scripts; `owned` records, per
 *    script id, the file it owns and the hash of the content both sides
 *    last agreed on (the merge base).
 *  - storage → disk: every store change (manager save/rename/delete,
 *    import, popup, folder) schedules reconcileToDisk(), which writes,
 *    renames and deletes files to match.
 *  - disk → storage: the poller diffs file signatures against `known`;
 *    every write of ours records the resulting signature in `known`, so
 *    our own writes are never mistaken for external edits.
 *  - a file that vanished is renamed (not deleted + created) only when a
 *    new file carries its exact last-synced content.
 *  - everything runs one-at-a-time through `serial()`: a poll never
 *    interleaves with a write.
 *  - when both sides changed, the newer one wins and the other copy is kept
 *    in .tangitweak-backup/ (nothing is silently lost).
 *  - the folder is scanned recursively: subfolders are Folders, `.ts` files
 *    scripts (named by their path), `.json`/`.svg` files data files (`ownedData`
 *    is their `owned`). Dot-entries, node_modules and tooling config JSON
 *    are skipped. `known` keys are relative paths; a folder's ends in "/".
 *  - each tweak's data folder (shared/tweakData.ts) mirrors its settings
 *    and saved stores: `dataSigs` tracks those files apart from `known`,
 *    and the scan skips the folder.
 */
import { computeEvents, contentHash, describeHandle, loadSavedHandle, clearSavedHandle, saveHandle, type FileSig, type FolderSyncStatus } from "../shared/folderSync";
import {
    saveScript, saveScriptsBatch, holdingChanges, deleteScript, newId, listScripts, onScriptsChanged, type Script,
    listDataFiles, saveDataFile, deleteDataFile, newDataFileId, listFolders, createFolder, deleteFolder,
} from "./engine/scriptStore";
import { progressReporter, type ProgressReporter } from "./engine/progress";
import { beginBusy, whileBusy } from "./engine/busy";
import { localRead, type DataFile } from "./engine/dataFiles";
import { getSettingsText, applySettingsText, settingsTextParses } from "./settingsFile";
import { applyTweakDataFile, getDataFolder, invalidateTweakTargets, isLocalStoreFile, tweakDataFiles, tweakSettingsFiles, tweakTargets, type TweakDataFile, type TweakTarget } from "./tweakDataFiles";
import { perf } from "./perfMonitor";
import { sandboxLink } from "./sandboxLink";
import { DATA_FOLDER_KEY, STORES_DIR, TWEAK_SETTINGS_FILE, withSettingsSwitch, type ScriptSwitches } from "../shared/tweakData";
import { storeOwner } from "./engine/stores";
import { jsonEqual } from "../shared/storeOps";
import { SETTINGS_FILE, touchesSettings } from "../shared/settingsJson";
import { broadcastToUi } from "./engine/logs";
import { logger, type LogTags } from "../shared/debugLog";
import { imageDataUrlToBytes, isImageDataPath } from "../shared/scriptImports";
import { ancestorFolders, isInFolder } from "../shared/folders";
import { PACKAGE_TYPINGS_KEY } from "../shared/packageImports";
import {
    BACKUP_DIR,
    FOLDER_SIG,
    SCAN_CONCURRENCY,
    SUPPORT_CONCURRENCY,
    backupFileIn,
    baseName,
    canonicalFileName,
    createEchoTracker,
    displayNameFromFile,
    fileHandleAt as fsFileHandleAt,
    folderExistsIn,
    isDataFile,
    isMissing,
    isScriptFile,
    isSyncedFile,
    parentDir as fsParentDir,
    readDiskContent as fsReadDiskContent,
    runPool,
    sameSig,
    scanFolderTree,
    statFileIn,
    type Owned,
} from "./folderSync/fsAdapter";
import {
    classifyThreeWay,
    findCaseClash,
    findDataOwner,
    findScriptOwner,
    isIgnoredObserverPath,
    planObserverBatch,
    type FsChangeRecord,
} from "./folderSync/reconcilePlanner";
import { createSupportFilesManager } from "./folderSync/supportFiles";
import { STORAGE_KEYS } from "./storageRegistry";

export { BACKUP_DIR };

const POLL_MS = 1000;
const IDLE_POLL_MS = 10_000;
const IDLE_AFTER_POLLS = 10;
const OBSERVER_DEBOUNCE_MS = 120;
const POLL_SETTLE_MS = 120;
const POLL_SETTLE_MAX = 3;

let dirHandle: any = null;
/** script files, data files and folders as last seen on disk (or as we just wrote them) */
let known = new Map<string, FileSig>();
/** script id → the file it owns + merge base */
let owned = new Map<string, Owned>();
/** data file id → the file it owns + merge base */
let ownedData = new Map<string, Owned>();
/** fingerprint of the SDK tree last synced under SDK_ROOT */
let sdkHash: string | null = null;
/** path → contentHash last synced under TYPINGS_ROOT (null before first sync) */
let typingsHashes: Map<string, string> | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let quietPolls = 0;
let displayPath = "";
let settingsHooked = false;
/** each tweak's data folder name (the "Tweak data folder" setting) */
let dataFolder = ".tweak";

// ---- one operation at a time ----
let chain: Promise<unknown> = Promise.resolve();
/** numbers each serial() operation; its log lines carry op=sync#N */
let opSeq = 0;
let opTag: string | undefined;
const syncLog = (tags: LogTags = {}) => logger("sync", { op: opTag, ...tags });
/** run `fn` after every queued sync operation; never await serial() from inside one */
function serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = chain.then(async () => {
        opTag = `sync#${++opSeq}`;
        try {
            return await fn();
        } finally {
            opTag = undefined;
        }
    });
    chain = p.catch(() => {});
    return p;
}

// What the folder link is doing right now, for the Editor's sync button.
type SyncActivity = FolderSyncStatus["activity"];
let activity: SyncActivity = "idle";
let activityTimer: ReturnType<typeof setTimeout> | null = null;
let paused = false;
const statusListeners = new Set<(status: FolderSyncStatus) => void>();

export function onStatusChange(fn: (status: FolderSyncStatus) => void): () => void {
    statusListeners.add(fn);
    return () => void statusListeners.delete(fn);
}

function broadcastStatus(): void {
    const status = getStatus();
    for (const fn of statusListeners) fn(status);
    broadcastToUi({ type: "sync", status });
}

/** Flag a write to (sending) or a pull from (receiving) the folder; falls back to idle shortly after. */
function signal(kind: Exclude<SyncActivity, "idle">): void {
    if (!dirHandle) return;
    if (activityTimer) clearTimeout(activityTimer);
    activityTimer = setTimeout(() => {
        activityTimer = null;
        activity = "idle";
        broadcastStatus();
    }, 800);
    if (activity === kind) return;
    activity = kind;
    broadcastStatus();
}

/**
 * What our folder writes count as. A change made in the extension is sent;
 * the follow-up writes of applying a change read from the folder (its
 * settings.json section, the schema, a canonical file name) are part of
 * receiving it — they must not show as an upload of that same change.
 * Only set inside serial() operations, so it can't leak into another one.
 */
let writeKind: Exclude<SyncActivity, "idle"> = "sending";
async function writingAs<T>(kind: Exclude<SyncActivity, "idle">, fn: () => Promise<T>): Promise<T> {
    const prev = writeKind;
    writeKind = kind;
    try {
        return await fn();
    } finally {
        writeKind = prev;
    }
}

// ---- Settings → Cancel: stop a just-picked folder's first sync ----
/** the pick being synced (its preview or fresh start), aborted by Cancel; and the last pick cancelled */
let running: { token: string; ctl: AbortController } | null = null;
let cancelledPick = "";

const cancelError = () => new DOMException("folder sync cancelled", "AbortError");

/** The manager cancelled pick `token`: its preview or first sync stops right away (a compile is abandoned). */
export function cancelPick(token: string): void {
    cancelledPick = token;
    if (running?.token === token) running.ctl.abort(cancelError());
}

/** Throw AbortError when the running pick was cancelled. Called between steps. */
function checkCancel(): void {
    running?.ctl.signal.throwIfAborted();
}

async function asPick<T>(token: string | undefined, fn: () => Promise<T>): Promise<T> {
    running = token ? { token, ctl: new AbortController() } : null;
    if (token && token === cancelledPick) running!.ctl.abort(cancelError());
    try {
        checkCancel();
        return await fn();
    } finally {
        running = null;
    }
}

async function refreshKnown(): Promise<void> {
    known = await scanFolder();
    await persistState();
}

// ---- persisted sync state ----
// The MV3 service worker can be stopped at any time (idle reaping, browser
// sleep, extension update). Without a persisted snapshot a restarted worker
// would rebuild `known` from the CURRENT folder and silently absorb every
// file added/changed/removed while it was down; without `owned` it would
// lose the merge base and couldn't tell which side changed.
const KNOWN_KEY = STORAGE_KEYS.FOLDER_SYNC_KNOWN;
const DATA_SIGS_KEY = STORAGE_KEYS.FOLDER_SYNC_DATA_SIGS;

function storageLocal(): chrome.storage.LocalStorageArea | null {
    return typeof chrome !== "undefined" && chrome.storage?.local ? chrome.storage.local : null;
}

async function saveSyncState(items: Record<string, unknown>): Promise<void> {
    const area = storageLocal();
    if (area) await new Promise<void>((r) => area.set(items, () => r()));
}

async function persistState(): Promise<void> {
    const state = {
        files: Object.fromEntries(known),
        owned: Object.fromEntries(owned),
        ownedData: Object.fromEntries(ownedData),
        settingsSig,
        sdkHash,
        typingsHashes: typingsHashes ? Object.fromEntries(typingsHashes) : null,
    };
    await saveSyncState({ [KNOWN_KEY]: state, [DATA_SIGS_KEY]: Object.fromEntries(dataSigs) });
}

async function loadPersistedState(): Promise<{
    files: Map<string, FileSig>;
    owned: Map<string, Owned>;
    ownedData: Map<string, Owned>;
    settingsSig: FileSig | null;
    dataSigs: Map<string, FileSig>;
    sdkHash: string | null;
    typingsHashes: Map<string, string> | null;
} | null> {
    const area = storageLocal();
    if (!area) return null;
    // without it a resume has no merge base: a failed read must stop the resume, not start over
    const obj: any = await localRead([KNOWN_KEY, DATA_SIGS_KEY]);
    const st = obj?.[KNOWN_KEY];
    if (!st || typeof st !== "object") return null;
    const files = st.files && typeof st.files === "object" ? st.files : {};
    const savedDataSigs = obj[DATA_SIGS_KEY] ?? st.dataSigs; // older profiles kept these in the full inventory
    const sig = st.settingsSig && typeof st.settingsSig === "object" && typeof st.settingsSig.lastModified === "number" && typeof st.settingsSig.size === "number" ? (st.settingsSig as FileSig) : null;
    return {
        files: new Map(Object.entries(files) as [string, FileSig][]),
        owned: new Map(Object.entries(st.owned && typeof st.owned === "object" ? st.owned : {}) as [string, Owned][]),
        ownedData: new Map(Object.entries(st.ownedData && typeof st.ownedData === "object" ? st.ownedData : {}) as [string, Owned][]),
        settingsSig: sig,
        dataSigs: new Map(Object.entries(savedDataSigs && typeof savedDataSigs === "object" ? savedDataSigs : {}) as [string, FileSig][]),
        sdkHash: typeof st.sdkHash === "string" ? st.sdkHash : null,
        typingsHashes: st.typingsHashes && typeof st.typingsHashes === "object" ? new Map(Object.entries(st.typingsHashes) as [string, string][]) : null,
    };
}

async function clearPersistedState(): Promise<void> {
    const area = storageLocal();
    if (!area?.remove) return;
    await new Promise<void>((r) => area.remove([KNOWN_KEY, DATA_SIGS_KEY], () => r()));
}

/**
 * List script files (every .ts file; .d.ts files are ignored), data files
 * (.json, except tooling config) and folders (key ending in "/"), by path,
 * recursively. Dot-entries and node_modules are skipped.
 */
async function scanFolder(handle: any = dirHandle, prefix = "", seen = new Map<string, FileSig>(), progress?: ProgressReporter): Promise<Map<string, FileSig>> {
    return scanFolderTree(handle, { dataFolder, checkCancel, prefix, seen, progress });
}

const parentDir = (path: string, create = false, root: any = dirHandle) => fsParentDir(path, create, root);
const fileHandleAt = (path: string, create = false, root: any = dirHandle) => fsFileHandleAt(path, create, root);
const readDiskContent = (fileName: string, handle: any = dirHandle) => fsReadDiskContent(fileName, handle);

async function readText(fileName: string): Promise<string> {
    return readDiskContent(fileName);
}

/** the file's text, or null when it doesn't exist (any more); a read that fails otherwise throws */
async function readTextOrNull(fileName: string): Promise<string | null> {
    try {
        return await readText(fileName);
    } catch (e) {
        if (isMissing(e)) return null;
        throw e;
    }
}

const statFile = (fileName: string) => statFileIn(fileName, dirHandle);

/**
 * Write a file (its missing folders are created). For script and data
 * files the resulting signature (and its folders) go into `known` right
 * away, so the next poll doesn't see our own write as an external edit.
 */
async function writeFile(fileName: string, content: string, track = true): Promise<boolean> {
    if (!dirHandle) return false;
    try {
        const fh = await fileHandleAt(fileName, true);
        const w = await fh.createWritable();
        await w.write(isImageDataPath(fileName) ? (imageDataUrlToBytes(content) as BlobPart) : content);
        await w.close();
        signal(writeKind);
    } catch (e: any) {
        syncLog({ file: fileName }).warn(`Folder sync: writing "${fileName}" failed: ${e?.message || e}`);
        return false;
    }
    if (track && isSyncedFile(fileName)) {
        // a stat that fails leaves the file unknown: the next poll reads it back, finds our text and lets it be
        const sig = await statFile(fileName).catch(() => null);
        if (sig) known.set(fileName, sig);
        for (const f of ancestorFolders(fileName)) known.set(f + "/", FOLDER_SIG);
        echoTracker.note(fileName, content);
    }
    return true;
}

const echoTracker = createEchoTracker();
/** script ids whose file must be rewritten even though `owned` says in sync */
const rewrite = new Set<string>();
const isStaleEcho = (file: string, hash: string): boolean => echoTracker.isStaleEcho(file, hash);

/** remove a script or data file; a removal that fails (other than "already gone") throws and the file stays known */
async function removeFile(fileName: string): Promise<void> {
    try {
        await (await parentDir(fileName)).removeEntry(baseName(fileName));
        signal(writeKind);
    } catch (e) {
        if (!isMissing(e)) throw e;
    }
    known.delete(fileName);
}

const folderExists = (path: string) => folderExistsIn(path, dirHandle);
const backup = (fileName: string, content: string, why: string) => backupFileIn(dirHandle, fileName, content, why);

const ownerOf = (file: string, scripts: Script[]) => findScriptOwner(file, scripts, owned);
const caseClash = (file: string, scripts: Script[], except?: string) => findCaseClash(file, scripts, except);

// ---- disk → storage ----

type DiskSave = { id: string; code: string; name: string };

/** the script saves of the sync pass running now (see syncPass); null outside one */
let staged: Map<string, DiskSave> | null = null;

/** save a script read from disk: staged in a sync pass, else right away */
async function saveFromDisk(save: DiskSave): Promise<void> {
    if (staged) staged.set(save.id, save);
    else await saveScript(save);
}

/** the stored scripts with the running pass's staged saves applied (their names and code) */
async function scriptsNow(): Promise<Script[]> {
    const list = await listScripts();
    if (!staged?.size) return list;
    const out = list.map((s) => {
        const p = staged!.get(s.id);
        return p ? { ...s, code: p.code, meta: { ...s.meta, name: p.name } } : s;
    });
    const now = Date.now();
    for (const p of staged.values()) {
        if (list.some((s) => s.id === p.id)) continue;
        out.push({ id: p.id, code: p.code, enabled: true, createdAt: now, updatedAt: now, error: null, meta: { name: p.name, active: false, routes: [], match: [] } });
    }
    return out;
}

/**
 * Apply a pass of disk changes as one change: its script saves are staged
 * and compiled together at the end (after the data files and folders they
 * may import), and the store announces the change once, so open tabs only
 * ever get the finished state.
 */
async function syncPass<T>(progress: ProgressReporter, work: () => Promise<T>): Promise<T> {
    if (staged) return work();
    return holdingChanges(async () => {
        staged = new Map();
        try {
            return await work();
        } finally {
            const batch = [...staged.values()];
            staged = null;
            // a cancelled pick imports nothing
            const signal = running?.ctl.signal;
            if (batch.length && !signal?.aborted) {
                progress.step("compiling", 0, batch.length);
                await saveScriptsBatch(batch, signal);
            }
        }
    });
}

/** a file's new text arrives for script `s` (edit on disk, or a re-added file) */
async function pullChange(file: string, text: string, s: Script): Promise<boolean> {
    const h = contentHash(text);
    const rec = owned.get(s.id);
    const storeHash = contentHash(s.code);
    if (h === storeHash) {
        owned.set(s.id, { file, hash: h }); // a touch, or both sides made the same edit
        return false;
    }
    // disk still holds the last-synced text: storage moved on and its write
    // is queued (or was skipped for this poll) — don't revert storage to the
    // old text; make sure the newer text gets written
    if (rec && rec.file === file && rec.hash === h) {
        scheduleReconcile();
        return false;
    }
    if (rec && rec.file === file && isStaleEcho(file, h)) {
        syncLog({ file, tweak: s.meta.name, tweakId: s.id }).debug(`Folder sync: "${file}" reported an earlier version written by TangiTweak — kept script "${s.meta.name}" and rewrote the file`);
        rewrite.add(s.id);
        scheduleReconcile();
        return false;
    }
    if (rec && rec.hash !== storeHash) {
        await backup(file, s.code, `"${file}" changed on disk while script "${s.meta.name}" also changed in the extension; the file wins`);
    }
    owned.set(s.id, { file, hash: h });
    await saveFromDisk({ id: s.id, code: text, name: s.meta.name });
    syncLog({ file, tweak: s.meta.name, tweakId: s.id }).info(`Folder sync: "${file}" changed on disk — script "${s.meta.name}" updated`);
    return true;
}

async function applyEvents(events: ReturnType<typeof computeEvents>): Promise<void> {
    if (!events.changed.length && !events.added.length && !events.removed.length) return;
    await whileBusy(async () => {
        const progress = progressReporter("sync");
        try {
            await writingAs("receiving", async () => {
                if (!(await syncPass(progress, () => applyFolderEvents(events, progress)))) return;
                // the store's settings.json / schema follow the scripts now, as part
                // of receiving — the store-change reconcile then finds nothing to write
                await exportSettings();
            });
        } finally {
            progress.end();
        }
    }, "folderSync:applyEvents");
}

/** apply disk changes to the store; true when a script, data file or folder changed */
async function applyFolderEvents(events: ReturnType<typeof computeEvents>, progress: ProgressReporter): Promise<boolean> {
    const changed = events.changed.filter(isScriptFile);
    const added = events.added.filter(isScriptFile);
    const removed = events.removed.filter(isScriptFile);
    let scripts = await scriptsNow();
    const texts = new Map<string, string | null>();
    const read = async (f: string) => {
        if (!texts.has(f)) texts.set(f, await readTextOrNull(f));
        return texts.get(f)!;
    };
    // read every changed or new file first (several at once: a branch switch, a copied folder)
    const toRead = [...events.changed, ...events.added].filter((f) => isScriptFile(f) || isDataFile(f));
    if (toRead.length > 1) {
        for (const [i, f] of toRead.entries()) {
            progress.step("reading", i, toRead.length);
            await read(f);
        }
        progress.step("reading", toRead.length, toRead.length);
    }
    let touched = false;
    const announce = (file?: string) => {
        touched = true;
        signal("receiving");
        broadcastToUi({ type: "scriptsChanged", source: "folder", file } as any);
    };

    // renames: a vanished file whose last-synced content reappears under a
    // new name (several per poll are fine; content edits + rename are not
    // a rename — they become delete + create)
    const newFiles = [...added];
    const gone = new Set(removed);
    for (const old of removed) {
        const s = ownerOf(old, scripts);
        if (!s) continue;
        const base = owned.get(s.id)?.hash ?? contentHash(s.code);
        for (const f of newFiles) {
            const t = await read(f);
            if (t === null || contentHash(t) !== base || ownerOf(f, scripts)) continue;
            newFiles.splice(newFiles.indexOf(f), 1);
            gone.delete(old);
            const name = displayNameFromFile(f);
            const clash = caseClash(canonicalFileName(name), scripts, s.id);
            if (clash) {
                syncLog({ file: f }).warn(`Folder sync: "${old}" was renamed to "${f}", but script "${clash.meta.name}" already uses that name (letter case is ignored on macOS/Windows) — renaming its script skipped`);
                owned.set(s.id, { file: f, hash: base });
                break;
            }
            owned.set(s.id, { file: canonicalFileName(name), hash: contentHash(t) });
            await saveFromDisk({ id: s.id, code: t, name });
            await adoptCanonicalName(f, name, t);
            syncLog({ file: f, tweak: name }).info(`Folder sync: "${old}" renamed to "${f}" — script renamed to "${name}"`);
            announce(f);
            break;
        }
    }
    if (touched) scripts = await scriptsNow();

    for (const file of changed) {
        const s = ownerOf(file, scripts);
        const text = s ? await read(file) : null;
        if (s && text !== null && (await pullChange(file, text, s))) announce(file);
    }

    for (const file of newFiles) {
        const text = await read(file);
        if (text === null) continue;
        const s = ownerOf(file, scripts);
        if (s) {
            // a file for an existing script appeared (re-created, or copied over it)
            if (await pullChange(file, text, s)) announce(file);
            continue;
        }
        const name = displayNameFromFile(file);
        const clash = caseClash(canonicalFileName(name), scripts);
        if (clash) {
            syncLog({ file }).warn(`Folder sync: "${file}" not imported — script "${clash.meta.name}" already uses that name (letter case is ignored on macOS/Windows)`);
            continue;
        }
        const id = newId();
        owned.set(id, { file: canonicalFileName(name), hash: contentHash(text) });
        await saveFromDisk({ id, code: text, name });
        await adoptCanonicalName(file, name, text);
        scripts = await scriptsNow();
        syncLog({ file, tweak: name }).info(`Folder sync: new file "${file}" imported as script "${name}"`);
        announce(file);
    }

    for (const file of gone) {
        const s = ownerOf(file, scripts);
        if (!s) continue;
        const rec = owned.get(s.id);
        if (rec && rec.hash !== contentHash(s.code)) {
            // the script changed in the extension since the last sync: its
            // edits would be lost — write the file back instead of deleting
            await writingAs("sending", () => writeFile(file, s.code));
            owned.set(s.id, { file, hash: contentHash(s.code) });
            syncLog({ file, tweak: s.meta.name, tweakId: s.id }).warn(`Folder sync: "${file}" was deleted on disk, but script "${s.meta.name}" has newer changes in the extension — the file was written back`);
            continue;
        }
        owned.delete(s.id);
        staged?.delete(s.id);
        await deleteScript(s.id);
        syncLog({ file, tweak: s.meta.name, tweakId: s.id }).info(`Folder sync: "${file}" deleted on disk — script "${s.meta.name}" removed`);
        announce(file);
    }

    if (await applyDataFileEvents(events, read)) announce();

    // folders: new ones appear in the explorer (even empty); a vanished one
    // goes once nothing in it is left (contents with newer extension-side
    // changes were written back, which re-created it)
    for (const key of events.added.filter((k) => k.endsWith("/"))) {
        const path = key.slice(0, -1);
        if ((await listFolders()).includes(path)) continue;
        try {
            await createFolder(path);
            syncLog({ file: path }).info(`Folder sync: new folder "${path}" on disk — added`);
            announce(key);
        } catch (e: any) {
            syncLog({ file: path }).warn(`Folder sync: folder "${path}" not added — ${e?.message || e}`);
        }
    }
    const goneFolders = events.removed.filter((k) => k.endsWith("/")).map((k) => k.slice(0, -1));
    for (const path of goneFolders.sort((a, b) => b.length - a.length)) {
        if (known.has(path + "/") || !(await listFolders()).includes(path)) continue;
        const inside = (p: string) => isInFolder(p, path);
        if ((await scriptsNow()).some((x) => inside(x.meta.name)) || (await listDataFiles()).some((d) => inside(d.path))) continue;
        await deleteFolder(path);
        syncLog({ file: path }).info(`Folder sync: folder "${path}" deleted on disk — removed`);
        announce(path + "/");
    }
    return touched;
}

/** the data file owning a file: by the recorded ownership, else by path */
const dataOwnerOf = (file: string, files: DataFile[]) => findDataOwner(file, files, ownedData);

/** save a data file read from disk; false (and a warning) when the store refuses it (clash, too big) */
async function storeDataFile(partial: { id: string; path?: string; text?: string }, file: string, text: string): Promise<boolean> {
    const prev = ownedData.get(partial.id);
    ownedData.set(partial.id, { file, hash: contentHash(text) });
    try {
        await saveDataFile(partial);
        return true;
    } catch (e: any) {
        if (prev) ownedData.set(partial.id, prev);
        else ownedData.delete(partial.id);
        syncLog({ file }).warn(`Folder sync: "${file}" not applied — ${e?.message || e}`);
        return false;
    }
}

/** a file's new text arrives for data file `d` (like pullChange) */
async function pullDataChange(file: string, text: string, d: DataFile): Promise<boolean> {
    const h = contentHash(text);
    const rec = ownedData.get(d.id);
    const storeHash = contentHash(d.text);
    if (h === storeHash) {
        ownedData.set(d.id, { file, hash: h });
        return false;
    }
    if (rec && rec.file === file && rec.hash === h) {
        scheduleReconcile();
        return false;
    }
    if (rec && rec.file === file && isStaleEcho(file, h)) {
        rewrite.add(d.id);
        scheduleReconcile();
        return false;
    }
    if (rec && rec.hash !== storeHash) {
        await backup(file, d.text, `"${file}" changed on disk while data file "${d.path}" also changed in the extension; the file wins`);
    }
    if (!(await storeDataFile({ id: d.id, text }, file, text))) return false;
    syncLog({ file }).info(`Folder sync: "${file}" changed on disk — data file "${d.path}" updated`);
    return true;
}

/** the data-file part of applyFolderEvents (same rules as for scripts); true when one changed */
async function applyDataFileEvents(events: ReturnType<typeof computeEvents>, read: (f: string) => Promise<string | null>): Promise<boolean> {
    const changed = events.changed.filter(isDataFile);
    const added = events.added.filter(isDataFile);
    const removed = events.removed.filter(isDataFile);
    if (!changed.length && !added.length && !removed.length) return false;
    let files = await listDataFiles();
    let touched = false;
    const newFiles = [...added];
    const gone = new Set(removed);
    for (const old of removed) {
        const d = dataOwnerOf(old, files);
        if (!d) continue;
        const base = ownedData.get(d.id)?.hash ?? contentHash(d.text);
        for (const f of newFiles) {
            const t = await read(f);
            if (t === null || contentHash(t) !== base || dataOwnerOf(f, files)) continue;
            newFiles.splice(newFiles.indexOf(f), 1);
            gone.delete(old);
            if (await storeDataFile({ id: d.id, path: f, text: t }, f, t)) {
                syncLog({ file: f }).info(`Folder sync: "${old}" renamed to "${f}" — data file moved`);
                touched = true;
            }
            break;
        }
    }
    if (touched) files = await listDataFiles();
    for (const file of changed) {
        const d = dataOwnerOf(file, files);
        const text = d ? await read(file) : null;
        if (d && text !== null && (await pullDataChange(file, text, d))) touched = true;
    }
    for (const file of newFiles) {
        const text = await read(file);
        if (text === null) continue;
        const d = dataOwnerOf(file, files);
        if (d) {
            if (await pullDataChange(file, text, d)) touched = true;
            continue;
        }
        if (!(await storeDataFile({ id: newDataFileId(), path: file, text }, file, text))) continue;
        files = await listDataFiles();
        syncLog({ file }).info(`Folder sync: new file "${file}" imported as a data file`);
        touched = true;
    }
    for (const file of gone) {
        const d = dataOwnerOf(file, files);
        if (!d) continue;
        const rec = ownedData.get(d.id);
        if (rec && rec.hash !== contentHash(d.text)) {
            await writingAs("sending", () => writeFile(file, d.text));
            ownedData.set(d.id, { file, hash: contentHash(d.text) });
            syncLog({ file }).warn(`Folder sync: "${file}" was deleted on disk, but data file "${d.path}" has newer changes in the extension — the file was written back`);
            continue;
        }
        ownedData.delete(d.id);
        await deleteDataFile(d.id);
        syncLog({ file }).info(`Folder sync: "${file}" deleted on disk — data file removed`);
        touched = true;
    }
    return touched;
}

/**
 * A file whose name doesn't round-trip through the script name (e.g.
 * "a:b.ts" → script "a:b" → "a_b.ts") would never match its script again,
 * so later edits/deletes of it would be ignored. Rename it on disk to the
 * canonical name the manager also uses.
 */
async function adoptCanonicalName(fileName: string, scriptName: string, code: string): Promise<void> {
    const canonical = canonicalFileName(scriptName);
    if (canonical === fileName) return;
    if (!(await writeFile(canonical, code))) return;
    try {
        await (await parentDir(fileName)).removeEntry(baseName(fileName));
    } catch {}
    known.delete(fileName);
    syncLog({ file: canonical, tweak: scriptName }).info(`Folder sync: renamed "${fileName}" → "${canonical}" to match its script name`);
}

// ---- storage → disk ----

/** delete a file we no longer own — unless it was edited since we last synced it */
async function removeIfUnchanged(rec: Owned, why: string): Promise<void> {
    const cur = await readTextOrNull(rec.file);
    if (cur === null) {
        known.delete(rec.file);
        return;
    }
    if (contentHash(cur) !== rec.hash) {
        syncLog({ file: rec.file }).warn(`Folder sync: "${rec.file}" was left on disk (${why}) — it has edits that never reached the extension`);
        return;
    }
    await removeFile(rec.file);
}

let clashWarned = new Set<string>();

/**
 * Make the folder match storage: write changed scripts, follow renames,
 * delete files of deleted scripts. A file edited on disk since the last
 * poll is left for the poller (which applies it first; the store change
 * then comes back here).
 */
async function reconcileToDisk(): Promise<void> {
    if (!dirHandle) return;
    const scripts = await listScripts();
    const ids = new Set(scripts.map((s) => s.id));
    let wrote = false;
    for (const [id, rec] of [...owned]) {
        if (ids.has(id)) continue;
        // forgotten only once its file is handled: a removal that fails (no access) is tried again
        await removeIfUnchanged(rec, "its script was deleted");
        owned.delete(id);
        wrote = true;
    }
    const claimed = new Map<string, Script>();
    for (const s of scripts) {
        const file = canonicalFileName(s.meta.name);
        const key = file.toLowerCase();
        const other = claimed.get(key);
        if (other) {
            if (!clashWarned.has(key)) syncLog({ tweak: s.meta.name, tweakId: s.id }).warn(`Folder sync: scripts "${other.meta.name}" and "${s.meta.name}" would share one file on macOS/Windows — "${s.meta.name}" is not written to the folder; rename one of them`);
            clashWarned.add(key);
            continue;
        }
        claimed.set(key, s);
        if (await writeOut(owned, s.id, file, s.code, "script", s.meta.name)) wrote = true;
    }
    const dataFiles = await listDataFiles();
    const dataIds = new Set(dataFiles.map((d) => d.id));
    for (const [id, rec] of [...ownedData]) {
        if (dataIds.has(id)) continue;
        await removeIfUnchanged(rec, "its data file was deleted");
        ownedData.delete(id);
        wrote = true;
    }
    for (const d of dataFiles) if (await writeOut(ownedData, d.id, d.path, d.text, "data file", d.path)) wrote = true;
    if (await reconcileFoldersToDisk()) wrote = true;
    if (wrote) await persistState();
}

/** write one script's (data file's) text to its file, following a rename; true when the folder changed */
async function writeOut(ownedMap: Map<string, Owned>, id: string, file: string, text: string, kind: string, name: string): Promise<boolean> {
    const h = contentHash(text);
    const rec = ownedMap.get(id);
    if (rec && rec.file !== file) {
        // renamed in the extension: move the file. A case-only rename
        // is the SAME file on macOS/Windows — remove first, or the
        // delete would take the freshly written file with it
        const caseOnly = rec.file.toLowerCase() === file.toLowerCase();
        const old = rec;
        if (caseOnly) await removeFile(old.file);
        if (!(await writeFile(file, text))) return false;
        if (!caseOnly) await removeIfUnchanged(old, `${kind} renamed to "${name}"`);
        ownedMap.set(id, { file, hash: h });
        syncLog({ file }).info(`Folder sync: "${old.file}" → "${file}" (${kind} renamed)`);
        return true;
    }
    if (rec && rec.hash === h && !rewrite.has(id)) return false; // in sync
    const sig = await statFile(file);
    const seen = known.get(file);
    if (sig && (!seen || seen.lastModified !== sig.lastModified || seen.size !== sig.size)) return false; // unseen external edit: poll first
    const cur = sig ? await readTextOrNull(file) : null;
    if (cur !== null && contentHash(cur) === h) {
        ownedMap.set(id, { file, hash: h });
        rewrite.delete(id);
        return false;
    }
    if (cur !== null && !rec) await backup(file, cur, `"${file}" was replaced by ${kind} "${name}"`);
    if (!(await writeFile(file, text))) return false;
    ownedMap.set(id, { file, hash: h });
    rewrite.delete(id);
    return true;
}

/**
 * Folders follow the explorer: missing ones are created (empty ones too),
 * ones deleted or moved away in the extension are removed — only when
 * empty, so files that aren't TangiTweak's stay. true when `known` changed.
 */
async function reconcileFoldersToDisk(): Promise<boolean> {
    const folders = await listFolders();
    let changed = false;
    for (const f of folders) {
        if (known.has(f + "/")) continue;
        if (!(await folderExists(f))) {
            try {
                await parentDir(f + "/x", true);
                signal(writeKind);
            } catch (e: any) {
                syncLog({ file: f }).warn(`Folder sync: creating folder "${f}" failed: ${e?.message || e}`);
                continue;
            }
        }
        for (const a of [...ancestorFolders(f), f]) known.set(a + "/", FOLDER_SIG);
        changed = true;
    }
    const want = new Set(folders.map((f) => f.toLowerCase()));
    const stale = [...known.keys()].filter((k) => k.endsWith("/") && !want.has(k.slice(0, -1).toLowerCase()));
    for (const key of stale.sort((a, b) => b.length - a.length)) {
        const path = key.slice(0, -1);
        try {
            await (await parentDir(path)).removeEntry(baseName(path));
            signal(writeKind);
        } catch (e: any) {
            // not empty (files TangiTweak doesn't sync, or edits it left on disk)
            if (e?.name !== "NotFoundError") continue;
        }
        known.delete(key);
        changed = true;
    }
    return changed;
}

export interface FolderPreview {
    /** files that become new scripts */
    imported: string[];
    /** scripts written out as new files */
    written: string[];
    /** both exist and differ: the newer side wins, the other is backed up */
    conflicts: { name: string; winner: "file" | "script" }[];
}

/**
 * Two-way reconcile when a folder is picked or (re)connected. Files with no
 * script are imported, scripts with no file are written out. When both
 * exist but differ: with a merge base (resume) the side that changed wins;
 * otherwise — or when both changed — the newer one wins and the other copy
 * is kept in the backup folder. `dry`: only report what would happen.
 */
async function initialSync(opts: { dry?: boolean; handle?: any; base?: Map<string, Owned>; skipUnchanged?: boolean; seen?: Map<string, FileSig> } = {}): Promise<FolderPreview> {
    const progress = progressReporter(opts.dry ? "check" : "sync");
    try {
        if (opts.dry) return await reconcile(opts, progress);
        const out = await syncPass(progress, () => reconcile(opts, progress));
        known = new Map([...known].filter(([k]) => !k.endsWith("/")));
        await reconcileFoldersToDisk();
        const live = new Set((await listScripts()).map((s) => s.id));
        for (const id of [...owned.keys()]) if (!live.has(id)) owned.delete(id);
        const liveData = new Set((await listDataFiles()).map((d) => d.id));
        for (const id of [...ownedData.keys()]) if (!liveData.has(id)) ownedData.delete(id);
        syncLog().info(`Folder sync: reconciled — ${out.imported.length} file(s) imported, ${out.written.length} file(s) written from scripts, ${out.conflicts.length} conflict(s)`);
        if (out.imported.length || out.conflicts.some((c) => c.winner === "file")) broadcastToUi({ type: "scriptsChanged", source: "folder" } as any);
        return out;
    } finally {
        progress.end();
    }
}

/**
 * initialSync's reconcile, in steps: list everything in the folder, read
 * every file, then apply them (data files and folders first; the scripts
 * are staged and compile together when the pass ends).
 */
async function reconcile(opts: { dry?: boolean; handle?: any; base?: Map<string, Owned>; skipUnchanged?: boolean; seen?: Map<string, FileSig> }, progress: ProgressReporter): Promise<FolderPreview> {
    const dry = !!opts.dry;
    const handle = opts.handle ?? dirHandle;
    const all = opts.seen ?? (await scanFolder(handle, "", undefined, progress));
    const seen = new Map([...all].filter(([f]) => isScriptFile(f)));
    const scripts = await listScripts();
    const byFile = new Map(scripts.map((s) => [canonicalFileName(s.meta.name), s]));
    const dataFiles = await listDataFiles();
    const dataByFile = new Map(dataFiles.map((d) => [d.path.toLowerCase(), d]));
    const skip = new Set<string>();
    if (!dry && opts.skipUnchanged) {
        const base = opts.base ?? owned;
        for (const [fileName, sig] of seen) {
            const s = byFile.get(fileName);
            const rec = s ? base.get(s.id) : undefined;
            if (s && rec && rec.file === fileName && sameSig(known.get(fileName), sig) && rec.hash === contentHash(s.code)) skip.add(fileName);
        }
        const dataBase = opts.base ? new Map<string, Owned>() : ownedData;
        for (const [fileName, sig] of all) {
            if (!isDataFile(fileName)) continue;
            const d = dataByFile.get(fileName.toLowerCase());
            const rec = d ? dataBase.get(d.id) : undefined;
            if (d && rec && rec.file === fileName && sameSig(known.get(fileName), sig) && rec.hash === contentHash(d.text)) skip.add(fileName);
        }
    }
    const files = [...all.keys()].filter((f) => (isScriptFile(f) || isDataFile(f)) && !skip.has(f));
    const texts = new Map<string, string>();
    for (const [i, f] of files.entries()) {
        checkCancel();
        progress.step("reading", i, files.length);
        texts.set(f, await readDiskContent(f, handle));
    }
    progress.step("reading", files.length, files.length);
    const out: FolderPreview = { imported: [], written: [], conflicts: [] };
    const readFrom = async (name: string) => texts.get(name) ?? readDiskContent(name, handle);
    /** files of scripts renamed while the folder wasn't watched (unchanged on disk since): script id → old file */
    const movedFrom = new Map<string, string>();
    for (const [fileName, sig] of seen) {
        checkCancel();
        const s = byFile.get(fileName);
        byFile.delete(fileName);
        if (skip.has(fileName)) continue;
        const text = await readFrom(fileName);
        if (!s) {
            const hd = contentHash(text);
            const renamed = [...(opts.base ?? owned)].find(([id, r]) => r.file === fileName && r.hash === hd && scripts.some((x) => x.id === id && canonicalFileName(x.meta.name) !== fileName));
            if (renamed) {
                movedFrom.set(renamed[0], fileName);
                continue;
            }
            const name = displayNameFromFile(fileName);
            const clash = caseClash(canonicalFileName(name), scripts);
            if (clash) {
                if (!dry) syncLog({ file: fileName }).warn(`Folder sync: "${fileName}" not imported — script "${clash.meta.name}" already uses that name (letter case is ignored on macOS/Windows)`);
                continue;
            }
            out.imported.push(fileName);
            if (dry) continue;
            const id = newId();
            owned.set(id, { file: canonicalFileName(name), hash: contentHash(text) });
            await saveFromDisk({ id, code: text, name });
            await adoptCanonicalName(fileName, name, text);
            continue;
        }
        const hd = contentHash(text);
        const hs = contentHash(s.code);
        const rec = (opts.base ?? owned).get(s.id);
        const decision = classifyThreeWay(hd, hs, rec && rec.file === fileName ? rec.hash : null, sig.lastModified, s.updatedAt);
        if (decision.kind === "in-sync") {
            if (!dry) owned.set(s.id, { file: fileName, hash: hd });
            continue;
        }
        const conflict = decision.kind === "conflict";
        const pull = decision.kind === "pull" || (conflict && decision.winner === "file");
        if (conflict) out.conflicts.push({ name: s.meta.name, winner: decision.winner });
        if (dry) continue;
        if (pull) {
            if (conflict) await backup(fileName, s.code, `script "${s.meta.name}" and "${fileName}" both changed; the newer file wins`);
            owned.set(s.id, { file: fileName, hash: hd });
            await saveFromDisk({ id: s.id, code: text, name: s.meta.name });
        } else {
            if (conflict) await backup(fileName, text, `script "${s.meta.name}" and "${fileName}" both changed; the newer script wins`);
            await writeFile(fileName, s.code);
            owned.set(s.id, { file: fileName, hash: hs });
        }
    }
    for (const [fileName, s] of byFile) {
        checkCancel();
        if (caseClash(fileName, scripts, s.id) && [...seen.keys()].some((f) => f.toLowerCase() === fileName.toLowerCase())) continue;
        out.written.push(fileName);
        if (dry) continue;
        if (!(await writeFile(fileName, s.code))) continue;
        owned.set(s.id, { file: fileName, hash: contentHash(s.code) });
        const old = movedFrom.get(s.id);
        if (old && old.toLowerCase() !== fileName.toLowerCase()) {
            await removeFile(old);
            known.delete(old);
            syncLog({ file: fileName }).info(`Folder sync: "${old}" → "${fileName}" (script renamed while the folder wasn't watched)`);
        }
    }
    await initialSyncData(all, readFrom, out, dry, opts.base ? new Map() : ownedData, dataFiles, skip);
    if (dry) return out;
    // folders: both sides get every folder (empty ones too)
    const folders = await listFolders();
    for (const key of all.keys()) {
        const path = key.slice(0, -1);
        if (!key.endsWith("/") || folders.some((f) => f.toLowerCase() === path.toLowerCase())) continue;
        try {
            await createFolder(path);
        } catch (e: any) {
            syncLog({ file: path }).warn(`Folder sync: folder "${path}" not added — ${e?.message || e}`);
        }
    }
    return out;
}

/** the data-file part of initialSync (same rules as for scripts) */
async function initialSyncData(
    all: Map<string, FileSig>,
    readFrom: (f: string) => Promise<string>,
    out: FolderPreview,
    dry: boolean,
    base: Map<string, Owned>,
    files: Awaited<ReturnType<typeof listDataFiles>>,
    skip: Set<string>
): Promise<void> {
    const byFile = new Map(files.map((d) => [d.path.toLowerCase(), d]));
    for (const [fileName, sig] of all) {
        if (!isDataFile(fileName)) continue;
        const d = byFile.get(fileName.toLowerCase());
        byFile.delete(fileName.toLowerCase());
        if (skip.has(fileName)) continue;
        const text = await readFrom(fileName);
        if (!d) {
            out.imported.push(fileName);
            if (!dry) await storeDataFile({ id: newDataFileId(), path: fileName, text }, fileName, text);
            continue;
        }
        const hd = contentHash(text);
        const hs = contentHash(d.text);
        const rec = base.get(d.id);
        const decision = classifyThreeWay(hd, hs, rec && rec.file === fileName ? rec.hash : null, sig.lastModified, d.savedAt);
        if (decision.kind === "in-sync") {
            if (!dry) ownedData.set(d.id, { file: fileName, hash: hd });
            continue;
        }
        const conflict = decision.kind === "conflict";
        const pull = decision.kind === "pull" || (conflict && decision.winner === "file");
        if (conflict) out.conflicts.push({ name: d.path, winner: decision.winner });
        if (dry) continue;
        if (pull) {
            if (conflict) await backup(fileName, d.text, `data file "${d.path}" and "${fileName}" both changed; the newer file wins`);
            await storeDataFile({ id: d.id, text }, fileName, text);
        } else {
            if (conflict) await backup(fileName, text, `data file "${d.path}" and "${fileName}" both changed; the newer data file wins`);
            await writeFile(d.path, d.text);
            ownedData.set(d.id, { file: d.path, hash: hs });
        }
    }
    for (const d of byFile.values()) {
        out.written.push(d.path);
        if (dry) continue;
        await writeFile(d.path, d.text);
        ownedData.set(d.id, { file: d.path, hash: contentHash(d.text) });
    }
}

/** What picking the saved folder would do (the manager confirms conflicts first). */
export async function previewStoredHandle(token?: string): Promise<FolderPreview | null> {
    const handle = await loadSavedHandle("pendingFolder");
    if (!handle) return null;
    // a newly picked folder has no merge base
    return serial(() => whileBusy(() => asPick(token, () => initialSync({ dry: true, handle, base: new Map() })), "folderSync:preview"));
}

// ---- settings.json: canonical text generated from storage ----

let settingsSig: FileSig | null = null;
let settingsBroken = false;
let reconcileTimer: ReturnType<typeof setTimeout> | null = null;

async function statSettingsFile(): Promise<FileSig | null> {
    try {
        const f = await (await dirHandle.getFileHandle(SETTINGS_FILE)).getFile();
        return { lastModified: f.lastModified, size: f.size };
    } catch (e) {
        if (isMissing(e)) return null;
        throw e;
    }
}

async function readSettingsFile(): Promise<{ text: string; sig: FileSig } | null> {
    try {
        const f = await (await dirHandle.getFileHandle(SETTINGS_FILE)).getFile();
        return { text: await f.text(), sig: { lastModified: f.lastModified, size: f.size } };
    } catch (e) {
        if (isMissing(e)) return null;
        throw e;
    }
}

// ---- tweak data folders: rendered from storage, mirrored both ways ----

/** data folder files as we last wrote or read them */
let dataSigs = new Map<string, FileSig>();
/** contentHash of the canonical rendered text last verified at each path's dataSigs entry */
let dataHashes = new Map<string, string>();
/** data folder files on disk that are invalid: not applied, and not overwritten until fixed */
let dataBroken = new Set<string>();
let dataTimer: ReturnType<typeof setTimeout> | null = null;
let pendingDataScripts: Set<string> | "all" | null = null;
let applyingDiskData = false;

/**
 * the settings.json and stores/*.json files in each bundle's data folder on disk. A folder or
 * file that isn't there is left out; any other failure throws (left out, its files would look
 * deleted, and a deleted data file resets what it holds)
 */
async function scanDataFolders(roots: readonly string[]): Promise<Map<string, FileSig>> {
    const out = new Map<string, FileSig>();
    const orMissing = <T,>(p: Promise<T>): Promise<T | null> => p.catch((e) => {
        if (isMissing(e)) return null;
        throw e;
    });
    await runPool([...roots], SCAN_CONCURRENCY, async (root) => {
        const dir: any = await orMissing(parentDir(`${root}${dataFolder}/x`));
        if (!dir) return;
        const add = async (path: string, fh: any) => {
            const f = await orMissing<File>(fh.getFile());
            if (f) out.set(path, { lastModified: f.lastModified, size: f.size });
        };
        await Promise.all([
            orMissing(dir.getFileHandle(TWEAK_SETTINGS_FILE)).then((fh: any) => fh && add(`${root}${dataFolder}/${TWEAK_SETTINGS_FILE}`, fh)),
            orMissing(dir.getDirectoryHandle(STORES_DIR)).then(async (sd: any) => {
                if (!sd) return;
                const tasks: Promise<void>[] = [];
                for await (const e of sd.values()) {
                    if (e.kind === "file" && e.name.endsWith(".json")) tasks.push(add(`${root}${dataFolder}/${STORES_DIR}/${e.name}`, e));
                }
                await Promise.all(tasks);
            }),
        ]);
    });
    return out;
}

/** apply a data folder file read from disk (null: deleted there); a `{ sync: false }` store's never applies */
async function applyDiskData(path: string, text: string | null): Promise<boolean> {
    if (await isLocalStoreFile(path)) return false;
    applyingDiskData = true;
    let error: string | undefined;
    try {
        ({ error } = await applyTweakDataFile(path, text));
    } finally {
        applyingDiskData = false;
    }
    if (error) {
        if (!dataBroken.has(path)) syncLog({ file: path }).warn(`Folder sync: ${path} has an error and was not applied: ${error}`);
        dataBroken.add(path);
        return false;
    }
    dataBroken.delete(path);
    signal("receiving");
    syncLog({ file: path }).info(text === null ? `Folder sync: ${path} was deleted — back to its defaults` : `Folder sync: ${path} changed on disk — applied`);
    return true;
}

/**
 * A data file whose tweak was deleted in the extension while its script files
 * are still on disk: a file synced for a script that no longer exists, not
 * removed yet. A file deleted on disk is already forgotten (`owned`), and the
 * tweak's other files (a multi-file tweak's lib.ts, still a script) say nothing
 * about where its entry was deleted.
 */
function deletedHereStillOnDisk(path: string, liveIds: ReadonlySet<string>): boolean {
    const at = path.indexOf(`${dataFolder}/`);
    if (at <= 0) return false;
    const root = path.slice(0, at);
    for (const [id, rec] of owned) if (!liveIds.has(id) && rec.file.startsWith(root) && !rec.file.startsWith(`${root}${dataFolder}/`)) return true;
    return false;
}

/**
 * data folder files on disk → storage: new and edited files apply, a deleted one resets what it held.
 * `paths`: only the data folders holding these are read (what the watcher reported), else every tweak's
 */
async function pollTweakData(paths?: readonly string[]): Promise<boolean> {
    if (!dirHandle) return false;
    const inFolder = (p: string, t: TweakTarget) => p.startsWith(`${t.root}${dataFolder}/`);
    const all = await tweakTargets();
    const targets = paths ? all.filter((t) => paths.some((p) => inFolder(p, t))) : all;
    const targetFor = (p: string) => targets.find((t) => inFolder(p, t));
    const seen = await scanDataFolders(targets.map((t) => t.root));
    const currentByRoot = new Map<string, Map<string, string>>();
    const appliedRoots = new Set<string>();
    let applied = false;
    let sigsChanged = false;
    let endBusy: (() => void) | undefined;
    let liveIds: Set<string> | undefined;
    try {
        for (const [path, sig] of seen) {
            if (sameSig(dataSigs.get(path), sig)) continue;
            // the signature is noted once the file is read and applied (or found invalid): a read or an
            // apply that fails (no access, storage busy) throws, and the next poll tries the file again
            const text = await readTextOrNull(path);
            if (text === null) continue;
            const target = targetFor(path);
            let current: Map<string, string> | undefined;
            if (target) {
                current = currentByRoot.get(target.root);
                if (!current) {
                    current = new Map((await tweakDataFiles([target])).map((f) => [f.path, f.text]));
                    currentByRoot.set(target.root, current);
                }
            }
            if (current && current.has(path) && sameData(text, current.get(path)!)) {
                dataSigs.set(path, sig);
                sigsChanged = true;
                dataBroken.delete(path);
                dataHashes.set(path, contentHash(current.get(path)!));
                continue;
            }
            if (!endBusy) endBusy = beginBusy("folderSync:pollTweakData");
            const ok = await applyDiskData(path, text);
            dataSigs.set(path, sig);
            dataHashes.delete(path);
            sigsChanged = true;
            if (ok) {
                applied = true;
                if (target) appliedRoots.add(target.root);
            }
        }
        for (const path of [...dataSigs.keys()]) {
            if (seen.has(path)) continue;
            // a folder not read this time
            if (paths && !targetFor(path)) continue;
            // A tweak deleted in the extension whose files are still on disk: the export removes its data
            // files once the reconcile runs. Forgotten here (as an external delete's are), they'd stay.
            if (!targetFor(path) && deletedHereStillOnDisk(path, (liveIds ??= new Set((await listScripts()).map((x) => x.id))))) continue;
            // its tweak is gone or moved: nothing to reset. Forgotten once applied (a failed apply is tried again)
            const target = targetFor(path);
            if (target) {
                if (!endBusy) endBusy = beginBusy("folderSync:pollTweakData");
                if (await applyDiskData(path, null)) {
                    applied = true;
                    appliedRoots.add(target.root);
                }
            }
            dataSigs.delete(path);
            dataHashes.delete(path);
            dataBroken.delete(path);
            sigsChanged = true;
        }
        if (applied) {
            // re-read targets after applyDiskData so settings.json renders the newly applied state, not the pre-apply snapshot
            const fresh = appliedRoots.size ? (await tweakTargets()).filter((t) => appliedRoots.has(t.root)) : undefined;
            // the disk holds what was applied (its reconcile was skipped): turning it back must still write
            if (exportedSettings) for (const f of (await tweakSettingsFiles(fresh)).files) exportedSettings.set(f.root, f);
            await writingAs("receiving", () => exportTweakDataNow(undefined, fresh?.length ? fresh : undefined));
        }
        if (sigsChanged || applied) await persistState();
        return sigsChanged || applied;
    } finally {
        if (endBusy) endBusy();
    }
}

/**
 * storage → each tweak's data folder. A file edited on disk since we last
 * saw it is left for the poll; an invalid one isn't overwritten until it's
 * fixed (or `force`: saved in the Editor). Files of stores no longer saved
 * (or of tweaks gone) are removed.
 */
/** the same JSON, whatever the key order: another browser syncing the folder may hold the keys in another order */
function sameData(disk: string | null, text: string): boolean {
    if (disk === text) return true;
    if (disk === null) return false;
    try {
        return jsonEqual(JSON.parse(disk), JSON.parse(text));
    } catch {
        return false;
    }
}

/** Write one rendered file, leaving unseen disk edits to the poller (unless `force`: the user saved this file). True when a file was written. */
async function writeTweakDataFile(path: string, text: string, force = false): Promise<boolean> {
    const hash = contentHash(text);
    if (!force && (dataHashes.get(path) === hash || dataBroken.has(path))) return false;
    // Take the signature and the content from one snapshot: don't overwrite another profile's newer file.
    const file = await fileHandleAt(path)
        .then((h: any) => h.getFile())
        .catch((e: unknown) => {
            if (isMissing(e)) return null;
            throw e;
        });
    const sig: FileSig | null = file && { lastModified: file.lastModified, size: file.size };
    const tracked = dataSigs.get(path);
    if (!force && (sig || tracked) && !sameSig(sig, tracked)) return false;
    let disk: string | null = null;
    if (file) {
        try {
            disk = await file.text();
        } catch {
            if (!force) return false;
        }
    }
    const wrote = !sameData(disk, text);
    if (wrote && !(await writeFile(path, text, false))) return false;
    dataBroken.delete(path);
    const now = wrote ? await statFile(path) : sig;
    if (now) {
        dataSigs.set(path, now);
        dataHashes.set(path, hash);
    }
    return wrote;
}

/**
 * storage → the data folders of `only` (every tweak's without). `forced`:
 * files the user saved or deleted in the Editor, written (or removed) over
 * what the disk has; every other file keeps an edit the poller hasn't seen.
 */
async function exportTweakDataNow(forced: ReadonlySet<string> = new Set(), only?: TweakTarget[]): Promise<void> {
    if (!dirHandle) return;
    const t0 = Date.now();
    try {
        const want = new Map((await tweakDataFiles(only)).map((f) => [f.path, f.text]));
        const scopeRoots = only ? only.map((t) => `${t.root}${dataFolder}/`) : null;
        const inScope = (p: string) => !scopeRoots || scopeRoots.some((r) => p.startsWith(r));
        await runPool([...want], SUPPORT_CONCURRENCY, async ([path, text]) => {
            await writeTweakDataFile(path, text, forced.has(path));
        });
        const dirs = new Set<string>();
        for (const [path, tracked] of [...dataSigs]) {
            if (!inScope(path) || want.has(path)) continue;
            // a store made `{ sync: false }` keeps its file: profiles still syncing it would take its removal as a reset
            if (await isLocalStoreFile(path)) continue;
            if (forced.has(path) || sameSig(await statFile(path), tracked)) await removeFile(path);
            dataSigs.delete(path);
            dataHashes.delete(path);
            dataBroken.delete(path);
            dirs.add(path.slice(0, path.lastIndexOf("/")));
        }
        // emptied stores/ and data folders go (removeEntry refuses one that isn't empty)
        for (const d of [...dirs].sort((a, b) => b.length - a.length)) {
            for (const dir of d.endsWith(`/${STORES_DIR}`) ? [d, d.slice(0, -STORES_DIR.length - 1)] : [d]) {
                try {
                    await (await parentDir(dir)).removeEntry(baseName(dir));
                } catch {}
            }
        }
        perf.exportTweakData(Date.now() - t0, want.size);
    } catch (e: any) {
        syncLog().warn(`Folder sync: writing the tweaks' ${dataFolder} folders failed: ${e?.message || e}`);
    }
}

/**
 * A data folder file was saved (or deleted) in the Editor: write its tweak's
 * data folder now, that file over whatever the disk has. Other tweaks' files
 * aren't touched: one may hold another profile's edit the poller hasn't read.
 */
export function exportTweakDataFile(path: string): Promise<void> {
    markSyncActive();
    return serial(() =>
        whileBusy(async () => {
            if (!dirHandle) return;
            const targets = (await tweakTargets()).filter((t) => path.startsWith(`${t.root}${dataFolder}/`));
            if (targets.length) await exportTweakDataNow(new Set([path]), targets);
        }, "folderSync:exportTweakData")
    );
}

function scheduleDataExport(scriptId?: string): void {
    if (!dirHandle || applyingDiskData) return;
    markSyncActive();
    if (scriptId === undefined) pendingDataScripts = "all";
    else if (pendingDataScripts !== "all") {
        if (!pendingDataScripts) pendingDataScripts = new Set();
        pendingDataScripts.add(scriptId);
    }
    if (dataTimer) clearTimeout(dataTimer);
    dataTimer = setTimeout(() => {
        dataTimer = null;
        const pending = pendingDataScripts;
        pendingDataScripts = null;
        void serial(async () => {
            if (!pending || pending === "all") {
                await exportTweakDataNow();
                return;
            }
            const targets = (await tweakTargets()).filter((t) => pending.has(t.script.id));
            if (targets.length) await exportTweakDataNow(undefined, targets);
        });
    }, 500);
}

/** the "Tweak data folder" setting changed: move every tweak's data folder on disk */
async function renameDataFolders(to: string): Promise<void> {
    const from = dataFolder;
    if (!dirHandle || from === to) {
        dataFolder = to;
        return;
    }
    const copy = async (src: any, dst: any) => {
        for await (const e of src.values()) {
            if (e.kind === "directory") await copy(e, await dst.getDirectoryHandle(e.name, { create: true }));
            else {
                const w = await (await dst.getFileHandle(e.name, { create: true })).createWritable();
                await w.write(await (await e.getFile()).arrayBuffer());
                await w.close();
            }
        }
    };
    for (const { root } of await tweakTargets()) {
        let src: any;
        try {
            src = await parentDir(`${root}${from}/x`);
        } catch {
            continue;
        }
        if (await folderExists(`${root}${to}`)) {
            syncLog().warn(`Folder sync: ${root}${to} already exists — ${root}${from} stays where it is (move its files yourself)`);
            continue;
        }
        try {
            await copy(src, await parentDir(`${root}${to}/x`, true));
            await (await parentDir(`${root}${from}`)).removeEntry(from, { recursive: true });
            signal(writeKind);
        } catch (e: any) {
            syncLog().warn(`Folder sync: moving ${root}${from} to ${root}${to} failed: ${e?.message || e}`);
        }
    }
    dataFolder = to;
    dataSigs = new Map();
    dataHashes = new Map();
    dataBroken = new Set();
    await pollTweakData();
    await exportTweakDataNow();
}

/**
 * storage → settings.json. An up-to-date file is never rewritten; a broken
 * file on disk is left untouched until the user fixes its JSON syntax.
 */
async function exportSettings(force = false): Promise<void> {
    if (!dirHandle) return;
    try {
        const existing = await readSettingsFile();
        if (!force && existing && !settingsTextParses(existing.text)) {
            if (!settingsBroken) syncLog({ file: SETTINGS_FILE }).warn(`Folder sync: ${SETTINGS_FILE} on disk has a JSON error — it is not overwritten until it is fixed (changes made meanwhile are written then)`);
            settingsBroken = true;
            return;
        }
        settingsBroken = false;
        const text = await getSettingsText();
        if (existing?.text !== text) {
            await writeFile(SETTINGS_FILE, text);
            settingsSig = (await readSettingsFile())?.sig ?? null;
        }
    } catch (e: any) {
        syncLog({ file: SETTINGS_FILE }).warn(`Folder sync: writing ${SETTINGS_FILE} failed: ${e?.message || e}`);
    }
}

const supportFiles = createSupportFilesManager({
    getDirHandle: () => dirHandle,
    readTextOrNull,
    writeFile,
    removeFile,
    storageLocal,
    signalWrite: () => signal(writeKind),
    getSdkHash: () => sdkHash,
    setSdkHash: (h) => {
        sdkHash = h;
    },
    getTypingsHashes: () => typingsHashes,
    setTypingsHashes: (m) => {
        typingsHashes = m;
    },
    persistState,
});

const ensureSupportFiles = () => supportFiles.ensureSupportFiles();
const ensurePackageTypingsFiles = () => supportFiles.ensurePackageTypingsFiles();

/** settings.json was saved in the Editor: export canonical settings to disk */
export function exportSettingsFrom(_text?: string): Promise<void> {
    markSyncActive();
    return serial(() => whileBusy(() => exportSettings(true), "folderSync:exportSettings"));
}

let exportedSettings: Map<string, TweakDataFile> | null = null;
/**
 * A script change: write the data folders of the tweaks whose settings.json
 * changed. A tweak added, moved or deleted (or the first time) writes them all,
 * so an old folder's files go. Exporting all of them every save took seconds.
 */
async function exportChangedTweakData(): Promise<void> {
    const now = new Map((await tweakSettingsFiles()).files.map((f) => [f.root, f]));
    const prev = exportedSettings;
    exportedSettings = now;
    if (!prev || prev.size !== now.size || [...prev.keys()].some((r) => !now.has(r))) return exportTweakDataNow();
    const roots = new Set([...now].filter(([r, f]) => {
        const old = prev.get(r)!;
        return old.path !== f.path || old.scriptId !== f.scriptId || old.text !== f.text;
    }).map(([r]) => r));
    if (!roots.size) return;
    await exportTweakDataNow(undefined, (await tweakTargets()).filter((t) => roots.has(t.root)));
}

/** Debounce switches together, including while a previous folder operation holds the queue. A full edit wins. */
let pendingReconcile: ScriptSwitches | "all" | null = null;
let reconcileQueued = false;
/** the wait before a reconcile that failed (storage or the folder unreadable) runs again, in ms */
let reconcileRetryMs = 0;

async function runPendingReconcile(): Promise<void> {
    reconcileQueued = false;
    const changes = pendingReconcile;
    pendingReconcile = null;
    if (!dirHandle || !changes) return;
    try {
        await reconcileNow(changes);
        reconcileRetryMs = 0;
    } catch (e: any) {
        // nothing it couldn't read is taken as gone: the whole reconcile runs again a bit later
        reconcileRetryMs = Math.min(Math.max(reconcileRetryMs * 2, 1000), 60_000);
        syncLog().warn(`Folder sync: writing changes to "${displayPath}" failed (${e?.message || e}) — trying again in ${Math.round(reconcileRetryMs / 1000)} s`);
        scheduleReconcile(undefined, reconcileRetryMs);
    }
}

async function reconcileNow(changes: ScriptSwitches | "all"): Promise<void> {
    if (changes !== "all" && exportedSettings) {
        const t0 = Date.now();
        let count = 0;
        let wrote = false;
        for (const [root, f] of exportedSettings) {
            const enabled = changes[f.scriptId];
            if (typeof enabled !== "boolean") continue;
            const text = withSettingsSwitch(f.text, enabled);
            if (await writeTweakDataFile(f.path, text)) wrote = true;
            if (dataHashes.get(f.path) === contentHash(text)) exportedSettings.set(root, { ...f, text });
            count++;
        }
        // A restart must recognize our own write. Only these signatures moved, not the source/typings inventory.
        if (wrote) await saveSyncState({ [DATA_SIGS_KEY]: Object.fromEntries(dataSigs) });
        perf.exportTweakData(Date.now() - t0, count);
        return;
    }
    // A tweak deleted or moved takes its data files along before its old folder goes.
    await exportChangedTweakData();
    await reconcileToDisk();
    await exportSettings();
}

function scheduleReconcile(switches?: ScriptSwitches, delayMs = 300): void {
    if (!dirHandle || (applyingDiskData && !switches)) return;
    markSyncActive();
    pendingReconcile = switches && pendingReconcile !== "all" ? { ...pendingReconcile, ...switches } : "all";
    if (reconcileQueued) return;
    if (reconcileTimer) clearTimeout(reconcileTimer);
    reconcileTimer = setTimeout(() => {
        reconcileTimer = null;
        reconcileQueued = true;
        void serial(() => whileBusy(runPendingReconcile, "folderSync:reconcile"));
    }, delayMs);
}

/** Test seam: run pending storage → disk work and one poll now. */
export async function flush(): Promise<void> {
    if (reconcileTimer || dataTimer) {
        const exportStores = !!dataTimer;
        if (reconcileTimer) clearTimeout(reconcileTimer);
        if (dataTimer) clearTimeout(dataTimer);
        reconcileTimer = null;
        dataTimer = null;
        pendingDataScripts = null;
        await serial(async () => {
            await runPendingReconcile();
            if (exportStores) await exportTweakDataNow();
        });
    }
    await pollOnce();
}

/** file → storage, when settings.json changed on disk; then re-canonicalize */
async function pollSettings(): Promise<boolean> {
    const sig = await statSettingsFile();
    if (!sig) return false;
    if (sameSig(settingsSig, sig)) return false;
    const f = await readSettingsFile();
    if (!f) return false;
    // noted once read and applied (or found invalid): a storage read that fails throws and the next poll tries again
    if (sameData(f.text, await getSettingsText())) {
        settingsSig = f.sig;
        settingsBroken = false;
        await persistState();
        return true;
    }
    await whileBusy(async () => {
        const { error } = await applySettingsText(f.text);
        settingsSig = f.sig;
        if (error) {
            syncLog({ file: SETTINGS_FILE }).warn(`Folder sync: ${SETTINGS_FILE} has an error and was not applied: ${error}`);
            return;
        }
        settingsBroken = false;
        signal("receiving");
        syncLog({ file: SETTINGS_FILE }).info(`Folder sync: ${SETTINGS_FILE} changed on disk — reloaded the whole file`);
        await writingAs("receiving", () => exportSettings());
        await persistState();
    }, "folderSync:pollSettings");
    return true;
}

let pollQueued = false;
let lastPollError = "";

/** one poll (skipped when one is already waiting in the queue) */
function pollOnce(): Promise<void> {
    if (!dirHandle || pollQueued) return Promise.resolve();
    pollQueued = true;
    return serial(async () => {
        pollQueued = false;
        await pollNow();
    });
}

/** Test seam: one poll now, ahead of pending storage → disk work (as the watcher or poller may come first). */
export const pollFirst = (): Promise<void> => pollOnce();

/** scan script/data files and apply external diffs; returns `seen` when nothing changed on disk */
async function pollFiles(): Promise<Map<string, FileSig> | undefined> {
    let seen = await scanFolder();
    let events = computeEvents(known, seen);
    if (events.changed.length || events.added.length || events.removed.length) {
        // Brief settle check so multi-file edits on disk batch into one saveScriptsBatch
        // instead of compiling a half-updated bundle.
        for (let i = 0; i < POLL_SETTLE_MAX; i++) {
            await new Promise((r) => setTimeout(r, POLL_SETTLE_MS));
            if (!dirHandle) return;
            const next = await scanFolder();
            const delta = computeEvents(seen, next);
            seen = next;
            if (!delta.changed.length && !delta.added.length && !delta.removed.length) break;
        }
        events = computeEvents(known, seen);
    }
    // the scan becomes what's known only once its changes applied: a pass that fails (storage busy) is tried again
    const before = known;
    known = seen;
    try {
        await applyEvents(events);
    } catch (e) {
        known = before;
        throw e;
    }
    const changed = !!(events.changed.length || events.added.length || events.removed.length);
    if (changed) await persistState();
    return changed ? undefined : seen;
}

async function pollNow(): Promise<void> {
    if (!dirHandle) return;
    const t0 = Date.now();
    try {
        const ts0 = Date.now();
        const settingsChanged = await pollSettings();
        const tSettings = Date.now() - ts0;
        const tf0 = Date.now();
        const cleanSeen = await pollFiles();
        const tFiles = Date.now() - tf0;
        // after the scan: a tweak folder moved on disk has its scripts moved by now, and its data folder with it
        const td0 = Date.now();
        const dataChanged = await pollTweakData();
        const tData = Date.now() - td0;
        lastPollError = "";
        pollRetryMs = 0;
        if (settingsChanged || !cleanSeen || dataChanged) quietPolls = 0;
        else quietPolls++;
        perf.poll(Date.now() - t0, { settings: tSettings, files: tFiles, tweakData: tData, fileCount: known.size });
    } catch (e: any) {
        pollFailed(e, "scanning");
    }
}

/** the wait before a poll that failed runs again (the watcher reports a change once), in ms */
let pollRetryMs = 0;
let pollRetryTimer: ReturnType<typeof setTimeout> | null = null;

/** a poll or watcher batch failed: lost access pauses; anything else (a read that failed) is logged once and polled again */
function pollFailed(e: any, what: string): void {
    if (e?.name === "NotAllowedError" || e?.name === "SecurityError") {
        pause(`Folder sync paused: lost access to "${displayPath}" — open the Editor and click the folder button to re-grant`);
        return;
    }
    const msg = String(e?.message || e);
    // the same failure repeats every poll; report it once
    if (msg !== lastPollError) syncLog().warn(`Folder sync: ${what} "${displayPath}" failed: ${msg}`);
    lastPollError = msg;
    // what it couldn't read is neither applied nor taken as gone: poll again (the watcher won't report it twice)
    if (observerMode === "none" || pollRetryTimer) return;
    pollRetryMs = Math.min(Math.max(pollRetryMs * 2, 1000), 60_000);
    pollRetryTimer = setTimeout(() => {
        pollRetryTimer = null;
        void pollOnce();
    }, pollRetryMs);
}

// ---- FileSystemObserver (Chrome 133+): OS-level watching with zero idle polling ----

type ObserverMode = "none" | "direct" | "offscreen";
let observerMode: ObserverMode = "none";
let directObserver: any = null;
let observerTimer: ReturnType<typeof setTimeout> | null = null;
let observerPending: FsChangeRecord[] = [];
let observerNeedsFull = false;
let observerEpoch = 0;

function clearObserverPending(): void {
    if (observerTimer) clearTimeout(observerTimer);
    observerTimer = null;
    observerPending = [];
    observerNeedsFull = false;
}

function stopObserver(): void {
    observerEpoch++;
    clearObserverPending();
    try {
        directObserver?.disconnect();
    } catch {}
    directObserver = null;
    if (observerMode === "offscreen") {
        try {
            chrome.runtime?.sendMessage?.({ type: "__resFsWatchStop" }, () => void chrome.runtime.lastError);
        } catch {}
    }
    observerMode = "none";
}

function fallbackToPolling(reason: string): void {
    if (!dirHandle) return;
    stopObserver();
    syncLog().warn(`Folder sync: ${reason} — falling back to polling`);
    startPolling();
    void pollOnce();
}

function onObserverRecords(records: FsChangeRecord[]): void {
    if (!dirHandle || observerMode === "none") return;
    if (records.some((r) => r.type === "errored")) {
        fallbackToPolling("FileSystemObserver errored");
        return;
    }
    const relevant = records.filter((r) => !isIgnoredObserverPath(r.path));
    if (!relevant.length) return;
    for (const r of relevant) {
        if (r.type === "unknown" || !r.path || observerPending.length >= 32) {
            observerNeedsFull = true;
            break;
        }
        observerPending.push(r);
    }
    if (observerTimer) clearTimeout(observerTimer);
    observerTimer = setTimeout(() => {
        observerTimer = null;
        void serial(processObserverBatch);
    }, OBSERVER_DEBOUNCE_MS);
}

/**
 * Apply coalesced FileSystemObserver events. Known-file modifications and our
 * own writes take a targeted single-file stat fast path (~1 ms); additions,
 * deletions, moves or unknown events run a full parallel poll (~15 ms).
 */
async function processObserverBatch(): Promise<void> {
    const batch = observerPending;
    const forceFull = observerNeedsFull;
    observerPending = [];
    observerNeedsFull = false;
    if (!dirHandle) return;
    const plan = planObserverBatch(batch, { forceFull, dataFolder, hasKnown: (p) => known.has(p) });
    if (plan.kind === "full-poll") {
        await pollNow();
        return;
    }
    const { checkSettings, modifiedFiles, dataPaths } = plan;
    const t0 = Date.now();
    try {
        let tSettings = 0;
        let tFiles = 0;
        let tData = 0;
        let anyExternal = false;
        if (checkSettings) {
            const ts0 = Date.now();
            if (await pollSettings()) anyExternal = true;
            tSettings = Date.now() - ts0;
        }
        if (modifiedFiles.length) {
            const tf0 = Date.now();
            const entries = await Promise.all(modifiedFiles.map(async (path) => ({ path, sig: await statFile(path) })));
            if (entries.some((e) => !e.sig)) {
                await pollNow();
                return;
            }
            const changed: string[] = [];
            const before = new Map(known);
            for (const { path, sig } of entries) {
                if (sig && !sameSig(known.get(path), sig)) {
                    known.set(path, sig);
                    changed.push(path);
                }
            }
            if (changed.length) {
                anyExternal = true;
                try {
                    await applyEvents({ changed, added: [], removed: [] });
                } catch (e) {
                    // not applied: the next poll sees these files changed again
                    for (const path of changed) {
                        const was = before.get(path);
                        if (was) known.set(path, was);
                        else known.delete(path);
                    }
                    throw e;
                }
                await persistState();
            }
            tFiles = Date.now() - tf0;
        }
        if (dataPaths.length) {
            const td0 = Date.now();
            const checks = await Promise.all(
                dataPaths.map(async (path) => {
                    const tracked = dataSigs.get(path);
                    if (!tracked) return false;
                    return sameSig(tracked, await statFile(path));
                })
            );
            const changed = dataPaths.filter((_, i) => !checks[i]);
            if (changed.length && (await pollTweakData(changed))) anyExternal = true;
            tData = Date.now() - td0;
        }
        lastPollError = "";
        pollRetryMs = 0;
        if (anyExternal) perf.poll(Date.now() - t0, { settings: tSettings, files: tFiles, tweakData: tData, fileCount: modifiedFiles.length || known.size });
    } catch (e: any) {
        pollFailed(e, "watching");
    }
}

async function startObserver(handle: FileSystemDirectoryHandle): Promise<ObserverMode> {
    stopObserver();
    const epoch = observerEpoch;
    const DirectObserver = (globalThis as any).FileSystemObserver;
    if (typeof DirectObserver === "function") {
        try {
            const obs = new DirectObserver((records: any[]) => {
                if (epoch !== observerEpoch) return;
                onObserverRecords(
                    records.map((r) => ({
                        type: String(r?.type || "unknown"),
                        path: Array.isArray(r?.relativePathComponents) ? r.relativePathComponents.join("/") : "",
                        from: Array.isArray(r?.relativePathMovedFrom) ? r.relativePathMovedFrom.join("/") : undefined,
                    }))
                );
            });
            await obs.observe(handle, { recursive: true });
            if (epoch !== observerEpoch) {
                try {
                    obs.disconnect();
                } catch {}
                return "none";
            }
            directObserver = obs;
            observerMode = "direct";
            return "direct";
        } catch (e: any) {
            syncLog().debug(`Folder sync: direct FileSystemObserver unavailable (${e?.message || e})`);
        }
    }
    if (!__FIREFOX__ && typeof chrome !== "undefined" && !!(chrome as any).offscreen && typeof chrome.runtime?.sendMessage === "function") {
        try {
            await sandboxLink().ensure();
            if (epoch !== observerEpoch) return "none";
            const resp = await new Promise<any>((resolve) => {
                chrome.runtime.sendMessage({ type: "__resFsWatchStart", handleKey: "scriptFolder" }, (r: any) => {
                    if (chrome.runtime.lastError) resolve({ ok: false, reason: chrome.runtime.lastError.message });
                    else resolve(r);
                });
            });
            if (epoch !== observerEpoch) {
                if (resp?.ok) chrome.runtime.sendMessage({ type: "__resFsWatchStop" }, () => void chrome.runtime.lastError);
                return "none";
            }
            if (resp?.ok) {
                observerMode = "offscreen";
                return "offscreen";
            }
            syncLog().debug(`Folder sync: offscreen FileSystemObserver unavailable (${resp?.reason || "unknown"})`);
        } catch (e: any) {
            syncLog().debug(`Folder sync: offscreen FileSystemObserver failed (${e?.message || e})`);
        }
    }
    return "none";
}

let checkingObserver = false;
async function checkObserverHealth(): Promise<void> {
    if (!dirHandle || observerMode !== "offscreen" || checkingObserver) return;
    checkingObserver = true;
    try {
        const alive = await new Promise<boolean>((resolve) => {
            chrome.runtime.sendMessage({ type: "__resFsWatchAlive?" }, (r: any) => {
                resolve(!chrome.runtime.lastError && !!r?.alive);
            });
        });
        if (alive || !dirHandle || observerMode !== "offscreen") return;
        syncLog().debug("Folder sync: offscreen FileSystemObserver lost — reconnecting");
        const mode = await startObserver(dirHandle);
        if (mode === "none" && dirHandle) startPolling();
        await pollOnce();
    } finally {
        checkingObserver = false;
    }
}

{
    if (typeof chrome !== "undefined" && chrome.runtime?.onMessage?.addListener) {
        chrome.runtime.onMessage.addListener((msg: any) => {
            if (msg?.type === "__resFsChange" && Array.isArray(msg.records)) onObserverRecords(msg.records);
            return false;
        });
    }
}

function stopPolling(): void {
    if (timer) clearTimeout(timer);
    timer = null;
}

function scheduleNextPoll(): void {
    stopPolling();
    if (!dirHandle || observerMode !== "none") return;
    const delay = quietPolls >= IDLE_AFTER_POLLS ? IDLE_POLL_MS : POLL_MS;
    timer = setTimeout(() => {
        timer = null;
        void pollOnce().finally(() => {
            if (dirHandle && observerMode === "none") scheduleNextPoll();
        });
    }, delay);
}

/** Return to active 1s polling immediately when changes happen on either side. */
function markSyncActive(): void {
    const wasIdle = quietPolls >= IDLE_AFTER_POLLS;
    quietPolls = 0;
    if (wasIdle && dirHandle && timer) scheduleNextPoll();
}

/** stop watching but keep the saved handle so the manager can re-grant */
function pause(reason: string): void {
    halt();
    paused = true;
    const alarms = alarmsApi();
    if (alarms) alarms.clear(SYNC_ALARM);
    broadcastStatus();
    syncLog().warn(reason);
}

function startPolling(): void {
    quietPolls = 0;
    scheduleNextPoll();
}

// ---- background liveness ----
// The service worker (Firefox: the event page) idles out after ~30s, which would kill the poller.
// Any extension API call resets that idle timer, so a 25s keep-alive ping
// holds the SW open while folder sync is active; a 30s alarm is the fallback
// that wakes the SW for a catch-up poll if it is reaped anyway.
const SYNC_ALARM = "folderSyncPoll";
let keepAliveTimer: ReturnType<typeof setInterval> | null = null;

function alarmsApi(): typeof chrome.alarms | null {
    return typeof chrome !== "undefined" && (chrome as any).alarms ? chrome.alarms : null;
}

function startKeepAlive(): void {
    if (keepAliveTimer) return;
    keepAliveTimer = setInterval(() => {
        (globalThis as any).chrome?.runtime?.getPlatformInfo?.(() => void chrome.runtime.lastError);
        if (observerMode === "offscreen") void checkObserverHealth();
    }, 25_000);
}

function stopKeepAlive(): void {
    if (keepAliveTimer) {
        clearInterval(keepAliveTimer);
        keepAliveTimer = null;
    }
}

// registered at module scope so the alarm wakes/dispatches even into a
// freshly started background
{
    const alarms = alarmsApi();
    if (alarms) {
        alarms.onAlarm.addListener((a) => {
            if (a.name !== SYNC_ALARM || !dirHandle) return;
            if (observerMode === "offscreen") void checkObserverHealth();
            else if (observerMode === "none") void pollOnce();
        });
    }
}

async function ensureSyncAlarm(): Promise<void> {
    const alarms = alarmsApi();
    if (!alarms) return;
    alarms.create(SYNC_ALARM, { periodInMinutes: 0.5 });
}

/**
 * Start watching the handle stored in IDB.
 * fresh: the user just picked this folder — two-way initial sync. Otherwise
 * this is a resume (worker restart, permission re-grant): diff against the
 * persisted snapshot so changes made while not watching are applied.
 */
export function startFromStoredHandle(opts: { fresh?: boolean; token?: string } = {}): Promise<boolean> {
    return serial(async () => {
        try {
            return await asPick(opts.token, () => start(opts));
        } catch (e: any) {
            // cancelled: forget the half-synced folder (what was already copied stays, on both sides)
            if (e?.name === "AbortError") {
                await stopNow();
                syncLog().warn("Folder sync: cancelled, the folder is no longer synced");
            } else if (opts.fresh) {
                // This new pick failed. Keep its files, but don't leave a phantom saved link or watcher.
                await stopNow();
            } else {
                pause(`Folder sync could not resume "${displayPath}": ${e?.message || e}`);
            }
            throw e;
        }
    });
}

async function start(opts: { fresh?: boolean }): Promise<boolean> {
    const handle = await loadSavedHandle();
    if (!handle) {
        halt();
        paused = false;
        displayPath = "";
        broadcastStatus();
        return false;
    }
    const resumingSame = !opts.fresh && dirHandle !== null && (timer !== null || observerMode !== "none");
    if (resumingSame) {
        paused = false;
        broadcastStatus();
        return true;
    }
    return whileBusy(() => startWork(handle, opts), "folderSync:start");
}

async function startWork(handle: FileSystemDirectoryHandle, opts: { fresh?: boolean }): Promise<boolean> {
    const t0 = Date.now();
    dirHandle = handle;
    paused = false;
    displayPath = await describeHandle(handle);
    lastPollError = "";
    clashWarned = new Set();
    settingsBroken = false;
    dataHashes = new Map();
    dataBroken = new Set();
    const persisted = opts.fresh ? null : await loadPersistedState();
    if (persisted) {
        known = persisted.files;
        owned = persisted.owned;
        ownedData = persisted.ownedData;
        settingsSig = persisted.settingsSig;
        dataSigs = persisted.dataSigs;
        sdkHash = persisted.sdkHash;
        typingsHashes = persisted.typingsHashes;
    } else {
        if (opts.fresh) {
            owned = new Map(); // a different folder: no merge base
            ownedData = new Map();
        }
        settingsSig = null;
        dataSigs = new Map();
        sdkHash = null;
        typingsHashes = null;
    }
    invalidateTweakTargets();
    const tSettings0 = Date.now();
    dataFolder = await getDataFolder();
    let settingsSynced = false;
    if (!opts.fresh && (await statSettingsFile())) {
        await pollSettings();
        dataFolder = await getDataFolder();
        settingsSynced = true;
    }
    let tSettings = Date.now() - tSettings0;
    checkCancel();
    let tPoll = 0;
    let tReconcile = 0;
    if (opts.fresh) {
        const tr0 = Date.now();
        await initialSync();
        checkCancel();
        await refreshKnown();
        tReconcile = Date.now() - tr0;
    } else {
        let cleanSeen: Map<string, FileSig> | undefined;
        if (persisted) {
            const tp0 = Date.now();
            cleanSeen = await pollFiles(); // catch up on script/data-file changes made while not watching
            tPoll = Date.now() - tp0;
        }
        // reconcile what the snapshot can't see: files whose script is gone
        // (or never existed in this profile) and scripts with no file
        const tr0 = Date.now();
        const out = await initialSync({ skipUnchanged: !!cleanSeen, seen: cleanSeen });
        if (!cleanSeen || out.imported.length || out.written.length || out.conflicts.length) await refreshKnown();
        tReconcile = Date.now() - tr0;
    }
    if (!settingsSynced) {
        const ts2 = Date.now();
        if (await statSettingsFile()) {
            await pollSettings();
            dataFolder = await getDataFolder();
        } else {
            await exportSettings();
        }
        tSettings += Date.now() - ts2;
    }
    // Listen before rendering the initial data folders: a switch while they or the SDK are being
    // written must queue its settings file behind this pass.
    if (!settingsHooked) {
        settingsHooked = true;
        onScriptsChanged(scheduleReconcile);
        storeOwner.onChange((scriptId, name, page) => {
            if (!page && !storeOwner.isLocalNow(scriptId, name)) scheduleDataExport(scriptId);
        });
        chrome.storage.local.onChanged.addListener((c) => {
            if (touchesSettings(c)) scheduleReconcile();
            if (c[DATA_FOLDER_KEY] && dirHandle) void serial(() => whileBusy(async () => renameDataFolders(await getDataFolder()), "folderSync:renameDataFolders"));
            if (c[PACKAGE_TYPINGS_KEY] && dirHandle) void serial(() => whileBusy(async () => {
                const res = await ensurePackageTypingsFiles();
                if (res.changed) {
                    await persistState();
                    syncLog().debug(`Folder sync: typings updated (${res.summary})`);
                }
            }, "folderSync:typings"));
        });
    }
    // the data folders on disk win; then the missing files are written
    checkCancel();
    const td0 = Date.now();
    await pollTweakData();
    exportedSettings = null;
    await exportChangedTweakData();
    await persistState();
    const tData = Date.now() - td0;
    checkCancel();
    const ts0 = Date.now();
    const supportSummary = await ensureSupportFiles();
    const tSupport = Date.now() - ts0;
    const mode = await startObserver(handle);
    if (mode === "none") startPolling();
    startKeepAlive();
    void ensureSyncAlarm();
    broadcastStatus();
    const watchMode = mode === "none" ? "polling" : `FileSystemObserver/${mode}`;
    syncLog().debug(`Folder sync: start timing — ${Date.now() - t0} ms (settings ${tSettings}, poll ${tPoll}, reconcile ${tReconcile}, tweakData ${tData}, support ${tSupport} [${supportSummary}], watch ${watchMode})`);
    syncLog().info(`Folder sync: watching "${displayPath}" (${watchMode})`);
    return true;
}

/** Stop timers and detach handle, keeping persisted state — as when the worker dies (test seam). */
export function halt(): void {
    dirHandle = null;
    if (activityTimer) clearTimeout(activityTimer);
    activityTimer = null;
    activity = "idle";
    stopObserver();
    stopPolling();
    quietPolls = 0;
    if (reconcileTimer) clearTimeout(reconcileTimer);
    reconcileTimer = null;
    pendingReconcile = null;
    if (dataTimer) clearTimeout(dataTimer);
    dataTimer = null;
    pendingDataScripts = null;
    if (pollRetryTimer) clearTimeout(pollRetryTimer);
    pollRetryTimer = null;
    pollRetryMs = 0;
    stopKeepAlive();
}

export function stop(): Promise<void> {
    return serial(stopNow);
}

async function stopNow(): Promise<void> {
    halt();
    invalidateTweakTargets();
    paused = false;
    displayPath = "";
    settingsSig = null;
    dataSigs = new Map();
    dataHashes = new Map();
    dataBroken = new Set();
    known = new Map();
    owned = new Map();
    ownedData = new Map();
    sdkHash = null;
    typingsHashes = null;
    echoTracker.clear();
    rewrite.clear();
    await clearPersistedState();
    const alarms = alarmsApi();
    if (alarms) alarms.clear(SYNC_ALARM);
    await clearSavedHandle();
    broadcastStatus();
}

export function getStatus(): FolderSyncStatus {
    return { active: !!dirHandle, path: displayPath, paused: !dirHandle && paused, activity: dirHandle ? activity : "idle" };
}

/** On background start: reconnect silently if the grant is still valid. Storage that can't be read yet is tried again a few times. */
export function initFromStorage(attempt = 0): Promise<void> {
    return serial(async () => {
        const handle = await loadSavedHandle();
        if (!handle) return;
        displayPath = await describeHandle(handle);
        try {
            if ((await handle.queryPermission({ mode: "readwrite" })) !== "granted") {
                pause(`Folder sync paused: the browser needs permission for "${displayPath}" again — open the Editor and click the folder button to re-grant`);
                return;
            }
            await whileBusy(() => startWork(handle, {}), "folderSync:start");
        } catch (e: any) {
            pause(`Folder sync could not resume "${displayPath}": ${e?.message || e}`);
            if (e?.name === "StorageUnavailableError" && attempt < 5) setTimeout(() => void (!dirHandle && initFromStorage(attempt + 1)), 2000 * 2 ** attempt);
        }
    });
}

/** Test/e2e seam: adopt an arbitrary directory handle (e.g. OPFS). */
export async function adoptHandle(handle: any): Promise<void> {
    await saveHandle(handle);
    await startFromStoredHandle({ fresh: true });
}

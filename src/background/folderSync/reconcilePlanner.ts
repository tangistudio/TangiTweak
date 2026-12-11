/**
 * Pure reconciliation & FileSystemObserver classification helpers for
 * `folderSync.ts`.
 *
 * Zero Chrome APIs, zero FileSystemDirectoryHandle I/O, zero module globals —
 * every decision here can be unit-tested deterministically.
 */
import { API_DTS_FILE, ESLINT_CONFIG_FILE, PACKAGE_JSON_FILE, TSCONFIG_FILE } from "../../shared/generatedFiles";
import { SCHEMA_FILE, SETTINGS_FILE } from "../../shared/settingsJson";
import { BACKUP_DIR, canonicalFileName, isSyncedFile, type Owned } from "./fsAdapter";

/** `from`: a "moved" entry's path before the move */
export type FsChangeRecord = { type: string; path: string; from?: string };

export type ThreeWayDecision =
    | { kind: "in-sync" }
    | { kind: "pull"; conflict: false }
    | { kind: "push"; conflict: false }
    | { kind: "conflict"; winner: "file" | "script" };

/**
 * Pure 3-way merge decision between disk content hash (`diskHash`), storage
 * content hash (`storedHash`), and the last agreed merge base (`baseHash`).
 * When both sides diverged from `baseHash`, the newer mtime wins.
 */
export function classifyThreeWay(
    diskHash: string,
    storedHash: string,
    baseHash: string | null,
    diskMtime: number,
    storedMtime: number
): ThreeWayDecision {
    if (diskHash === storedHash) return { kind: "in-sync" };
    if (baseHash === storedHash) return { kind: "pull", conflict: false };
    if (baseHash === diskHash) return { kind: "push", conflict: false };
    return { kind: "conflict", winner: diskMtime > storedMtime ? "file" : "script" };
}

/** Whether a FileSystemObserver path is editor/OS noise or generated support files. */
export function isIgnoredObserverPath(path: string): boolean {
    if (!path) return false;
    if (path.endsWith(".crswap") || path === ".DS_Store" || path.endsWith("/.DS_Store")) return true;
    const seg0 = path.split("/", 1)[0];
    if (seg0 === ".git" || seg0 === ".tangitweak" || seg0 === BACKUP_DIR || seg0 === "node_modules" || seg0 === "__tests__") return true;
    if (path === TSCONFIG_FILE || path === ESLINT_CONFIG_FILE || path === PACKAGE_JSON_FILE || path === SCHEMA_FILE || path === API_DTS_FILE) return true;
    return false;
}

export function isTweakDataPath(path: string, dataFolder: string): boolean {
    return path.startsWith(`${dataFolder}/`) || path.includes(`/${dataFolder}/`);
}

export type ObserverBatchPlan =
    | { kind: "full-poll" }
    | {
          kind: "targeted";
          checkSettings: boolean;
          modifiedFiles: string[];
          dataPaths: string[];
      };

/**
 * Classifies a debounced batch of `FileSystemObserver` records into either a
 * targeted single-file stat fast path or a full parallel directory poll.
 */
export function planObserverBatch(
    batch: readonly FsChangeRecord[],
    opts: {
        forceFull: boolean;
        dataFolder: string;
        hasKnown: (path: string) => boolean;
    }
): ObserverBatchPlan {
    if (opts.forceFull) return { kind: "full-poll" };
    let checkSettings = false;
    const modifiedFiles = new Set<string>();
    const dataPaths = new Set<string>();
    for (const r of batch) {
        // moved out of a data folder: that folder lost a file
        if (r.from && isTweakDataPath(r.from, opts.dataFolder) && !isIgnoredObserverPath(r.from)) dataPaths.add(r.from);
        if (r.path === SETTINGS_FILE) {
            checkSettings = true;
            continue;
        }
        if (isTweakDataPath(r.path, opts.dataFolder)) {
            dataPaths.add(r.path);
            continue;
        }
        const maybeOwnWrite = r.type === "modified" || r.type === "appeared" || r.type === "moved";
        if (maybeOwnWrite && isSyncedFile(r.path) && opts.hasKnown(r.path)) {
            modifiedFiles.add(r.path);
            continue;
        }
        return { kind: "full-poll" };
    }
    return {
        kind: "targeted",
        checkSettings,
        modifiedFiles: [...modifiedFiles],
        dataPaths: [...dataPaths],
    };
}

/** the script owning a file: by the recorded ownership, else by name */
export function findScriptOwner<T extends { id: string; meta: { name: string } }>(
    file: string,
    scripts: readonly T[],
    owned: ReadonlyMap<string, Owned>
): T | undefined {
    for (const [id, rec] of owned) {
        if (rec.file !== file) continue;
        const s = scripts.find((x) => x.id === id);
        if (s) return s;
    }
    return (
        scripts.find((s) => canonicalFileName(s.meta.name) === file && !owned.has(s.id)) ??
        scripts.find((s) => canonicalFileName(s.meta.name) === file)
    );
}

/** another script's file differs from `file` only by case (a clash on macOS/Windows) */
export function findCaseClash<T extends { id: string; meta: { name: string } }>(
    file: string,
    scripts: readonly T[],
    except?: string
): T | undefined {
    const key = file.toLowerCase();
    return scripts.find((s) => s.id !== except && canonicalFileName(s.meta.name).toLowerCase() === key);
}

/** the data file owning a path: by recorded ownership, else by case-insensitive path */
export function findDataOwner<T extends { id: string; path: string }>(
    file: string,
    files: readonly T[],
    ownedData: ReadonlyMap<string, Owned>
): T | undefined {
    for (const [id, rec] of ownedData) {
        if (rec.file !== file) continue;
        const d = files.find((x) => x.id === id);
        if (d) return d;
    }
    const key = file.toLowerCase();
    return (
        files.find((d) => d.path.toLowerCase() === key && !ownedData.has(d.id)) ??
        files.find((d) => d.path.toLowerCase() === key)
    );
}

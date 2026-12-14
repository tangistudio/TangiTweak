/**
 * Stateless FileSystem Access I/O helpers, bounded-concurrency folder scanning,
 * and stale-echo suppression for `folderSync.ts`.
 *
 * Keeping raw filesystem mechanics separate from reconciliation policy allows
 * scanning, pooling, and echo filtering to be tested and evolved independently.
 */
import { contentHash, type FileSig } from "../../shared/folderSync";
import { logger } from "../../shared/debugLog";
import { isBundlePackageJson, MANIFEST_FILE } from "../../shared/packageMetadata";
import { bytesToImageDataUrl, imageDataUrlToBytes, isDataSpec, isImageDataPath } from "../../shared/scriptImports";
import { folderPathProblem, isConfigJsonPath, isGitignorePath, isScriptFilePath, scriptFileName, scriptNameFromFile } from "../../shared/scriptName";
import type { ProgressReporter } from "../engine/progress";

export const BACKUP_DIR = ".tangitweak-backup";
export const SCAN_CONCURRENCY = 24;
export const SUPPORT_CONCURRENCY = 16;

/** `known` signature of a folder (they only appear and vanish) */
export const FOLDER_SIG: FileSig = { lastModified: 0, size: 0 };

/** a script's (data file's) file and the content hash both sides last agreed on */
export type Owned = { file: string; hash: string };

export const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** canonical script file name for a display name */
export function canonicalFileName(name: string): string {
    return scriptFileName(name);
}

export const isScriptFile = isScriptFilePath;

export const isDataFile = (path: string) =>
    (isDataSpec(path) && !isConfigJsonPath(path) && !baseName(path).startsWith(".")) ||
    (isGitignorePath(path) && path.includes("/"));

export const isSyncedFile = (path: string) => isScriptFile(path) || isDataFile(path);

export function displayNameFromFile(fileName: string): string {
    return scriptNameFromFile(fileName);
}

export const sameSig = (a: FileSig | null | undefined, b: FileSig | null | undefined): boolean =>
    !!a && !!b && a.lastModified === b.lastModified && a.size === b.size;

/**
 * Tracks our own recent writes so slow or cloud-backed drives reporting an
 * earlier write back after a newer one (two quick saves) are treated as stale
 * echoes rather than external edits.
 */
export interface EchoTracker {
    note(file: string, content: string, now?: number): void;
    isStaleEcho(file: string, hash: string, now?: number): boolean;
    clear(): void;
}

export function createEchoTracker(echoWindowMs = 60_000): EchoTracker {
    const recent = new Map<string, { hash: string; at: number }[]>();
    return {
        note(file, content, now = Date.now()) {
            const list = (recent.get(file) ?? []).filter((w) => now - w.at < echoWindowMs).slice(-7);
            list.push({ hash: contentHash(content), at: now });
            recent.set(file, list);
        },
        isStaleEcho(file, hash, now = Date.now()) {
            return !!recent.get(file)?.some((w) => w.hash === hash && now - w.at < echoWindowMs);
        },
        clear() {
            recent.clear();
        },
    };
}

/** a folder with a tweak's package.json (its data folder isn't scanned) */
export async function isTweakDir(handle: any): Promise<boolean> {
    try {
        return isBundlePackageJson(await (await (await handle.getFileHandle(MANIFEST_FILE)).getFile()).text());
    } catch {
        return false;
    }
}

/** the folder holding `path` (relative to `root`); missing folders are created when `create` */
export async function parentDir(path: string, create: boolean, root: any): Promise<any> {
    let d = root;
    for (const seg of path.split("/").slice(0, -1)) d = await d.getDirectoryHandle(seg, create ? { create: true } : undefined);
    return d;
}

export async function fileHandleAt(path: string, create: boolean, root: any): Promise<any> {
    return (await parentDir(path, create, root)).getFileHandle(baseName(path), create ? { create: true } : undefined);
}

export async function readDiskContent(fileName: string, root: any): Promise<string> {
    const f = await (await fileHandleAt(fileName, false, root)).getFile();
    if (isImageDataPath(fileName)) {
        const bytes = typeof f.arrayBuffer === "function" ? new Uint8Array(await f.arrayBuffer()) : new TextEncoder().encode(await f.text());
        return bytesToImageDataUrl(fileName, bytes);
    }
    return await f.text();
}

/**
 * The entry isn't there (or isn't the kind asked for): what a caller may
 * take as "no such file". Anything else (no permission, a read that failed)
 * says nothing about the file, and must not be taken as its deletion.
 */
export const isMissing = (e: unknown): boolean => {
    const name = (e as any)?.name;
    return name === "NotFoundError" || name === "TypeMismatchError";
};

/** the file's signature, or null when it isn't there; other failures throw */
export async function statFileIn(fileName: string, root: any): Promise<FileSig | null> {
    try {
        const f = await (await fileHandleAt(fileName, false, root)).getFile();
        return { lastModified: f.lastModified, size: f.size };
    } catch (e) {
        if (isMissing(e)) return null;
        throw e;
    }
}

export async function folderExistsIn(path: string, root: any): Promise<boolean> {
    try {
        await parentDir(path + "/x", false, root);
        return true;
    } catch {
        return false;
    }
}

/**
 * List script files (every .ts file; .d.ts files are ignored), data files
 * (.json, except tooling config) and folders (key ending in "/"), by path,
 * recursively. Dot-entries and node_modules are skipped.
 */
export async function scanFolderTree(
    handle: any,
    opts: {
        dataFolder: string;
        checkCancel: () => void;
        prefix?: string;
        seen?: Map<string, FileSig>;
        progress?: ProgressReporter;
    }
): Promise<Map<string, FileSig>> {
    const seen = opts.seen ?? new Map<string, FileSig>();
    const prefix = opts.prefix ?? "";
    let inFlight = 0;
    const waiters: (() => void)[] = [];
    const limit = async <T>(fn: () => Promise<T>): Promise<T> => {
        if (inFlight >= SCAN_CONCURRENCY) await new Promise<void>((r) => waiters.push(r));
        inFlight++;
        try {
            return await fn();
        } finally {
            inFlight--;
            waiters.shift()?.();
        }
    };

    const walk = async (dir: any, pfx: string): Promise<void> => {
        const subdirs: { entry: any; path: string }[] = [];
        const files: { entry: any; path: string }[] = [];
        let hasManifest = false;
        await limit(async () => {
            for await (const entry of dir.values()) {
                opts.checkCancel();
                const path = pfx + entry.name;
                if (entry.kind === "directory") {
                    if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "__tests__" || folderPathProblem(path)) continue;
                    subdirs.push({ entry, path });
                } else if (entry.kind === "file") {
                    if (entry.name === MANIFEST_FILE) hasManifest = true;
                    if (isSyncedFile(path)) files.push({ entry, path });
                }
            }
        });
        let tweakDir: boolean | null = null;
        const tasks: Promise<void>[] = [];
        for (const { entry, path } of files) {
            tasks.push(
                limit(async () => {
                    opts.checkCancel();
                    let f: File;
                    try {
                        f = await entry.getFile();
                    } catch (e: any) {
                        // removed/renamed between listing and reading (editor atomic save)
                        if (e?.name === "NotFoundError") return;
                        throw e;
                    }
                    seen.set(path, { lastModified: f.lastModified, size: f.size });
                    opts.progress?.step("listing", seen.size);
                })
            );
        }
        for (const { entry, path } of subdirs) {
            if (entry.name === opts.dataFolder && hasManifest) {
                tweakDir ??= await limit(() => isTweakDir(dir));
                if (tweakDir) continue;
            }
            seen.set(path + "/", FOLDER_SIG);
            tasks.push(walk(entry, path + "/"));
        }
        await Promise.all(tasks);
    };

    await walk(handle, prefix);
    return seen;
}

/** keep a copy of a version about to be overwritten (both sides had changed) — at the same relative path in the backup folder */
export async function backupFileIn(root: any, fileName: string, content: string, why: string): Promise<void> {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const dot = fileName.lastIndexOf(".");
    const name = dot > fileName.lastIndexOf("/") + 1 ? `${fileName.slice(0, dot)} ${stamp}${fileName.slice(dot)}.bak` : `${fileName} ${stamp}.bak`;
    try {
        const d = await parentDir(name, true, await root.getDirectoryHandle(BACKUP_DIR, { create: true }));
        const w = await (await d.getFileHandle(baseName(name), { create: true })).createWritable();
        await w.write(isImageDataPath(fileName) ? (imageDataUrlToBytes(content) as BlobPart) : content);
        await w.close();
        logger("sync", { file: `${BACKUP_DIR}/${name}` }).warn(`Folder sync: ${why} — the other version was saved to ${BACKUP_DIR}/${name}`);
    } catch (e: any) {
        logger("sync").warn(`Folder sync: ${why} — keeping a backup failed: ${e?.message || e}`);
    }
}

export function makeDirLookup(root: any): (dir: string) => Promise<any> {
    const cache = new Map<string, Promise<any>>([["", Promise.resolve(root)]]);
    const get = (dir: string): Promise<any> => {
        const hit = cache.get(dir);
        if (hit) return hit;
        const i = dir.lastIndexOf("/");
        const parent = i === -1 ? "" : dir.slice(0, i);
        const name = i === -1 ? dir : dir.slice(i + 1);
        const p = get(parent).then((d) => d.getDirectoryHandle(name, { create: true }));
        cache.set(dir, p);
        return p;
    };
    return get;
}

export async function runPool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
    if (!items.length) return;
    let i = 0;
    await Promise.all(
        Array.from({ length: Math.min(limit, items.length) }, async () => {
            while (i < items.length) await fn(items[i++]);
        })
    );
}

export async function ensureFileIn(
    getDir: (dir: string) => Promise<any>,
    path: string,
    text: string,
    onWrite: () => void
): Promise<boolean> {
    try {
        const i = path.lastIndexOf("/");
        const dir = await getDir(i === -1 ? "" : path.slice(0, i));
        const name = i === -1 ? path : path.slice(i + 1);
        try {
            const existing = await (await dir.getFileHandle(name)).getFile();
            if ((await existing.text()) === text) return true;
        } catch {
            // missing → write below
        }
        const fh = await dir.getFileHandle(name, { create: true });
        const w = await fh.createWritable();
        await w.write(text);
        await w.close();
        onWrite();
        return true;
    } catch (e: any) {
        logger("sync", { file: path }).warn(`Folder sync: writing "${path}" failed: ${e?.message || e}`);
        return false;
    }
}

export function filesFingerprint(entries: Iterable<[string, string]>): string {
    return contentHash(
        [...entries]
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([p, t]) => `${p}\0${contentHash(t)}`)
            .join("\n")
    );
}

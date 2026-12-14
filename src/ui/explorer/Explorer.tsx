import { useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { useSnapshot } from "valtio";
import { isInFolder } from "../../shared/folders";
import { scriptHealth } from "../../shared/scriptHealth";
import { folderOf, isDataSpec, isImageDataPath, isMarkdownPath, isSvgPath } from "../../shared/scriptImports";
import { cleanScriptName, fileExtension, isTsxName, scriptFileName, scriptNameFromInput } from "../../shared/scriptName";
import { baseName, dropPlan, explorerTree, folderRowId, isFolderRowId, joinPath, targetFolder, type TreeRow } from "../explorerTree";
import { actions } from "../shell/actions";
import {
    actionRows,
    navIds,
    clearSel,
    collapseAll,
    cursorId,
    everyFolder,
    explorer,
    explorerIds,
    isVirtualRootId,
    moveFocus,
    selectableIds,
    selectRange,
    setFolderExpanded,
    setSel,
    setSubtreeExpanded,
    setFilter,
    endFilter,
    speedSearch,
    SETTINGS_LABEL,
    SETTINGS_ID,
    startRename,
    toggleSel,
    treeRow,
    isTweakDataId,
    isTweakStorePath,
    isTweakStoresId,
    tweakDataId,
    setStoresOpen,
    tweakDataGroups,
    tweakDataPathOf,
    tweakStoresId,
    tweakStoresRootOf,
    visibleRows,
    type MenuItem,
    type NewKind,
} from "../state/explorer";
import { showContextMenu } from "./ContextMenu";
import { tabs } from "../state/tabs";
import { NameInput } from "./NameInput";
import { FileIcon, indent } from "./icons";
import { isMacPlatform, keyHint } from "../shortcuts";
import { packageOf, packages, packageTitle } from "../state/packages";
import { openInstall } from "../state/dialogs";
import { tweakFolders } from "../../shared/newTweak";
import { NEEDS_REWRITE } from "../../shared/tweakBundle";
import { sourcePageUrl } from "../../shared/packageSource";
import { packagesApi } from "../install/api";
import { packageName, resolveWorkspaceIcons, updateSource, type InstalledPackage } from "../../shared/packageModel";
import { MANIFEST_FILE } from "../../shared/packageMetadata";

/** the path the explorer's Copy Path copies (a script's is its file's) */
const rowFilePath = (row: TreeRow): string => (row.kind === "script" ? scriptFileName(row.path) : row.path);

/** a store row's `.tweak/stores` row (undefined: not a store) */
const tweakStoresIdOf = (id: string): string | undefined => {
    const d = explorer.tweakData.find((x) => tweakDataId(x.path) === id);
    return d && isTweakStorePath(d.root, d.path) ? tweakStoresId(d.root) : undefined;
};
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** a new data file's path: `.json` unless it names an `.svg` or image extension */
const withJson = (path: string): string => (isDataSpec(path) ? path : path + ".json");

const copy = (text: string, done: string): void => void navigator.clipboard?.writeText(text).then(() => actions.status(done));

const pkgLabel = (p: InstalledPackage): string => `“${packageName(p)}”`;

/** run a package action; its failure shows in the status bar */
function pkgAction(fn: () => Promise<unknown>, done?: string): void {
    fn().then(
        () => done && actions.status(done),
        (e) => actions.status(String(e?.message || e), "error")
    );
}

async function checkUpdates(p?: InstalledPackage): Promise<void> {
    actions.status(p ? `checking ${pkgLabel(p)} for updates…` : "checking installed scripts for updates…");
    const before = p ? packages.byId[p.id] : undefined;
    const all = await packagesApi.check(p?.id);
    const after = p ? all[p.id] : undefined;
    if (p && after?.lastError) actions.status(`checking ${pkgLabel(p)} failed: ${after.lastError}`, "error");
    else if (p && after?.pending) openInstall({ update: p.id });
    else if (p) actions.status(after && before && after.updatedAt > before.updatedAt ? `updated ${pkgLabel(p)}` : `${pkgLabel(p)} is up to date`);
    else actions.status("checked installed scripts for updates");
}

/** a package's items in a menu on one of its rows */
function packageMenu(p: InstalledPackage): MenuItem[] {
    const from = updateSource(p);
    const src = [p.source, from].map((u) => (!/\.zip([?#]|$)/i.test(u) ? sourcePageUrl(u) : null)).find(Boolean) ?? "";
    return [
        ...(p.pending ? [{ label: "Review Update…", run: () => openInstall({ update: p.id }) }] : []),
        ...(from ? [{ label: "Check for Updates", run: () => pkgAction(() => checkUpdates(p)) }] : []),
        ...(from ? [{ label: p.autoUpdate ? "Turn Auto-Update Off" : "Turn Auto-Update On", run: () => pkgAction(() => packagesApi.setAutoUpdate(p.id, !p.autoUpdate), `auto-update ${p.autoUpdate ? "off" : "on"} for ${pkgLabel(p)}`) }] : []),
        ...(p.previous ? [{ label: `Roll Back to ${p.previous.metadata.version || "the Previous Version"}`, run: () => pkgAction(() => packagesApi.rollback(p.id), `rolled ${pkgLabel(p)} back (auto-update is off now)`) }] : []),
        ...(src ? [{ label: "Open Source Page", run: () => void chrome.tabs.create({ url: src }) }] : []),
        { label: "Forget Package (Keep Files)", run: () => pkgAction(() => packagesApi.forget(p.id), `${pkgLabel(p)} won't update anymore`) },
        null,
    ];
}

const expandAllMenuItems = (folders: string[]): MenuItem[] => {
    const mac = isMacPlatform();
    return [
        {
            label: "Expand All",
            key: keyHint(mac ? "Alt+→" : "Ctrl+→"),
            run: () => {
                explorer.sectionOpen = true;
                folders.forEach((f) => setSubtreeExpanded(f, true));
            },
        },
        { label: "Fold All", key: keyHint(mac ? "Alt+←" : "Ctrl+←"), run: () => folders.forEach((f) => setSubtreeExpanded(f, false)) },
        null,
    ];
};

function newItemsMenu(folder: string): MenuItem[] {
    const inTweak = [...localPackageFolders(explorer.dataFiles).keys()].some((f) => folder === f || folder.startsWith(f + "/"));
    return [
        { label: "New Tweak…", run: () => actions.startCreate("tweak", folder) },
        ...(inTweak ? [{ label: "New Module…", run: () => actions.startCreate("script", folder) }] : []),
        { label: "New JSON File…", run: () => actions.startCreate("data", folder) },
        { label: "New Folder…", run: () => actions.startCreate("folder", folder) },
    ];
}

function installMenu(): MenuItem[] {
    return [
        { label: "Install Tweak…", run: () => openInstall() },
        ...(Object.values(packages.byId).some((p) => updateSource(p) && p.autoUpdate) ? [{ label: "Check for Tweak Updates", run: () => pkgAction(() => checkUpdates()) }] : []),
    ];
}

/** the root's menu: the empty space below the tree and the TangiTweak header */
function rootMenu(): MenuItem[] {
    return [...(everyFolder().length ? expandAllMenuItems([""]) : []), ...newItemsMenu(""), null, ...installMenu()];
}

function onHeaderContextMenu(e: MouseEvent<HTMLDivElement>): void {
    e.preventDefault();
    clearSel();
    showContextMenu(e.clientX, e.clientY, rootMenu());
}

/** open `id` unless it's already the open file */
/** folders holding a tweak's package.json: tweaks (shared/newTweak) */
const localPackageFolders = (dataFiles: readonly { path: string; text: string }[]): Map<string, string> => tweakFolders(dataFiles);

/** what Export Package… on a folder starts from: its package.json (or an installed package's); else undefined */
function packageStartOf(folder: string): string | undefined {
    const manifest = localPackageFolders(explorer.dataFiles).get(folder);
    if (manifest) return manifest;
    const p = Object.values(packages.byId).find((x) => x.folder === folder);
    return p ? `${folder}/${p.files[MANIFEST_FILE] ? MANIFEST_FILE : p.entries[0]}` : undefined;
}

const open = (id: string): void => {
    if (id !== explorer.selectedId || explorer.typingsShown) actions.select(id);
};

/** The explorer section: its header (with the New… and Collapse buttons) and the tree. */
export function ExplorerSection() {
    const snap = useSnapshot(explorer, { sync: true });
    const button = (run: () => void) => (e: MouseEvent) => {
        e.stopPropagation(); // not a click on the section header
        run();
    };
    return (
        <>
            <div id="explorer-section" role="button" tabIndex={-1} aria-expanded={snap.sectionOpen} title="TangiTweak scripts, data files and folders" onClick={() => void (explorer.sectionOpen = !explorer.sectionOpen)} onContextMenu={onHeaderContextMenu}>
                <span className="chevron" aria-hidden="true" />
                <span className="section-title">TangiTweak</span>
                <div className="section-actions">
                    <button id="btn-new" title="New Tweak… (a folder with a package.json and an index.ts)" aria-label="New Tweak" onClick={button(() => actions.startCreate("tweak"))}>
                        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" strokeWidth="1.1" d="M9.5 1.5h-6v13h5M9.5 1.5l3 3v4M9.5 1.5v3h3M12.5 10.5v5M10 13h5" /></svg>
                    </button>
                    {" "}
                    <button id="btn-new-json" title="New JSON File… (a data file)" aria-label="New JSON File" onClick={button(() => actions.startCreate("data"))}>
                        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" strokeWidth="1.1" d="M5 2.5c-1.5 0-1.5 1-1.5 2.2s0 2-1.5 2.3c1.5.3 1.5 1.1 1.5 2.3s0 2.2 1.5 2.2M10 13.5v-5M7.5 11h5" /><path fill="none" stroke="currentColor" strokeWidth="1.1" d="M11 2.5c1.5 0 1.5 1 1.5 2.2v1.3" /></svg>
                    </button>
                    {" "}
                    <button id="btn-new-folder" title="New Folder…" aria-label="New Folder" onClick={button(() => actions.startCreate("folder"))}>
                        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinejoin="round" d="M8.5 13.5h-7v-10h4.3l1.5 1.5h7.2v3.5M12 9.5v5M9.5 12h5" /></svg>
                    </button>
                    {" "}
                    <button id="btn-install" title="Install Tweak… (from a URL, GitHub, a gist, a folder or a zip; or drop one on the Explorer)" aria-label="Install Tweak" onClick={button(() => openInstall())}>
                        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinejoin="round" strokeLinecap="round" d="M3 1.5h6.5l3.5 3.5v9.5H3zM9.5 1.5V5H13M6.5 6v5.5M4.5 9.5l2 2 2-2" /><circle cx="10.5" cy="11.2" r="1.2" fill="none" stroke="currentColor" strokeWidth="1.1" /></svg>
                    </button>
                    {" "}
                    <button id="btn-collapse-all" title="Collapse Folders in Explorer" aria-label="Collapse Folders in Explorer" onClick={button(collapseAll)}>
                        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" strokeWidth="1.1" d="M4.5 3.5h9v9M2.5 5.5h9v9h-9zM4.5 10h5" /></svg>
                    </button>
                </div>
            </div>
            <ExplorerTree />
        </>
    );
}

/** IntelliJ's speed search: typing filters the tree; true when the key was the search's */
function speedSearchKey(e: KeyboardEvent<HTMLUListElement>): boolean {
    const q = explorer.filter;
    const mod = e.metaKey || e.ctrlKey;
    if (e.nativeEvent.isComposing) return false;
    if (e.key.length === 1 && !mod && !e.altKey && (q || e.key !== " ")) setFilter(q + e.key);
    else if (q && e.key === "Backspace" && !mod) setFilter(e.altKey ? q.replace(/\S*\s*$/, "") : q.slice(0, -1));
    else if (q && e.key === "Escape") endFilter();
    else {
        if (!(q && e.key === "Enter")) return false;
        // Enter: the whole tree again, with the match opened (a folder: shown open)
        const row = treeRow(cursorId());
        endFilter();
        if (row?.kind !== "folder") return false;
        setFolderExpanded(row.path, true);
    }
    e.preventDefault();
    e.stopPropagation();
    return true;
}

/** the tree's keys (VS Code's) */
function onKeyDown(e: KeyboardEvent<HTMLUListElement>): void {
    if (e.target !== e.currentTarget) return; // the inline name input handles its own keys
    if (speedSearchKey(e)) return;
    const ids = navIds();
    const cur = cursorId() ?? ids[0];
    const i = Math.max(0, ids.indexOf(cur));
    const rows = visibleRows();
    const row = isVirtualRootId(cur) ? undefined : rows.find((r) => r.id === cur);
    const mod = e.metaKey || e.ctrlKey;
    const mac = isMacPlatform();
    const deep = mac ? e.altKey && !mod && !e.shiftKey : e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
    const plain = !mod && !e.altKey && !e.shiftKey;
    let handled = true;
    const nav: Record<string, string> = { ArrowDown: ids[Math.min(i + 1, ids.length - 1)], ArrowUp: ids[Math.max(i - 1, 0)], Home: ids[0], PageUp: ids[0], End: ids[ids.length - 1], PageDown: ids[ids.length - 1] };
    if (e.key in nav && e.shiftKey && !mod && !isVirtualRootId(nav[e.key])) selectRange(nav[e.key]);
    else if (e.key in nav) {
        clearSel();
        moveFocus(nav[e.key]);
    } else if (e.key.toLowerCase() === "a" && mod && !e.shiftKey && !e.altKey) {
        setSel(selectableIds());
        moveFocus(cur);
    } else if (isTweakStoresId(cur) && plain && ["ArrowRight", "ArrowLeft", "Enter", " "].includes(e.key)) {
        const root = tweakStoresRootOf(cur);
        const isOpen = explorer.openStores.has(root);
        if (e.key === "ArrowRight" && isOpen) moveFocus(ids[i + 1]);
        else setStoresOpen(root, e.key === "ArrowRight" ? true : e.key === "ArrowLeft" ? false : !isOpen);
    } else if (e.key === "ArrowLeft" && plain && isTweakDataId(cur) && tweakStoresIdOf(cur)) {
        moveFocus(tweakStoresIdOf(cur)!);
    } else if ((e.key === "ArrowRight" || e.key === "ArrowLeft") && deep) {
        const expand = e.key === "ArrowRight";
        const dirs = cur && explorer.sel.size > 1 && explorer.sel.has(cur) ? actionRows(cur).filter((r) => r.kind === "folder").map((r) => r.path) : [];
        if (dirs.length) dirs.forEach((d) => setSubtreeExpanded(d, expand));
        else setSubtreeExpanded(targetFolder(row), expand);
    } else if (e.key === "ArrowRight" && plain) {
        // expand, or (expanded) go to the first child
        if (row?.kind === "folder" && !row.expanded) setFolderExpanded(row.path, true);
        else if (row?.kind === "folder" && (rows.find((r) => r.id === ids[i + 1])?.depth ?? -1) > row.depth) moveFocus(ids[i + 1]);
    } else if (e.key === "ArrowLeft" && plain) {
        // collapse, or go to the parent folder
        if (row?.kind === "folder" && row.expanded) setFolderExpanded(row.path, false);
        else if (row && folderOf(row.path)) moveFocus(folderRowId(folderOf(row.path)));
    } else if ((e.key === "Enter" || e.key === " ") && !mod) {
        if (row?.kind === "folder") setFolderExpanded(row.path, !row.expanded);
        else {
            open(cur);
            // Enter: opens and focuses, in a tab that stays; Space just opens (preview)
            if (e.key === "Enter") {
                actions.pinTab(cur);
                actions.focusEditor();
            }
        }
    } else if (e.key === "F2" && row) startRename(cur, true);
    else if ((e.key === "Delete" || (e.key === "Backspace" && e.metaKey)) && row) actions.deleteRows(actionRows(cur));
    else if (e.key === "Escape" && explorer.sel.size > 1) {
        clearSel();
        moveFocus(cur);
    } else if (e.key === "Escape") actions.focusEditor();
    else handled = false;
    if (handled) {
        e.preventDefault();
        e.stopPropagation();
    }
}

/** ⌘/Ctrl-click and Shift-click select (without opening); a plain click selects just its row */
function onClickCapture(e: MouseEvent<HTMLUListElement>): void {
    const target = e.target as HTMLElement;
    if (target.closest("input, .btn-del, .err-ind, .pkg-ind.pending")) return;
    const id = target.closest<HTMLElement>("li.script-item:not(.creating)")?.dataset.id;
    if (!id) return;
    const mod = e.metaKey || e.ctrlKey;
    if (!isVirtualRootId(id) && (mod || e.shiftKey)) {
        e.stopPropagation();
        e.preventDefault();
        if (e.shiftKey) selectRange(id, mod);
        else toggleSel(id);
        return;
    }
    setSel(isVirtualRootId(id) ? [] : [id], null);
}

function onContextMenu(e: MouseEvent<HTMLUListElement>): void {
    if ((e.target as HTMLElement).closest("input")) return;
    e.preventDefault();
    const id = (e.target as HTMLElement).closest<HTMLElement>("li.script-item")?.dataset.id;
    if (!(id && explorer.sel.size > 1 && explorer.sel.has(id))) clearSel();
    if (id && explorer.sel.size > 1) {
        // on a multi-selection: what applies to all of it
        moveFocus(id);
        const rows = actionRows(id);
        const dirs = rows.filter((r) => r.kind === "folder").map((r) => r.path);
        const paths = rows.map(rowFilePath).join("\n");
        showContextMenu(e.clientX, e.clientY, [
            ...(dirs.length === rows.length ? expandAllMenuItems(dirs) : []),
            { label: "Copy Paths", run: () => copy(paths, `copied ${plural(rows.length, "path")}`) },
            null,
            { label: `Delete ${rows.length} Items`, key: "Delete", run: () => actions.deleteRows(rows) },
        ]);
        return;
    }
    if (id && isTweakStoresId(id)) {
        moveFocus(id);
        const root = tweakStoresRootOf(id);
        const isOpen = explorer.openStores.has(root);
        showContextMenu(e.clientX, e.clientY, [{ label: isOpen ? "Collapse" : "Expand", run: () => setStoresOpen(root, !isOpen) }, null, { label: "Copy Path", run: () => copy(`${root}.tweak/stores`, `copied ${root}.tweak/stores`) }]);
        return;
    }
    if (id && isTweakDataId(id)) {
        moveFocus(id);
        const path = tweakDataPathOf(id);
        showContextMenu(e.clientX, e.clientY, [
            { label: "Open", key: "Enter", run: () => open(id) },
            null,
            { label: "Copy Path", run: () => copy(path, `copied ${path}`) },
            null,
            { label: "Delete (Back to Defaults)", run: () => actions.resetTweakData(path) },
        ]);
        return;
    }
    if (!id || isVirtualRootId(id)) {
        // settings.json and the empty space below the tree: the root
        if (id) moveFocus(id);
        showContextMenu(e.clientX, e.clientY, id ? [{ label: "Open", key: "Enter", run: () => open(id) }, null, ...newItemsMenu(""), null, ...installMenu()] : rootMenu());
        return;
    }
    const row = treeRow(id);
    if (!row) return;
    moveFocus(id);
    const script = row.kind === "script" ? explorer.scripts.find((s) => s.id === id) : undefined;
    const pkg = packageOf(row);
    const exportStart = row.kind === "folder" ? packageStartOf(row.path) : undefined;
    showContextMenu(e.clientX, e.clientY, [
        ...(row.kind === "folder" ? expandAllMenuItems([row.path]) : [{ label: "Open", key: "Enter", run: () => open(id) }, null]),
        ...(pkg ? packageMenu(pkg) : []),
        ...(script?.role === "entry" ? [{ label: script.enabled ? "Disable" : "Enable", run: () => actions.setScriptEnabled(script.id, !script.enabled) }, null] : []),
        ...(exportStart ? [{ label: "Export Package…", run: () => actions.exportPackage(exportStart) }, null] : []),
        ...newItemsMenu(targetFolder(row)),
        null,
        { label: "Copy Path", run: () => copy(rowFilePath(row), `copied ${rowFilePath(row)}`) },
        null,
        { label: "Rename…", key: "F2", run: () => startRename(id, true) },
        { label: "Delete", key: "Delete", run: () => actions.deleteRows([row]) },
    ]);
}

/** a double-click on a file's name renames it (a folder's clicks toggle it: rename it with F2) */
function onDoubleClick(e: MouseEvent<HTMLUListElement>): void {
    const li = (e.target as HTMLElement).closest<HTMLElement>("li.script-item");
    const id = li?.dataset.id;
    if (!id || isVirtualRootId(id) || isFolderRowId(id) || !li!.querySelector(".script-name")) return;
    startRename(id);
}

/** Dragging rows (a multi-selection: all of it) onto a folder (or a file in it), or below the tree for the root, moves them. */
function useDnd() {
    /** the folder a drop would land in ("" the root), shown while dragging over the tree */
    const [dropFolder, setDropFolder] = useState<string | null>(null);
    const drag = useRef<{ rows: TreeRow[]; hoverId: string; timer: ReturnType<typeof setTimeout> | null }>({ rows: [], hoverId: "", timer: null });
    const rowAt = (e: DragEvent): TreeRow | undefined => {
        const id = (e.target as HTMLElement).closest?.<HTMLElement>("li.script-item")?.dataset.id;
        return id && !isVirtualRootId(id) ? visibleRows().find((r) => r.id === id) : undefined;
    };
    /** the folder the drop lands in, or null when it can't go there */
    const folderAt = (e: DragEvent): string | null => {
        const rows = drag.current.rows;
        if (!rows.length) return null;
        const folder = targetFolder(rowAt(e));
        return dropPlan(rows, folder) ? folder : null;
    };
    const stopHover = (): void => {
        const d = drag.current;
        if (d.timer) clearTimeout(d.timer);
        d.timer = null;
        d.hoverId = "";
    };
    const end = (): void => {
        drag.current.rows = [];
        setDropFolder(null);
        stopHover();
    };
    const handlers = {
        onDragStart(e: DragEvent) {
            const id = (e.target as HTMLElement).closest?.<HTMLElement>("li.script-item")?.dataset.id;
            const r = id ? visibleRows().find((x) => x.id === id) : undefined;
            if (!r || explorer.editing) {
                e.preventDefault();
                return;
            }
            const rows = (drag.current.rows = actionRows(r.id));
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", rows.map(rowFilePath).join("\n"));
            if (rows.length > 1) {
                const ghost = Object.assign(document.createElement("div"), { className: "drag-ghost", textContent: `${rows.length} items` });
                document.body.append(ghost);
                e.dataTransfer.setDragImage(ghost, -8, -8);
                setTimeout(() => ghost.remove());
            }
        },
        onDragOver(e: DragEvent) {
            const folder = folderAt(e);
            setDropFolder(folder);
            // hovering a collapsed folder opens it
            const r = rowAt(e);
            const d = drag.current;
            if (r?.kind === "folder" && !r.expanded && d.rows.length) {
                if (d.hoverId !== r.id) {
                    stopHover();
                    d.hoverId = r.id;
                    d.timer = setTimeout(() => setFolderExpanded(r.path, true), 600);
                }
            } else stopHover();
            if (folder === null) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "move";
        },
        onDragLeave(e: DragEvent) {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                setDropFolder(null);
                stopHover();
            }
        },
        onDrop(e: DragEvent) {
            const folder = folderAt(e);
            const plan = folder === null ? null : dropPlan(drag.current.rows, folder);
            end();
            if (!plan) return;
            e.preventDefault();
            void actions.moveRows(plan);
        },
        onDragEnd: end,
    };
    return { dropFolder, handlers };
}

/** The tree: settings.json, then the folders, scripts and data files (one tab stop; the rows aren't focusable). */
export function ExplorerTree() {
    const snap = useSnapshot(explorer, { sync: true });
    const tabSnap = useSnapshot(tabs);
    const list = useRef<HTMLUListElement>(null);
    const { dropFolder, handlers } = useDnd();
    const pkgSnap = useSnapshot(packages);
    const pkgByRow = new Map<string, InstalledPackage>();
    for (const p of Object.values(pkgSnap.byId) as InstalledPackage[]) if (p.folder) pkgByRow.set(folderRowId(p.folder), p);
    const localPkgs = localPackageFolders(snap.dataFiles);
    void snap.tweakData; // tweakDataIn reads the store: re-render when the data folder files change
    const { scriptIcons, folderIcons } = resolveWorkspaceIcons(snap.scripts, snap.dataFiles, pkgSnap.byId as Record<string, InstalledPackage>);
    const pkgBadge = (id: string) => {
        const p = pkgByRow.get(id);
        // a package folder's icon says it's a package: its badge is for news only
        if (!p || (!p.pending && !p.lastError)) return null;
        return (
            <span
                className={"pkg-ind" + (p.pending ? " pending" : p.lastError ? " failed" : "")}
                title={packageTitle(p)}
                role="img"
                aria-label={p.pending ? "package update waiting" : "installed package"}
                onClick={
                    p.pending
                        ? (e) => {
                              e.stopPropagation();
                              openInstall({ update: p.id });
                          }
                        : undefined
                }
            >
                {p.pending ? "⬆" : "📦"}
            </span>
        );
    };
    const search = snap.filter ? speedSearch() : null;
    const rows = search ? search.rows : explorerTree({ scripts: snap.scripts.map((s) => ({ id: s.id, name: s.meta.name })), dataFiles: [...snap.dataFiles], folders: [...snap.folders], collapsed: snap.collapsed });
    const { selectedId, dirty, sel, editing } = snap;
    const multi = sel.size > 1;
    const cursor = snap.focusedId ?? selectedId;
    // while tt-api.d.ts is shown no row is the open file (● still marks unsaved edits)
    const shown = snap.typingsShown ? null : selectedId;
    const shownIds = new Set(explorerIds());

    useLayoutEffect(() => {
        if (!snap.cursorMoves) return;
        const id = explorer.focusedId;
        if (id) document.getElementById(`explorer-${encodeURIComponent(id)}`)?.scrollIntoView?.({ block: "nearest" });
    }, [snap.cursorMoves]);

    /** `tail`: classes after `selected` (the original's class order) */
    const li = (id: string, cls: string, depth: number, content: ReactNode, extra: Record<string, unknown> = {}, folder?: boolean, tail = "") => {
        const inDrop = !!dropFolder && !isVirtualRootId(id) && rows.some((r) => r.id === id && ((r.kind === "folder" && r.path === dropFolder) || isInFolder(r.path, dropFolder)));
        return (
            <li
                key={id}
                className={"script-item" + cls + (id === shown ? " selected" : "") + tail + (id === cursor ? " focused" : "") + ((id === selectedId && dirty) || tabSnap.dirty.has(id) ? " dirty" : "") + (multi && sel.has(id) ? " multi" : "") + (inDrop ? " drop-target" : "")}
                data-id={id}
                id={`explorer-${encodeURIComponent(id)}`}
                role="treeitem"
                aria-selected={id === shown || (multi && sel.has(id))}
                aria-level={depth + 1}
                style={{ "--depth": String(depth) } as any}
                {...extra}
            >
                {indent(depth, folder)}
                {content}
            </li>
        );
    };
    const name = (row: TreeRow, text: string, title: string, cls = "") =>
        editing?.mode === "rename" && editing.id === row.id ? (
            <RenameInput key="rename" row={row} refocusList={editing.refocusList} list={list} />
        ) : (
            <span className="script-name-wrap">
                <span className={"script-name" + cls} title={title}>
                    {marked(text, search?.hits.get(row.id))}
                </span>
            </span>
        );
    const del = (r: TreeRow, title: string) => (
        <button
            className="btn-del"
            title={title}
            tabIndex={-1}
            onClick={(e) => {
                e.stopPropagation();
                actions.deleteRows([r]);
            }}
        >
            ✕
        </button>
    );
    const click = (id: string, then: (e: MouseEvent) => void) => ({
        onClick: (e: MouseEvent) => {
            moveFocus(id);
            then(e);
        },
    });

    /** a tweak's data folder: its settings.json, then a `.tweak/stores` row that lists its stores once opened (`root`: "atlas/") */
    const tweakDataRows = (root: string, depth: number): ReactNode[] => {
        const { files, stores } = tweakDataGroups(root);
        const row = ({ id, path }: { id: string; path: string }, store: boolean, d: number, label: string) => {
            const bad = snap.jsonErrorIds.has(id);
            const tip = [
                path,
                store ? "Saved data of a tweak.globalStore — edit and save to update open pages" : "This tweak's enable switch and the params you changed from their defaults",
                "Your data, not the tweak's code: left out of exports and builds. Delete it to go back to the defaults",
            ].join("\n");
            return li(
                id,
                " tweak-data" + (bad ? " has-error" : ""),
                d,
                <>
                    <FileIcon kind={store ? "stores" : "settings"} />
                    <span className="script-name-wrap">
                        <span className={bad ? "script-name error" : "script-name"} title={tip}>{label}</span>
                    </span>
                </>,
                { ...click(id, () => open(id)) }
            );
        };
        const out = files.map((f) => row(f, false, depth, f.path.slice(root.length)));
        if (!stores.length) return out;
        const groupId = tweakStoresId(root);
        const isOpen = snap.openStores.has(root);
        const bad = stores.some((s) => snap.jsonErrorIds.has(s.id));
        out.push(
            li(
                groupId,
                " tweak-data tweak-stores" + (bad ? " has-error" : ""),
                depth,
                <>
                    <FileIcon kind="stores" />
                    <span className="script-name-wrap">
                        <span className={bad ? "script-name error" : "script-name"} title={`${root}.tweak/stores — the saved data of ${plural(stores.length, "store")}`}>.tweak/stores</span>
                    </span>
                </>,
                { "aria-expanded": isOpen, ...click(groupId, () => setStoresOpen(root, !isOpen)) },
                isOpen
            )
        );
        if (isOpen) out.push(...stores.map((s) => row(s, true, depth + 1, baseName(s.path))));
        return out;
    };
    const items: ReactNode[] = [
        ...(!search || search.hits.has(SETTINGS_ID)
            ? [
                  li(
                      SETTINGS_ID,
                      "",
                      0,
                      <>
                          <FileIcon kind="settings" />
                          <span className="script-name-wrap">
                              <span className="script-name" title="Settings file — TangiTweak's own settings (each tweak's are in its data folder)">
                                  {marked(SETTINGS_LABEL, search?.hits.get(SETTINGS_ID))}
                              </span>
                          </span>
                      </>,
                      { ...click(SETTINGS_ID, () => actions.select(SETTINGS_ID)) }
                  ),
              ]
            : []),
        ...(search ? [] : tweakDataRows("", 0)),
    ];
    for (const r of rows) {
        if (r.kind === "folder") {
            items.push(
                li(
                    r.id,
                    " folder",
                    r.depth,
                    <>
                        <FileIcon kind={pkgByRow.get(r.id) || localPkgs.has(r.path) ? "package" : r.expanded ? "folder-open" : "folder"} src={folderIcons.get(r.path)} />
                        {name(r, r.name, [r.path, pkgByRow.get(r.id) ? packageTitle(pkgByRow.get(r.id)!) : localPkgs.has(r.path) ? `A tweak (${MANIFEST_FILE}) — right-click → Export Package… to share it` : "", "F2 to rename · drag to move"].filter(Boolean).join("\n"))}
                        {pkgBadge(r.id)}
                    </>,
                    {
                        "aria-expanded": !!r.expanded,
                        draggable: true,
                        ...click(r.id, (e) => (search ? undefined : e.altKey ? setSubtreeExpanded(r.path, !r.expanded) : setFolderExpanded(r.path, !r.expanded))),
                    },
                    r.expanded
                )
            );
            if (r.expanded && !search) items.push(...tweakDataRows(r.path + "/", r.depth + 1));
        } else if (r.kind === "data") {
            const bad = snap.jsonErrorIds.has(r.id);
            const svg = isSvgPath(r.path);
            const md = isMarkdownPath(r.path);
            const img = isImageDataPath(r.path);
            const dataFile = explorer.dataFiles.find((d) => d.id === r.id);
            const title = [
                r.path,
                md
                    ? `Markdown file — edit in the Code view or import from a script (import doc from "./${baseName(r.path)}")`
                    : `Data file — import it from a script (import ${svg ? "markup" : img ? "iconUrl" : "data"} from "./${baseName(r.path)}"${svg ? ": the SVG markup, a string" : img ? ": a data: URL string" : ""})`,
                bad ? "Its JSON has errors — see the Problems view" : "",
                "Double-click or F2 to rename · drag to move",
            ]
                .filter(Boolean)
                .join("\n");
            items.push(
                li(
                    r.id,
                    " data" + (bad ? " has-error" : ""),
                    r.depth,
                    <>
                        <FileIcon kind={svg ? "svg" : md ? "md" : img ? "img" : "json"} src={img ? dataFile?.text : undefined} />
                        {name(r, r.name, title, bad ? " error" : "")}
                        {del(r, "Delete data file (Delete)")}
                    </>,
                    { draggable: true, ...click(r.id, () => open(r.id)) }
                )
            );
        } else {
            const script = explorer.scripts.find((s) => s.id === r.id)!;
            const tweak = script.role === "entry";
            const off = tweak && !script.enabled;
            const health = scriptHealth(script);
            const title = [
                r.depth ? scriptFileName(script.meta.name) : "",
                script.error?.startsWith(NEEDS_REWRITE)
                    ? script.error
                    : script.role === "module"
                      ? `Module of ${script.entry ? scriptFileName(script.entry) : "its tweak"} — it runs when that entry imports it; its handlers, params and stores are the tweak's`
                      : script.meta.match.join(", "),
                off ? "Disabled — enable it from the toolbar or the right-click menu" : "",
                "Double-click or F2 to rename",
            ]
                .filter(Boolean)
                .join("\n");
            items.push(
                li(
                    r.id,
                    (tweak ? " handlers" : "") + (off ? " disabled" : ""),
                    r.depth,
                    <>
                        <FileIcon kind={isTsxName(script.meta.name) ? "tsx" : "ts"} src={scriptIcons.get(script.id)} />
                        {name(r, baseName(scriptFileName(script.meta.name)), title, health ? " error" : "")}
                        {health && (
                            <span
                                className={`err-ind ${health.kind}`}
                                title={health.tooltip}
                                role="img"
                                aria-label={`${health.kind === "types" ? "type" : health.kind} error`}
                                onClick={
                                    health.kind === "runtime"
                                        ? (e) => {
                                              e.stopPropagation();
                                              actions.dismissError(script.id);
                                          }
                                        : undefined
                                }
                            >
                                ⚠
                            </span>
                        )}
                        {del(r, "Delete script (Delete)")}
                    </>,
                    // re-selecting would re-open the file and swallow a double-click
                    { draggable: true, ...click(r.id, () => open(r.id)) },
                    undefined,
                    health ? " has-error" : ""
                )
            );
        }
    }
    if (editing?.mode === "create") {
        const at = items.findIndex((it) => (it as { key: string }).key === (editing.folder ? folderRowId(editing.folder) : SETTINGS_ID));
        items.splice(at + 1, 0, <CreateRow key="creating" kind={editing.kind} folder={editing.folder} list={list} />);
    }

    return (
        <>
            {search && <SpeedSearchBar query={snap.filter} matches={search.hits.size} list={list} />}
            <ul
                ref={list}
                id="script-list"
                className={dropFolder === "" ? "drop-root" : undefined}
                role="tree"
                tabIndex={0}
                aria-label="Scripts, data files and folders"
                aria-activedescendant={cursor && shownIds.has(cursor) ? `explorer-${encodeURIComponent(cursor)}` : undefined}
                onKeyDown={onKeyDown}
                // the rows aren't focusable themselves: a click focuses the tree
                onMouseDown={(e) => {
                    if (!(e.target as HTMLElement).closest("input")) setTimeout(() => list.current?.focus());
                }}
                onBlur={(e) => {
                    // the search ends when the focus leaves the tree (not for its rename input or its menu)
                    const to = e.relatedTarget as HTMLElement | null;
                    if (!to?.closest("#script-list, .ctx-menu, .speed-search")) endFilter();
                }}
                onClickCapture={onClickCapture}
                onContextMenu={onContextMenu}
                onDoubleClick={onDoubleClick}
                {...handlers}
            >
                {items}
            </ul>
        </>
    );
}

/** The speed search's line over the tree: what was typed and how many rows match (IntelliJ's). */
function SpeedSearchBar({ query, matches, list }: { query: string; matches: number; list: { current: HTMLUListElement | null } }) {
    return (
        <div className={"speed-search" + (matches ? "" : " none")} role="search" aria-label="Filter the Explorer">
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                <circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
                <path d="M10.3 10.3l3.7 3.7" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
            </svg>
            <span className="speed-search-query">{query}</span>
            <span className="speed-search-count" role="status">
                {matches ? `${matches} ${matches === 1 ? "match" : "matches"}` : "No matches"}
            </span>
            <button
                className="speed-search-clear"
                title="Clear the filter (Esc)"
                aria-label="Clear the filter"
                tabIndex={-1}
                // keep the focus in the tree
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                    endFilter();
                    list.current?.focus();
                }}
            >
                ✕
            </button>
        </div>
    );
}

/** `text` with the speed search's matched characters marked */
function marked(text: string, hits: number[] | undefined): ReactNode {
    if (!hits?.length) return text;
    const at = new Set(hits);
    const out: ReactNode[] = [];
    for (let i = 0; i < text.length; ) {
        const on = at.has(i);
        let j = i;
        while (j < text.length && at.has(j) === on) j++;
        out.push(on ? <mark key={i}>{text.slice(i, j)}</mark> : text.slice(i, j));
        i = j;
    }
    return out;
}

/** Inline rename (double-click a name, or F2); a / in the new name moves the item. */
function RenameInput({ row, refocusList, list }: { row: TreeRow; refocusList: boolean; list: { current: HTMLUListElement | null } }) {
    const kind: NewKind = row.kind;
    const current = row.kind === "script" ? scriptFileName(cleanScriptName(row.path)) : row.path;
    // select the name, not its folder or extension (`.tangitweak.ts` included — as VS Code does)
    const ext = kind === "folder" ? 0 : fileExtension(current).length;
    const range: [number, number] = [current.lastIndexOf("/") + 1, current.length - ext];
    return (
        <NameInput
            kind={kind}
            value={current}
            range={range}
            onDone={(commit, value) => {
                const editing = explorer.editing;
                if (refocusList) list.current?.focus();
                let next = cleanScriptName(value).trim();
                if (kind === "script") next = scriptNameFromInput(next);
                if (kind === "data" && next) next = withJson(next);
                let problem = commit && next && next !== row.path ? actions.itemPathProblem(kind, next, row.kind === "folder" ? undefined : row.id) : "";
                if (!problem && kind === "folder" && commit && isInFolder(next, row.path)) problem = "a folder can't move into itself";
                if (problem) actions.status(`can't rename: ${problem}`, "error");
                const finish = (): void => {
                    if (explorer.editing === editing) explorer.editing = null;
                };
                if (!commit || !next || next === row.path || problem) finish();
                // the input shows the new name until the row does
                else void actions.moveRows([{ item: row, to: next }]).finally(finish);
            }}
        />
    );
}

/** A new item's row (right below its folder): its icon and the name input. */
function CreateRow({ kind, folder, list }: { kind: NewKind; folder: string; list: { current: HTMLUListElement | null } }) {
    const row = useRef<HTMLLIElement>(null);
    const depth = folder ? folder.split("/").length : 0;
    useLayoutEffect(() => void row.current!.scrollIntoView?.({ block: "nearest" }), []);
    return (
        <li ref={row} className="script-item creating" style={{ "--depth": String(depth) } as any}>
            {indent(depth, kind === "folder" ? false : undefined)}
            <FileIcon kind={kind === "script" ? "ts" : kind === "data" ? "json" : "folder"} />
            <NameInput
                kind={kind}
                value=""
                placeholder={kind === "script" ? "module name" : kind === "data" ? "name.json, .md or .svg" : kind === "tweak" ? "tweak name" : "folder name"}
                onDone={(commit, value) => {
                    explorer.editing = null;
                    let name = cleanScriptName(value).trim();
                    if (kind === "script") name = scriptNameFromInput(name);
                    if (kind === "data" && name) name = withJson(name);
                    if (!commit || !name) {
                        list.current?.focus();
                        return;
                    }
                    actions.createItem(kind, joinPath(folder, name));
                }}
            />
        </li>
    );
}

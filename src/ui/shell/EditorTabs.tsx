import { useLayoutEffect, useRef, type MouseEvent, type WheelEvent } from "react";
import { useSnapshot } from "valtio";
import { isImageDataPath, isMarkdownPath, isSvgPath } from "../../shared/scriptImports";
import { isTsxName, scriptFileName } from "../../shared/scriptName";
import { FileIcon } from "../explorer/icons";
import { showContextMenu } from "../explorer/ContextMenu";
import { explorer, isTweakDataId, isTweakStorePath, moveFocus, revealInExplorer, revealTweakData, SETTINGS_ID, tweakDataPathOf } from "../state/explorer";
import { tabLabels, tabs } from "../state/tabs";
import { actions } from "./actions";

type Icon = Parameters<typeof FileIcon>[0]["kind"];

/** a tab's file: its path (as in the Explorer) and icon; undefined while the file list loads */
function fileOf(id: string): { path: string; icon: Icon } | undefined {
    if (id === SETTINGS_ID) return { path: "settings.json", icon: "settings" };
    if (isTweakDataId(id)) {
        const path = tweakDataPathOf(id);
        const d = explorer.tweakData.find((x) => x.path === path);
        return { path, icon: d && isTweakStorePath(d.root, path) ? "stores" : "settings" };
    }
    const s = explorer.scripts.find((x) => x.id === id);
    if (s) return { path: scriptFileName(s.meta.name), icon: isTsxName(s.meta.name) ? "tsx" : "ts" };
    const d = explorer.dataFiles.find((x) => x.id === id);
    if (d) return { path: d.path, icon: isSvgPath(d.path) ? "svg" : isMarkdownPath(d.path) ? "md" : isImageDataPath(d.path) ? "img" : "json" };
    return undefined;
}

function reveal(id: string): void {
    const s = explorer.scripts.find((x) => x.id === id) ?? explorer.dataFiles.find((x) => x.id === id);
    if (s) revealInExplorer("meta" in s ? s.meta.name : s.path);
    else if (isTweakDataId(id)) revealTweakData(tweakDataPathOf(id));
    explorer.sectionOpen = true;
    moveFocus(id);
    document.getElementById("script-list")?.focus();
}

function tabMenu(e: MouseEvent, id: string, path: string): void {
    e.preventDefault();
    const ids = tabs.list.map((t) => t.id);
    const at = ids.indexOf(id);
    const preview = tabs.list[at]?.preview;
    const saved = ids.filter((x) => !tabs.dirty.has(x));
    showContextMenu(e.clientX, e.clientY, [
        { label: "Close", run: () => actions.closeTabs([id]) },
        ...(ids.length > 1 ? [{ label: "Close Others", run: () => actions.closeTabs(ids.filter((x) => x !== id)) }] : []),
        ...(at < ids.length - 1 ? [{ label: "Close to the Right", run: () => actions.closeTabs(ids.slice(at + 1)) }] : []),
        ...(saved.length ? [{ label: "Close Saved", run: () => actions.closeTabs(saved) }] : []),
        { label: "Close All", run: () => actions.closeTabs(ids) },
        null,
        ...(preview ? [{ label: "Keep Open", run: () => actions.pinTab(id) }] : []),
        { label: "Copy Path", run: () => void navigator.clipboard?.writeText(path).then(() => actions.status(`copied ${path}`)) },
        { label: "Reveal in Explorer", run: () => reveal(id) },
    ]);
}

/** The open files' tabs (VS Code's), in the Code view's toolbar. */
export function EditorTabs() {
    const t = useSnapshot(tabs, { sync: true });
    const ex = useSnapshot(explorer);
    const strip = useRef<HTMLDivElement>(null);
    const active = ex.selectedId;
    void [ex.scripts, ex.dataFiles, ex.tweakData]; // fileOf reads them: re-render when they change
    const files = new Map(t.list.flatMap((tab) => {
        const f = fileOf(tab.id);
        return f ? [[tab.id, f] as const] : [];
    }));
    const labels = tabLabels(new Map([...files].map(([id, f]) => [id, f.path])));

    useLayoutEffect(() => {
        if (active) document.getElementById(`editor-tab-${encodeURIComponent(active)}`)?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }, [active, t.list.length]);

    return (
        <div
            id="editor-tabs"
            ref={strip}
            role="tablist"
            aria-label="Open files"
            // a mouse wheel scrolls the tabs sideways
            onWheel={(e: WheelEvent) => {
                if (strip.current && Math.abs(e.deltaY) > Math.abs(e.deltaX)) strip.current.scrollLeft += e.deltaY;
            }}
        >
            {t.list.map((tab) => {
                const f = files.get(tab.id);
                if (!f) return null;
                const label = labels.get(tab.id)!;
                const dirty = t.dirty.has(tab.id);
                const on = tab.id === active;
                const title = [f.path, tab.preview ? "Preview — the next file you open replaces it; edit or double-click to keep it open" : "", dirty ? "Unsaved changes" : ""].filter(Boolean).join("\n");
                return (
                    <div
                        key={tab.id}
                        id={`editor-tab-${encodeURIComponent(tab.id)}`}
                        className={"editor-tab" + (on ? " active" : "") + (tab.preview ? " preview" : "") + (dirty ? " dirty" : "")}
                        role="tab"
                        aria-selected={on}
                        title={title}
                        onMouseDown={(e) => {
                            // middle-click closes; no autoscroll
                            if (e.button === 1) e.preventDefault();
                        }}
                        onClick={() => {
                            if (!on || ex.typingsShown) actions.select(tab.id);
                        }}
                        onDoubleClick={() => actions.pinTab(tab.id)}
                        onAuxClick={(e) => {
                            if (e.button === 1) actions.closeTabs([tab.id]);
                        }}
                        onContextMenu={(e) => tabMenu(e, tab.id, f.path)}
                    >
                        <FileIcon kind={f.icon} />
                        <span className="editor-tab-name">{label.name}</span>
                        {label.folder && <span className="editor-tab-folder">{label.folder}</span>}
                        <button
                            type="button"
                            className="editor-tab-close"
                            tabIndex={-1}
                            title={dirty ? "Close (unsaved changes)" : "Close"}
                            aria-label={`Close ${label.name}`}
                            onClick={(e) => {
                                e.stopPropagation();
                                actions.closeTabs([tab.id]);
                            }}
                        />
                    </div>
                );
            })}
        </div>
    );
}

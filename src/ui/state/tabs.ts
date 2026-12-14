/**
 * The Code view's tabs (VS Code's editor tabs): one per open file, the
 * active one is the open file (`explorer.selectedId`). A file opened from the
 * Explorer comes in a preview tab (italic) that the next one replaces; it
 * stays once it's edited, double-clicked, or opened with Enter. Unsaved edits
 * stay in their tab's file until saved or the tab is closed. The list is kept
 * across Editor reloads.
 */
import { proxy, ref } from "valtio";
import { folderOf } from "../../shared/scriptImports";
import { baseName } from "../explorerTree";

export interface EditorTab {
    id: string;
    /** replaced by the next file opened from the Explorer */
    preview: boolean;
}

export const tabs = proxy({
    list: [] as EditorTab[],
    /** open files with unsaved edits */
    dirty: ref(new Set<string>()) as ReadonlySet<string>,
});

/**
 * Open `id` after the tab `after` (the active one). An open tab is reused
 * (and kept, with `pin`); otherwise the preview tab — when its file has no
 * unsaved edits — makes way for it.
 */
export function openTab(list: readonly EditorTab[], id: string, opts: { pin?: boolean; after?: string | null; dirty?: ReadonlySet<string> } = {}): EditorTab[] {
    const at = list.findIndex((t) => t.id === id);
    if (at >= 0) return opts.pin && list[at].preview ? list.map((t, i) => (i === at ? { id, preview: false } : t)) : [...list];
    const tab = { id, preview: !opts.pin };
    const preview = list.findIndex((t) => t.preview && !opts.dirty?.has(t.id));
    if (preview >= 0) return list.map((t, i) => (i === preview ? tab : t));
    const after = opts.after ? list.findIndex((t) => t.id === opts.after) : -1;
    return after >= 0 ? [...list.slice(0, after + 1), tab, ...list.slice(after + 1)] : [...list, tab];
}

/** `id` stays open (no longer the preview tab) */
export const pinTab = (list: readonly EditorTab[], id: string): EditorTab[] => list.map((t) => (t.id === id && t.preview ? { id, preview: false } : t));

/** without `id`; `next`: the tab to show when it was the active one (the one to its right, else its left) */
export function closeTab(list: readonly EditorTab[], id: string): { list: EditorTab[]; next: string | null } {
    const at = list.findIndex((t) => t.id === id);
    if (at < 0) return { list: [...list], next: null };
    const rest = list.filter((t) => t.id !== id);
    return { list: rest, next: (rest[at] ?? rest[at - 1])?.id ?? null };
}

/** what a tab shows: its file's name, and its folder when another open file has the same name (VS Code's) */
export function tabLabels(paths: ReadonlyMap<string, string>): Map<string, { name: string; folder: string }> {
    const count = new Map<string, number>();
    for (const p of paths.values()) count.set(baseName(p).toLowerCase(), (count.get(baseName(p).toLowerCase()) ?? 0) + 1);
    const out = new Map<string, { name: string; folder: string }>();
    for (const [id, p] of paths) {
        const name = baseName(p);
        out.set(id, { name, folder: (count.get(name.toLowerCase()) ?? 0) > 1 ? folderOf(p) || "/" : "" });
    }
    return out;
}

const STORE_KEY = "ttEditorTabs";

/** the tabs and the active one, kept for the next time the Editor opens */
export function saveTabs(list: readonly EditorTab[], active: string | null): void {
    try {
        localStorage.setItem(STORE_KEY, JSON.stringify({ list, active }));
    } catch {}
}

export function loadTabs(): { list: EditorTab[]; active: string | null } {
    try {
        const v = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
        const list = Array.isArray(v?.list) ? v.list.filter((t: any) => typeof t?.id === "string").map((t: any) => ({ id: t.id, preview: !!t.preview })) : [];
        return { list, active: typeof v?.active === "string" ? v.active : null };
    } catch {
        return { list: [], active: null };
    }
}

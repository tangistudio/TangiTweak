import { describe, it, expect, beforeEach, vi } from "vitest";
import { closeTab, loadTabs, openTab, pinTab, saveTabs, tabLabels, type EditorTab } from "../src/ui/state/tabs";

const ids = (l: EditorTab[]) => l.map((t) => (t.preview ? `(${t.id})` : t.id));

describe("editor tabs", () => {
    it("a file opened from the Explorer takes the preview tab; the next one replaces it", () => {
        let l = openTab([], "a");
        expect(ids(l)).toEqual(["(a)"]);
        l = openTab(l, "b", { after: "a" });
        expect(ids(l)).toEqual(["(b)"]);
    });

    it("a kept tab stays; a new file opens after the active tab", () => {
        let l = openTab([], "a", { pin: true });
        l = openTab(l, "b", { pin: true, after: "a" });
        l = openTab(l, "c", { after: "a" });
        expect(ids(l)).toEqual(["a", "(c)", "b"]);
        // reopening an open file reuses its tab; pin keeps it
        expect(ids(openTab(l, "b"))).toEqual(["a", "(c)", "b"]);
        expect(ids(openTab(l, "c", { pin: true }))).toEqual(["a", "c", "b"]);
        expect(ids(pinTab(l, "c"))).toEqual(["a", "c", "b"]);
    });

    it("a preview tab with unsaved edits isn't replaced", () => {
        const l = openTab([], "a");
        expect(ids(openTab(l, "b", { after: "a", dirty: new Set(["a"]) }))).toEqual(["(a)", "(b)"]);
    });

    it("closing the active tab shows its right neighbor, else its left", () => {
        const l: EditorTab[] = ["a", "b", "c"].map((id) => ({ id, preview: false }));
        expect(closeTab(l, "b")).toEqual({ list: [l[0], l[2]], next: "c" });
        expect(closeTab(l, "c").next).toBe("b");
        expect(closeTab([l[0]], "a")).toEqual({ list: [], next: null });
        expect(closeTab(l, "zzz").next).toBeNull();
    });

    it("names tabs by file, with the folder when two open files share a name", () => {
        const labels = tabLabels(
            new Map([
                ["s1", "tangiray/index.ts"],
                ["s2", "bonsai/index.tsx"],
                ["s3", "bonsai/Index.ts"],
                ["d1", "mock/limits.json"],
                ["set", "settings.json"],
            ])
        );
        expect(labels.get("s1")).toEqual({ name: "index.ts", folder: "tangiray" });
        expect(labels.get("s3")).toEqual({ name: "Index.ts", folder: "bonsai" });
        expect(labels.get("s2")).toEqual({ name: "index.tsx", folder: "" });
        expect(labels.get("d1")).toEqual({ name: "limits.json", folder: "" });
        expect(labels.get("set")).toEqual({ name: "settings.json", folder: "" });
    });

    describe("kept across Editor reloads", () => {
        beforeEach(() => {
            const m = new Map<string, string>();
            vi.stubGlobal("localStorage", { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) });
        });

        it("saves and loads the tabs and the active one; bad data loads as none", () => {
            saveTabs([{ id: "a", preview: false }, { id: "b", preview: true }], "b");
            expect(loadTabs()).toEqual({ list: [{ id: "a", preview: false }, { id: "b", preview: true }], active: "b" });
            localStorage.setItem("ttEditorTabs", "{not json");
            expect(loadTabs()).toEqual({ list: [], active: null });
            localStorage.setItem("ttEditorTabs", JSON.stringify({ list: [{ id: 3 }, { id: "x" }], active: 5 }));
            expect(loadTabs()).toEqual({ list: [{ id: "x", preview: false }], active: null });
        });
    });
});

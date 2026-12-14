import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, cleanup, act, fireEvent } from "@testing-library/react";

function memoryStorage(): Storage {
    const m = new Map<string, string>();
    return {
        get length() {
            return m.size;
        },
        key: (i) => [...m.keys()][i] ?? null,
        getItem: (k) => m.get(k) ?? null,
        setItem: (k, v) => void m.set(k, String(v)),
        removeItem: (k) => void m.delete(k),
        clear: () => m.clear(),
    };
}

const script = (id: string, name: string, extra: Record<string, unknown> = {}): any => ({ id, code: "", enabled: true, meta: { name, match: ["*://example.com/*"], active: true }, role: "entry", ...extra });
const data = (id: string, path: string): any => ({ id, path, text: "{}" });

/** mock/ (beta, limits.json, deep/ (gamma)), empty/, alpha, delta */
const fixture = {
    scripts: [script("s_a", "alpha"), script("s_b", "mock/beta"), script("s_c", "mock/deep/gamma"), script("s_d", "delta", { error: "boom" })],
    dataFiles: [data("d_l", "mock/limits.json")],
    folders: ["mock", "mock/deep", "empty"],
    selectedId: "s_a" as string | null,
    typingsShown: false,
    dirty: false,
};

beforeEach(() => {
    cleanup();
    vi.stubGlobal("localStorage", memoryStorage());
    vi.resetModules();
});

async function load(over: Partial<typeof fixture> = {}) {
    const store = await import("../src/ui/state/explorer");
    store.syncExplorer({ ...fixture, ...over });
    return store;
}

describe("explorer store", () => {
    it("restores and persists the collapsed folders, and prunes gone ones", async () => {
        localStorage.setItem("wtExplorerCollapsed", JSON.stringify(["mock", "gone"]));
        const s = await load();
        expect([...s.explorer.collapsed]).toEqual(["mock", "gone"]);
        expect(s.visibleRows().map((r) => r.id)).not.toContain("s_b");
        s.pruneCollapsed();
        expect(JSON.parse(localStorage.getItem("wtExplorerCollapsed")!)).toEqual(["mock"]);
        s.setFolderExpanded("mock", true);
        s.collapseAll();
        expect(JSON.parse(localStorage.getItem("wtExplorerCollapsed")!).sort()).toEqual(["empty", "mock", "mock/deep"]);
        s.revealInExplorer("mock/deep/gamma");
        expect([...s.explorer.collapsed]).toEqual(["empty"]);
    });

    it("selects ranges and toggles rows from the cursor; actions apply to the top-level selected rows", async () => {
        const s = await load();
        s.moveFocus("s_b");
        s.selectRange("s_a");
        // the shown order: empty/, mock/, deep/, gamma, beta, limits.json, alpha, delta
        expect([...s.explorer.sel]).toEqual(["s_b", "d_l", "s_a"]);
        expect(s.explorer.focusedId).toBe("s_a");
        s.toggleSel("d_l");
        expect([...s.explorer.sel]).toEqual(["s_b", "s_a"]);
        s.clearSel();
        s.toggleSel("dir:mock");
        expect([...s.explorer.sel]).toEqual(["d_l", "dir:mock"]); // the cursor row joins a new selection
        s.toggleSel("s_c");
        s.toggleSel("s_a");
        expect(s.actionRows("s_c").map((r) => r.id)).toEqual(["dir:mock", "s_a"]);
        expect(s.actionRows("s_d").map((r) => r.id)).toEqual(["s_d"]);
    });

    it("searching drops the rows it hides from the selection; the arrows move through the matches only", async () => {
        const s = await load();
        s.setSel(["s_a", "s_d"], "s_a");
        s.moveFocus("s_a");
        s.setFilter("alp");
        expect([...s.explorer.sel]).toEqual(["s_a"]);
        expect(s.actionRows("s_a").map((r) => r.id)).toEqual(["s_a"]);
        s.setFilter("a");
        // gamma and beta match inside mock/ and mock/deep/, which are shown around them
        expect(s.explorerIds()).toContain("dir:mock");
        expect(s.navIds()).not.toContain("dir:mock");
        expect(s.navIds()).toEqual(expect.arrayContaining(["s_a", "s_c", "s_b"]));
    });

    it("forgets selected rows (and a rename) that are gone", async () => {
        const s = await load();
        s.setSel(["s_a", "s_d"]);
        s.startRename("s_d");
        s.syncExplorer({ ...fixture, scripts: fixture.scripts.filter((x) => x.id !== "s_d") });
        expect([...s.explorer.sel]).toEqual(["s_a"]);
        expect(s.explorer.editing).toBeNull();
    });

    it("New … opens the section, reveals the target folder and doesn't stack inputs", async () => {
        localStorage.setItem("wtExplorerCollapsed", JSON.stringify(["mock", "mock/deep"]));
        const s = await load();
        s.explorer.sectionOpen = false;
        s.explorer.focusedId = "dir:mock/deep";
        s.startCreate("data");
        expect(s.explorer.editing).toEqual({ mode: "create", kind: "data", folder: "mock/deep" });
        expect(s.explorer.sectionOpen).toBe(true);
        expect([...s.explorer.collapsed]).toEqual([]);
        s.startCreate("folder", "");
        expect(s.explorer.editing).toMatchObject({ kind: "data" });
    });
});

async function mount(over: Partial<typeof fixture> = {}) {
    const s = await load(over);
    const { actions } = await import("../src/ui/shell/actions");
    const { ExplorerTree } = await import("../src/ui/explorer/Explorer");
    const { ContextMenu } = await import("../src/ui/explorer/ContextMenu");
    const r = render(
        <>
            <ExplorerTree />
            <ContextMenu />
        </>
    );
    const list = r.container.querySelector("#script-list") as HTMLElement;
    const row = (id: string) => r.container.querySelector(`#explorer-${CSS.escape(encodeURIComponent(id))}`) as HTMLElement;
    const key = (k: string, init: KeyboardEventInit = {}) => act(() => void fireEvent.keyDown(list, { key: k, ...init }));
    return { s, actions, r, list, row, key };
}

describe("explorer tree", () => {
    it("renders settings.json, folders, files and their state classes", async () => {
        const { row, list } = await mount({ dirty: true });
        expect([...list.querySelectorAll(":scope > li")].map((l) => l.id)).toEqual(["explorer-__settings__", "explorer-dir%3Aempty", "explorer-dir%3Amock", "explorer-dir%3Amock%2Fdeep", "explorer-s_c", "explorer-s_b", "explorer-d_l", "explorer-s_a", "explorer-s_d"]);
        expect(row("s_a").className).toBe("script-item handlers selected focused dirty"); // registers handlers: bold
        expect(row("__settings__").className).toBe("script-item");
        expect(row("s_d").className).toBe("script-item handlers has-error");
        expect(row("s_d").querySelector(".err-ind.compile")).not.toBeNull();
        expect(row("s_c").style.getPropertyValue("--depth")).toBe("2");
        expect(row("dir:mock").getAttribute("aria-expanded")).toBe("true");
        expect(list.getAttribute("aria-activedescendant")).toBe("explorer-s_a");
    });

    it("moves the cursor and folds folders with the keys; Enter opens", async () => {
        const { s, actions, row, key, list } = await mount();
        const select = vi.spyOn(actions, "select");
        key("Home");
        key("ArrowDown");
        key("ArrowDown");
        expect(list.getAttribute("aria-activedescendant")).toBe("explorer-dir%3Amock");
        key("ArrowLeft");
        expect(row("dir:mock").getAttribute("aria-expanded")).toBe("false");
        expect(row("s_b")).toBeNull();
        expect(JSON.parse(localStorage.getItem("wtExplorerCollapsed")!)).toEqual(["mock"]);
        key("ArrowRight");
        key("ArrowRight");
        expect(s.explorer.focusedId).toBe("dir:mock/deep");
        key("ArrowDown");
        key("ArrowLeft");
        expect(s.explorer.focusedId).toBe("dir:mock/deep");
        key("Enter");
        expect(row("s_c")).toBeNull();
        key("End");
        key("Enter");
        expect(select).toHaveBeenCalledWith("s_d");
        key("ArrowUp", { shiftKey: true });
        expect(row("s_a").className).toContain("multi");
        expect(row("s_d").className).toContain("multi");
        key("Escape");
        expect(s.explorer.sel.size).toBe(0);
    });

    it("⌘/Ctrl- and Shift-click build a selection without opening; a plain click opens", async () => {
        const { s, actions, row } = await mount();
        const select = vi.spyOn(actions, "select");
        act(() => void fireEvent.click(row("s_d"), { ctrlKey: true }));
        expect([...s.explorer.sel]).toEqual(["s_a", "s_d"]);
        act(() => void fireEvent.click(row("d_l"), { shiftKey: true }));
        expect([...s.explorer.sel]).toEqual(["d_l", "s_a", "s_d"]); // from the anchor (the last ⌘-clicked row)
        expect(select).not.toHaveBeenCalled();
        act(() => void fireEvent.click(row("s_b")));
        expect(select).toHaveBeenCalledWith("s_b");
        expect([...s.explorer.sel]).toEqual(["s_b"]);
        act(() => void fireEvent.click(row("dir:empty")));
        expect(row("dir:empty").getAttribute("aria-expanded")).toBe("false");
    });

    it("a module has no Enable/Disable and names its entry; an entry keeps them with no handlers for its current params", async () => {
        const mod = script("s_b", "mock/beta", { role: "module", entry: "mock/index" });
        const { row } = await mount({ scripts: [script("s_a", "alpha", { meta: { name: "alpha", match: [], active: false } }), mod] });
        const items = () => [...document.querySelectorAll(".ctx-menu li")].map((l) => l.textContent);
        act(() => void fireEvent.contextMenu(row("s_b"), { clientX: 10, clientY: 10 }));
        expect(items()).not.toContain("Disable");
        expect(row("s_b").querySelector(".script-name")!.getAttribute("title")).toContain("Module of mock/index.ts");
        act(() => void fireEvent.keyDown(document, { key: "Escape" }));
        act(() => void fireEvent.contextMenu(row("s_a"), { clientX: 10, clientY: 10 }));
        expect(items()).toContain("Disable");
    });

    it("right-click shows the row's menu; a menu item runs and closes it", async () => {
        const { actions, row, s } = await mount();
        const enable = vi.spyOn(actions, "setScriptEnabled");
        act(() => void fireEvent.contextMenu(row("s_b"), { clientX: 10, clientY: 10 }));
        const items = () => [...document.querySelectorAll(".ctx-menu li")].map((l) => (l.classList.contains("sep") ? "-" : l.textContent));
        expect(items()).toEqual(["OpenEnter", "-", "Disable", "-", "New Tweak…", "New JSON File…", "New Folder…", "-", "Copy Path", "-", "Rename…F2", "DeleteDelete"]);
        act(() => void fireEvent.click([...document.querySelectorAll(".ctx-menu li")].find((l) => l.textContent === "Disable")!));
        expect(enable).toHaveBeenCalledWith("s_b", false);
        expect(document.querySelector(".ctx-menu")).toBeNull();
        act(() => void fireEvent.contextMenu(row("dir:mock")));
        expect(items().slice(0, 4)).toEqual(["Expand AllCtrl+→", "Fold AllCtrl+←", "-", "New Tweak…"]);
        act(() => void fireEvent.click([...document.querySelectorAll(".ctx-menu li")].find((l) => l.textContent?.startsWith("Fold All"))!));
        expect([...s.explorer.collapsed].sort()).toEqual(["mock", "mock/deep"]);
        expect(row("dir:empty").getAttribute("aria-expanded")).toBe("true");
        act(() => void fireEvent.contextMenu(row("dir:mock")));
        act(() => void fireEvent.click([...document.querySelectorAll(".ctx-menu li")].find((l) => l.textContent?.startsWith("Expand All"))!));
        expect([...s.explorer.collapsed]).toEqual([]);
        expect(row("dir:mock/deep").getAttribute("aria-expanded")).toBe("true");
        // Ctrl+← / Ctrl+→ (PC) and Alt-click fold/expand recursively
        const list = document.querySelector("#script-list")!;
        act(() => void fireEvent.keyDown(list, { key: "ArrowLeft", ctrlKey: true }));
        expect([...s.explorer.collapsed].sort()).toEqual(["mock", "mock/deep"]);
        act(() => void fireEvent.click(row("dir:mock"), { altKey: true }));
        expect([...s.explorer.collapsed]).toEqual([]);
        act(() => void fireEvent.contextMenu(row("dir:mock")));
        act(() => void fireEvent.keyDown(document, { key: "Escape" }));
        expect(document.querySelector(".ctx-menu")).toBeNull();
    });

    it("the TangiTweak header has the root's menu: Expand All reopens a folded section, New… creates at the root", async () => {
        const s = await load();
        const { actions } = await import("../src/ui/shell/actions");
        const { ExplorerSection } = await import("../src/ui/explorer/Explorer");
        const { ContextMenu } = await import("../src/ui/explorer/ContextMenu");
        const r = render(
            <>
                <ExplorerSection />
                <ContextMenu />
            </>
        );
        const header = r.container.querySelector("#explorer-section") as HTMLElement;
        const items = () => [...document.querySelectorAll(".ctx-menu li")].map((l) => (l.classList.contains("sep") ? "-" : l.textContent));
        const pick = (label: string) => act(() => void fireEvent.click([...document.querySelectorAll(".ctx-menu li")].find((l) => l.textContent?.startsWith(label))!));
        act(() => void (s.explorer.sel = new Set(["s_a"])));
        act(() => void fireEvent.contextMenu(header, { clientX: 10, clientY: 10 }));
        expect(items()).toEqual(["Expand AllCtrl+→", "Fold AllCtrl+←", "-", "New Tweak…", "New JSON File…", "New Folder…", "-", "Install Tweak…"]);
        expect(s.explorer.sel.size).toBe(0);
        expect(s.explorer.sectionOpen).toBe(true); // a right-click doesn't fold the section like a click does
        pick("Fold All");
        expect([...s.explorer.collapsed].sort()).toEqual(["empty", "mock", "mock/deep"]);
        act(() => void fireEvent.click(header));
        expect(s.explorer.sectionOpen).toBe(false);
        act(() => void fireEvent.contextMenu(header));
        pick("Expand All");
        expect(s.explorer.sectionOpen).toBe(true);
        expect([...s.explorer.collapsed]).toEqual([]);
        const create = vi.spyOn(actions, "startCreate");
        act(() => void fireEvent.contextMenu(header));
        pick("New JSON File…");
        expect(create).toHaveBeenCalledWith("data", "");
    });

    it("typing filters the tree (IntelliJ's speed search) without touching the folders' saved state", async () => {
        localStorage.setItem("wtExplorerCollapsed", JSON.stringify(["mock"]));
        const { s, actions, row, key, list, r } = await mount();
        const focusEditor = vi.spyOn(actions, "focusEditor");
        const select = vi.spyOn(actions, "select");
        const shown = () => [...list.querySelectorAll("li.script-item")].map((li) => (li as HTMLElement).dataset.id);
        const bar = () => r.container.querySelector(".speed-search");
        key("g");
        key("a");
        // gamma.ts in its folders, open though mock/ is collapsed; the cursor is on it
        expect(shown()).toEqual(["dir:mock", "dir:mock/deep", "s_c"]);
        expect(row("dir:mock").getAttribute("aria-expanded")).toBe("true");
        expect(s.explorer.focusedId).toBe("s_c");
        expect(row("s_c").querySelector("mark")?.textContent).toBe("ga");
        expect(bar()?.textContent).toContain("ga");
        expect(bar()?.textContent).toContain("1 match");
        expect([...s.explorer.collapsed]).toEqual(["mock"]);
        // one letter less: settings.json matches too; the cursor stays on its match
        key("Backspace");
        expect(shown()).toEqual(["__settings__", "dir:mock", "dir:mock/deep", "s_c"]);
        expect(s.explorer.focusedId).toBe("s_c");
        // select all takes the matches, not the folders around them
        key("a", { ctrlKey: true });
        expect([...s.explorer.sel]).toEqual(["s_c"]);
        key("z");
        key("z");
        expect(shown()).toEqual([]);
        expect(bar()?.className).toContain("none");
        expect(bar()?.textContent).toContain("No matches");
        // Esc clears the search (not a jump to the editor) and shows the cursor row in the whole tree
        key("Escape");
        expect(bar()).toBeNull();
        expect(focusEditor).not.toHaveBeenCalled();
        expect(shown()).toContain("s_a");
        expect(row("s_c")).not.toBeNull();
        expect([...s.explorer.collapsed]).toEqual([]);
        // Enter opens the match and focuses the editor
        for (const k of "lim") key(k);
        expect(s.explorer.focusedId).toBe("d_l");
        key("Enter");
        expect(select).toHaveBeenCalledWith("d_l");
        expect(focusEditor).toHaveBeenCalled();
        expect(s.explorer.filter).toBe("");
        // a space opens the file when not searching; while searching it's part of the query
        key("b");
        key(" ");
        expect(s.explorer.filter).toBe("b ");
        // leaving the tree ends the search
        act(() => void fireEvent.blur(list, { relatedTarget: document.body }));
        expect(s.explorer.filter).toBe("");
    });

    it("a / in the search matches folders too", async () => {
        const { row, key, list } = await mount();
        for (const k of "deep/g") key(k);
        expect([...list.querySelectorAll("li.script-item")].map((li) => (li as HTMLElement).dataset.id)).toEqual(["dir:mock", "dir:mock/deep", "s_c"]);
        expect(row("s_c").querySelector("mark")?.textContent).toBe("g");
    });

    it("F2 renames in place: the name is selected, bad characters are stripped, Enter moves it", async () => {
        const { actions, row, key, s } = await mount();
        let finish!: () => void;
        const move = vi.spyOn(actions, "moveRows").mockImplementation(() => new Promise<void>((r) => (finish = r)));
        key("F2");
        const input = row("s_a").querySelector("input.script-rename") as HTMLInputElement;
        expect(input.value).toBe("alpha.ts");
        expect([input.selectionStart, input.selectionEnd]).toEqual([0, 5]);
        input.value = "mock/omega?.ts";
        act(() => void fireEvent.input(input));
        expect(input.value).toBe("mock/omega.ts");
        act(() => void fireEvent.keyDown(input, { key: "Enter" }));
        expect(move).toHaveBeenCalledWith([{ item: expect.objectContaining({ id: "s_a" }), to: "mock/omega" }]);
        // the input stays until the move is done
        expect(row("s_a").querySelector("input.script-rename")).not.toBeNull();
        await act(async () => finish());
        expect(s.explorer.editing).toBeNull();
        expect(row("s_a").querySelector(".script-name")).not.toBeNull();
    });

    it("double-click renames a file but not a folder; Escape cancels", async () => {
        const { actions, row } = await mount();
        const move = vi.spyOn(actions, "moveRows");
        act(() => void fireEvent.doubleClick(row("dir:mock").querySelector(".script-name")!));
        expect(document.querySelector("input.script-rename")).toBeNull();
        act(() => void fireEvent.doubleClick(row("d_l").querySelector(".script-name")!));
        const input = row("d_l").querySelector("input.script-rename") as HTMLInputElement;
        expect(input.value).toBe("mock/limits.json");
        expect([input.selectionStart, input.selectionEnd]).toEqual([5, 11]);
        act(() => void fireEvent.keyDown(input, { key: "Escape" }));
        expect(row("d_l").querySelector("input")).toBeNull();
        expect(move).not.toHaveBeenCalled();
    });

    it("New … puts the name input right below its folder and creates on Enter", async () => {
        const { s, actions, list } = await mount();
        const create = vi.spyOn(actions, "createItem");
        act(() => s.startCreate("data", "mock"));
        const ids = [...list.querySelectorAll(":scope > li")].map((l) => l.id || l.className);
        expect(ids.slice(2, 4)).toEqual(["explorer-dir%3Amock", "script-item creating"]);
        const input = list.querySelector("li.creating input") as HTMLInputElement;
        expect(input.placeholder).toBe("name.json, .md or .svg");
        input.value = "users";
        act(() => void fireEvent.keyDown(input, { key: "Enter" }));
        expect(create).toHaveBeenCalledWith("data", "mock/users.json");
        expect(list.querySelector("li.creating")).toBeNull();
        act(() => s.startCreate("script", ""));
        expect(list.querySelectorAll(":scope > li")[1].className).toBe("script-item creating");
    });

    it("shows a tweak's data folder files inside its folder, offering only open, copy path and back to defaults", async () => {
        const { s, actions, row, list, key } = await mount();
        const reset = vi.spyOn(actions, "resetTweakData").mockResolvedValue(undefined as any);
        act(() => void (s.explorer.tweakData = [{ path: "mock/.tweak/settings.json", root: "mock/" }, { path: "mock/.tweak/stores/cart.json", root: "mock/" }]));
        const after = () => {
            const ids = [...list.querySelectorAll(":scope > li")].map((l) => l.id);
            return ids.slice(ids.indexOf("explorer-dir%3Amock") + 1, ids.indexOf("explorer-dir%3Amock") + 4);
        };
        // the stores stay behind a closed .tweak/stores row until it's opened
        expect(after()).toEqual(["explorer-tdata%3Amock%2F.tweak%2Fsettings.json", "explorer-tstores%3Amock%2F", "explorer-dir%3Amock%2Fdeep"]);
        expect(row("tstores:mock/").textContent).toBe(".tweak/stores");
        expect(row("tstores:mock/").getAttribute("aria-expanded")).toBe("false");
        act(() => void fireEvent.click(row("tstores:mock/")));
        expect(after()).toEqual(["explorer-tdata%3Amock%2F.tweak%2Fsettings.json", "explorer-tstores%3Amock%2F", "explorer-tdata%3Amock%2F.tweak%2Fstores%2Fcart.json"]);
        expect(row("tdata:mock/.tweak/stores/cart.json").textContent).toBe("cart.json");
        expect(row("tdata:mock/.tweak/stores/cart.json").style.getPropertyValue("--depth")).toBe(String(Number(row("tstores:mock/").style.getPropertyValue("--depth")) + 1));
        act(() => void fireEvent.click(row("tstores:mock/")));
        expect(row("tdata:mock/.tweak/stores/cart.json")).toBeNull();
        act(() => void fireEvent.contextMenu(row("tdata:mock/.tweak/settings.json")));
        const items = [...document.querySelectorAll(".ctx-menu li")];
        expect(items.map((l) => (l.classList.contains("sep") ? "-" : l.textContent))).toEqual(["OpenEnter", "-", "Copy Path", "-", "Delete (Back to Defaults)"]);
        act(() => void fireEvent.click(items[items.length - 1]));
        expect(reset).toHaveBeenCalledWith("mock/.tweak/settings.json");
        // the keys open and close it, and ← on a store goes back to it
        act(() => s.moveFocus("tstores:mock/"));
        key("ArrowRight");
        expect(s.explorer.openStores.has("mock/")).toBe(true);
        key("ArrowRight");
        expect(s.explorer.focusedId).toBe("tdata:mock/.tweak/stores/cart.json");
        key("ArrowLeft");
        expect(s.explorer.focusedId).toBe("tstores:mock/");
        key("ArrowLeft");
        expect(s.explorer.openStores.has("mock/")).toBe(false);
        // opening a store from elsewhere (Problems, Go to File) reveals it
        act(() => s.revealTweakData("mock/.tweak/stores/cart.json"));
        expect(row("tdata:mock/.tweak/stores/cart.json")).not.toBeNull();
    });

    it("renders a bundle's icon on its package folder and entry rows; other scripts get the file icon", async () => {
        const { s, row } = await mount();
        act(() =>
            s.syncExplorer({
                ...fixture,
                scripts: [
                    script("s_a", "alpha", { meta: { name: "alpha", match: ["*://example.com/*"], active: true } }),
                    script("s_b", "mock/index"),
                ],
                dataFiles: [
                    { id: "d_m", path: "mock/package.json", text: JSON.stringify({ name: "mock", tangitweak: { displayName: "Mock Kit", icon: "icon.svg" } }), savedAt: 1 },
                    { id: "d_i", path: "mock/icon.svg", text: '<svg viewBox="0 0 8 8"><rect width="8" height="8"/></svg>', savedAt: 1 },
                    { id: "d_readme", path: "README.md", text: "# Hello", savedAt: 1 },
                ],
            })
        );
        expect(row("s_a").querySelector(".file-icon img")).toBeNull();
        expect(row("dir:mock").querySelector<HTMLImageElement>(".file-icon.package img")?.getAttribute("src")).toMatch(/^data:image\/svg\+xml/);
        expect(row("s_b").querySelector<HTMLImageElement>(".file-icon img")?.getAttribute("src")).toMatch(/^data:image\/svg\+xml/);
        expect(row("d_readme").querySelector(".file-icon.md")?.textContent).toBe("MD");
    });
});

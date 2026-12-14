import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, cleanup, act, fireEvent } from "@testing-library/react";

const tick = () => new Promise((r) => setTimeout(r, 0));
const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
const $$ = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)];

beforeEach(() => {
    cleanup();
    vi.resetModules();
});

describe("export/import picker", () => {
    async function open(warn = true) {
        const { BundlePicker } = await import("../src/ui/dialogs/BundlePicker");
        const { pickItems, dialogs } = await import("../src/ui/state/dialogs");
        render(<BundlePicker />);
        let result: Promise<number[] | null>;
        act(() => {
            result = pickItems({
                title: "Export",
                items: [
                    { path: "app.ts", kind: "script" },
                    { path: "lib/util.ts", kind: "script", badge: "new" },
                    { path: "lib/old.ts", kind: "script", checked: false },
                    { path: "lib/d.json", kind: "data" },
                    { path: "settings.json", kind: "settings" },
                    { path: "empty", kind: "folder" },
                ],
                confirm: "Export",
                // "app" imports "lib/util"
                warn: warn ? (sel) => (sel.includes(0) && !sel.includes(1) ? { text: "app imports lib/util", fix: [1] } : null) : undefined,
            });
        });
        return { result: result!, dialogs };
    }
    const box = (path: string) => $<HTMLInputElement>(`#bundle-picker .picker-row[data-path="${path}"] input`);
    const labels = () => $$("#bundle-picker .picker-label").map((e) => e.textContent);
    const type = (text: string) => fireEvent.change($(".picker-filter"), { target: { value: text } });

    it("shows the tree as the Explorer does, checked boxes as given, the filter focused", async () => {
        await open();
        expect(labels()).toEqual(["settings.json", "empty", "lib", "util.ts", "old.ts", "d.json", "app.ts"]);
        expect($$("#bundle-picker .picker-badge").map((e) => e.textContent)).toEqual(["new"]);
        expect(box("lib/old.ts").checked).toBe(false);
        expect(box("lib").indeterminate).toBe(true);
        expect(box("empty").checked).toBe(true);
        expect($(".picker-count").textContent).toBe("5 of 6 selected");
        expect(document.activeElement).toBe($(".picker-filter"));
        // a portal: next to the app, as before
        expect($("#bundle-picker").parentElement).toBe(document.body);
    });

    it("a folder's box checks (then unchecks) everything in it", async () => {
        await open(false);
        box("lib").click();
        expect([box("lib/util.ts"), box("lib/old.ts"), box("lib/d.json")].map((b) => b.checked)).toEqual([true, true, true]);
        expect(box("lib").checked).toBe(true);
        expect(box("lib").indeterminate).toBe(false);
        box("lib").click();
        expect([box("lib/util.ts"), box("lib/old.ts"), box("lib/d.json")].map((b) => b.checked)).toEqual([false, false, false]);
        expect($(".picker-count").textContent).toBe("3 of 6 selected");
    });

    it("the twistie collapses a folder", async () => {
        await open();
        fireEvent.click($('#bundle-picker .picker-row[data-path="lib"] .picker-twistie'));
        expect(labels()).toEqual(["settings.json", "empty", "lib", "app.ts"]);
        expect(box("lib").indeterminate).toBe(true);
        fireEvent.click($('#bundle-picker .picker-row[data-path="lib"] .picker-twistie'));
        expect(labels()).toContain("util.ts");
    });

    it("the filter narrows the tree by path; select all/none act on what it shows; Escape clears it", async () => {
        const { result } = await open(false);
        type("LIB/");
        expect(labels()).toEqual(["lib", "util.ts", "old.ts", "d.json"]);
        type("util");
        expect(labels()).toEqual(["lib", "util.ts"]);
        fireEvent.click($('[data-act="none"]'));
        // the folder's box shows what the filter shows
        expect(box("lib").checked).toBe(false);
        expect($(".picker-count").textContent).toBe("4 of 6 selected");
        type("zzz");
        expect(labels()).toEqual([]);
        expect($(".picker-none").textContent).toBe("Nothing matches the filter");
        fireEvent.keyDown($(".picker-filter"), { key: "Escape" });
        expect(($(".picker-filter") as HTMLInputElement).value).toBe("");
        expect(labels()).toHaveLength(7);
        expect(box("lib/util.ts").checked).toBe(false);
        fireEvent.click($('[data-act="all"]'));
        fireEvent.click($('[data-act="ok"]'));
        await expect(result).resolves.toEqual([0, 1, 2, 3, 4, 5]);
    });

    it("updates the warning as soon as a box is clicked; Add them re-checks the rows", async () => {
        const { result } = await open();
        const warn = $(".picker-warn");
        expect(warn.hidden).toBe(true);
        box("lib/util.ts").click();
        // read right after the click, as the e2e test does
        expect(warn.hidden).toBe(false);
        expect(warn.textContent).toContain("app imports lib/util");
        expect(warn.querySelector("button")!.hidden).toBe(false);
        expect($(".picker-count").textContent).toBe("4 of 6 selected");
        (warn.querySelector("button") as HTMLElement).click();
        expect(box("lib/util.ts").checked).toBe(true);
        expect(warn.hidden).toBe(true);
        fireEvent.keyDown(document, { key: "Enter" });
        await expect(result).resolves.toEqual([0, 1, 3, 4, 5]);
        expect(document.querySelector("#bundle-picker")).toBeNull();
    });

    it("select none disables OK (Enter does nothing); all re-checks", async () => {
        const { result } = await open(false);
        fireEvent.click($('[data-act="none"]'));
        expect(($('[data-act="ok"]') as HTMLButtonElement).disabled).toBe(true);
        fireEvent.keyDown(document, { key: "Enter" });
        expect(document.querySelector("#bundle-picker")).not.toBeNull();
        fireEvent.click($('[data-act="all"]'));
        expect($(".picker-count").textContent).toBe("6 of 6 selected");
        fireEvent.click($('[data-act="ok"]'));
        await expect(result).resolves.toEqual([0, 1, 2, 3, 4, 5]);
    });

    it("Escape, Cancel and the backdrop cancel", async () => {
        let { result } = await open();
        const outer = vi.fn();
        document.addEventListener("keydown", outer);
        fireEvent.keyDown(document.body, { key: "Escape" });
        await expect(result).resolves.toBeNull();
        // the global Escape (closing Settings under it) doesn't see it
        expect(outer).not.toHaveBeenCalled();
        document.removeEventListener("keydown", outer);
        ({ result } = await open());
        fireEvent.mouseDown($("#bundle-picker"));
        await expect(result).resolves.toBeNull();
        ({ result } = await open());
        fireEvent.click($('.dialog-foot [data-act="cancel"]'));
        await expect(result).resolves.toBeNull();
    });
});

describe("conflict dialog", () => {
    async function open(theirs: string | null) {
        const { ConflictDialog } = await import("../src/ui/dialogs/ConflictDialog");
        const { resolveConflict } = await import("../src/ui/state/dialogs");
        const before = document.createElement("button");
        document.body.append(before);
        before.focus();
        render(<ConflictDialog />);
        let result: Promise<string>;
        act(() => void (result = resolveConflict({ name: "a.ts", theirs, mine: "mine" })));
        return { result: result!, before };
    }

    it("labels the choices with their keys and takes focus", async () => {
        const { result, before } = await open("theirs");
        expect($("#conflict-dialog h2").textContent).toBe('"a.ts" changed since you opened it');
        expect($$("#conflict-dialog .dialog-foot button").map((b) => [b.textContent, b.querySelector("u")?.textContent, b.dataset.act])).toEqual([
            ["Keep editing", "K", "cancel"],
            ["Take theirs", "T", "theirs"],
            ["Overwrite with mine", "O", "overwrite"],
        ]);
        expect(document.activeElement?.closest("#conflict-dialog")).not.toBeNull();
        fireEvent.keyDown(document.activeElement!, { key: "Escape" });
        await expect(result).resolves.toBe("cancel");
        expect(document.querySelector("#conflict-dialog")).toBeNull();
        expect(document.activeElement).toBe(before);
        before.remove();
    });

    it("ignores letter keys for a moment, then takes them", async () => {
        const now = vi.spyOn(performance, "now").mockReturnValue(1000);
        const { result, before } = await open(null);
        expect($("#conflict-dialog h2").textContent).toBe('"a.ts" was deleted');
        expect(document.querySelector(".conflict-diff")).toBeNull();
        fireEvent.keyDown(document.activeElement!, { key: "d" });
        expect(document.querySelector("#conflict-dialog")).not.toBeNull();
        now.mockReturnValue(1300);
        fireEvent.keyDown(document.activeElement!, { key: "d" });
        await expect(result).resolves.toBe("theirs");
        now.mockRestore();
        before.remove();
    });

    it("keeps keys from the page and focus inside", async () => {
        const { result, before } = await open("theirs");
        const outer = vi.fn();
        document.addEventListener("keydown", outer);
        fireEvent.keyDown($("#conflict-dialog .dialog"), { key: "x" });
        expect(outer).not.toHaveBeenCalled();
        before.focus();
        expect(document.activeElement?.closest("#conflict-dialog")).not.toBeNull();
        document.removeEventListener("keydown", outer);
        fireEvent.click($("#conflict-dialog"));
        await expect(result).resolves.toBe("cancel");
        before.remove();
    });
});

describe("help dialog", () => {
    it("filters the current tab and says when nothing matches", async () => {
        const { HelpDialog } = await import("../src/ui/dialogs/HelpDialog");
        const { openHelp, dialogs } = await import("../src/ui/state/dialogs");
        const { SAMPLES } = await import("../src/ui/samples");
        render(<HelpDialog />);
        await act(async () => openHelp("samples"));
        expect($("#help-panel").classList.contains("hidden")).toBe(false);
        expect($("#samples-body").hidden).toBe(false);
        expect($("#shortcuts-body").hidden).toBe(true);
        expect($$('[data-help-tab]').map((b) => b.getAttribute("data-help-tab"))).toEqual(["samples", "shortcuts"]);
        expect($$("#samples-list .sample")).toHaveLength(SAMPLES.length);
        await act(tick);
        expect(document.activeElement).toBe($("#samples-filter"));
        fireEvent.change($("#samples-filter"), { target: { value: SAMPLES[0].name } });
        expect($$("#samples-list .sample:not([hidden])").length).toBeGreaterThan(0);
        expect($$("#samples-list .sample:not([hidden])").length).toBeLessThan(SAMPLES.length);
        fireEvent.change($("#samples-filter"), { target: { value: "zzqqxx" } });
        expect($("#samples-empty").hidden).toBe(false);
        fireEvent.click($('[data-help-tab="shortcuts"]'));
        expect(dialogs.helpTab).toBe("shortcuts");
        await act(tick);
        expect($("#shortcuts-body").hidden).toBe(false);
        expect($('[data-help-tab="shortcuts"]').getAttribute("aria-selected")).toBe("true");
        expect($$("#shortcuts-table tbody tr").length).toBeGreaterThan(0);
        fireEvent.change($("#shortcuts-filter"), { target: { value: "zzqqxx" } });
        expect($("#shortcuts-empty").hidden).toBe(false);
        fireEvent.click($("#help-panel .btn-close"));
        await act(tick);
        expect($("#help-panel").classList.contains("hidden")).toBe(true);
    });
});

describe("install dialog", () => {
    it("opens on the picker, starts over with a drop, highlights a drag and closes", async () => {
        const { InstallDialog } = await import("../src/ui/dialogs/InstallDialog");
        const { openInstall, dialogs } = await import("../src/ui/state/dialogs");
        render(<InstallDialog />);
        expect($("#install-dialog")).toBeNull();
        await act(async () => openInstall());
        expect($("#install-dialog-title").textContent).toBe("Install Tweak");
        expect($("#install-drop")).not.toBeNull();
        expect($("#install-dialog h1")).toBeNull();
        const dataTransfer = { types: ["Files"], items: [], files: [new File(["# hi"], "notes.md")], getData: () => "", dropEffect: "" };
        fireEvent.dragOver($("#install-dialog"), { dataTransfer });
        expect($(".install-dialog").classList.contains("dropping")).toBe(true);
        await act(async () => void fireEvent.drop($("#install-drop"), { dataTransfer }));
        await act(tick);
        expect($(".install-dialog").classList.contains("dropping")).toBe(false);
        expect($("#install-dialog .err").textContent).toContain("notes.md has no tweak to install");
        fireEvent.click($("#install-dialog .btn-close"));
        await act(tick);
        expect(dialogs.install).toBeNull();
        expect($("#install-dialog")).toBeNull();
    });

    it("shows a progressbar while downloading files and packages, and displays the script's icon on review and done", async () => {
        let resolveLib!: (r: Response) => void;
        let resolveAnalyze!: (a: any) => void;
        let pkgState: "downloading" | "ready" = "downloading";

        vi.stubGlobal("fetch", (url: string) => {
            if (url === "https://example.com/dark/package.json") {
                const pkg = { name: "dark", version: "1.2.0", dependencies: { cmdk: "1.1.1" }, tangitweak: { displayName: "Dark", icon: "data:image/png;base64,CAFE" } };
                return Promise.resolve(new Response(JSON.stringify(pkg), { status: 200 }));
            }
            if (url === "https://example.com/dark/index.ts") {
                return Promise.resolve(new Response('import "./lib";\nimport "cmdk";\n', { status: 200 }));
            }
            if (url === "https://example.com/dark/lib.ts") {
                return new Promise<Response>((res) => (resolveLib = res));
            }
            return Promise.resolve(new Response(null, { status: 404 }));
        });

        const prevChrome = (globalThis as any).chrome;
        (globalThis as any).chrome = {
            runtime: {
                lastError: undefined,
                sendMessage(msg: any, cb: (r: any) => void) {
                    if (msg.type === "listPackages") return cb({});
                    if (msg.type === "packageStatus") return cb({ statuses: { "https://unpkg.com/cmdk@1.1.1": { state: pkgState } } });
                    if (msg.type === "packageAnalyze") return void new Promise((res) => (resolveAnalyze = res)).then(cb);
                    if (msg.type === "packageInstall") {
                        return cb({
                            id: "pkg_1",
                            source: msg.fetched.source,
                            folder: "dark",
                            entries: msg.fetched.entries,
                            revision: msg.fetched.revision,
                            metadata: { name: "Dark", version: "1.2.0", icon: "data:image/png;base64,CAFE", connect: [] },
                            caps: { urls: [], strategies: [], pageJs: false, overlay: false, connect: [], packages: [] },
                            files: { "index.ts": { kind: "script", id: "s_1", name: "dark/index", hash: "h" } },
                            autoUpdate: true,
                            installedAt: 1,
                            updatedAt: 1,
                        });
                    }
                    cb({});
                },
            },
        };

        try {
            const { InstallDialog } = await import("../src/ui/dialogs/InstallDialog");
            const { openInstall, dialogs } = await import("../src/ui/state/dialogs");
            render(<InstallDialog />);
            await act(async () => openInstall({ url: "https://example.com/dark/package.json" }));
            await act(tick);

            // package.json and index.ts fetched, waiting on lib.ts -> determinate file progress bar (2 / 3 files)
            const bar1 = $('#install-dialog [role="progressbar"]');
            expect(bar1).not.toBeNull();
            expect(bar1.getAttribute("aria-valuenow")).toBe("67");
            expect($("#install-dialog .install-progress-detail").textContent).toBe("2 / 3 files");

            // Finish lib.ts -> transitions to package download progress bar (0 / 1 packages)
            await act(async () => resolveLib(new Response("export {};\n", { status: 200 })));
            for (let i = 0; i < 6; i++) await act(tick);
            expect($("#install-dialog .install-loading").textContent).toContain("Downloading packages…");
            expect($('#install-dialog [role="progressbar"]').getAttribute("aria-valuenow")).toBe("0");
            expect($("#install-dialog .install-progress-detail").textContent).toBe("0 / 1 packages");

            // Finish analyze -> Review screen shows the script's custom icon
            pkgState = "ready";
            await act(async () =>
                resolveAnalyze({
                    name: "Dark",
                    metadata: { name: "Dark", version: "1.2.0", icon: "data:image/png;base64,CAFE", connect: [] },
                    iconUrl: "data:image/png;base64,CAFE",
                    bundle: false,
                    caps: { urls: [], strategies: [], pageJs: false, overlay: false, connect: [], packages: [] },
                    error: null,
                    folder: "dark",
                    items: {
                        "package.json": { kind: "data", name: "dark/package.json" },
                        "index.ts": { kind: "script", name: "dark/index" },
                        "lib.ts": { kind: "script", name: "dark/lib" },
                    },
                })
            );
            await act(tick);
            expect(document.querySelector('#install-dialog [role="progressbar"]')).toBeNull();
            expect($<HTMLImageElement>("#install-dialog img.pkg-icon").getAttribute("src")).toBe("data:image/png;base64,CAFE");

            // Clicking Install -> Done screen also shows the script's icon
            await act(async () => void fireEvent.click($("#install-confirm")));
            await act(tick);
            expect($<HTMLImageElement>("#install-dialog img.pkg-icon-done").getAttribute("src")).toBe("data:image/png;base64,CAFE");

            dialogs.install = null;
        } finally {
            (globalThis as any).chrome = prevChrome;
            vi.unstubAllGlobals();
        }
    });
});

describe("settings dialog", () => {
    it("has no Strategies section", async () => {
        const { SettingsDialog } = await import("../src/ui/dialogs/SettingsDialog");
        render(<SettingsDialog />);
        expect(document.querySelector("#settings-sec-strategy")).toBeNull();
        expect(document.querySelector(".strategy-table")).toBeNull();
        expect(document.body.textContent).not.toContain("Strategies");
    });

    it("picks a folder with one button and disconnects with another", async () => {
        const { SettingsDialog } = await import("../src/ui/dialogs/SettingsDialog");
        const { settings } = await import("../src/ui/state/settings");
        const { actions } = await import("../src/ui/shell/actions");
        const folderButton = vi.fn();
        const folderDisconnect = vi.fn();
        Object.assign(actions, { folderButton, folderDisconnect });
        settings.folder.supported = true;
        settings.folder.mode = "off";
        render(<SettingsDialog />);
        expect($("#btn-vscode").textContent).toBe("Choose Folder…");
        expect($("#btn-folder-disconnect")).toBeNull();
        await act(async () => void Object.assign(settings.folder, { mode: "synced", path: "scripts" }));
        // picking again replaces the folder (a cancelled pick keeps it): stopping is its own button
        expect($("#btn-vscode").textContent).toBe("Change Folder…");
        fireEvent.click($("#btn-vscode"));
        expect(folderButton).toHaveBeenCalledTimes(1);
        expect(folderDisconnect).not.toHaveBeenCalled();
        fireEvent.click($("#btn-folder-disconnect"));
        expect(folderDisconnect).toHaveBeenCalledTimes(1);
        await act(async () => void (settings.folder.mode = "reconnect"));
        expect($("#btn-vscode").textContent).toBe("Reconnect");
        expect($("#btn-folder-disconnect")).not.toBeNull();
        await act(async () => void (settings.folder.mode = "off"));
    });

    it("while a picked folder syncs: a disabled Sync In Progress and a Cancel", async () => {
        const { SettingsDialog } = await import("../src/ui/dialogs/SettingsDialog");
        const { settings } = await import("../src/ui/state/settings");
        const { actions } = await import("../src/ui/shell/actions");
        const folderCancel = vi.fn();
        Object.assign(actions, { folderCancel });
        Object.assign(settings.folder, { supported: true, mode: "synced", path: "old", syncing: true });
        render(<SettingsDialog />);
        expect($("#btn-vscode").textContent).toBe("Sync In Progress");
        expect(($("#btn-vscode") as HTMLButtonElement).disabled).toBe(true);
        expect($("#btn-folder-disconnect")).toBeNull();
        // the progress shows in Settings itself (the toolbar's is behind the dialog)
        const { toolbar } = await import("../src/ui/state/toolbar");
        expect($("#folder-sync-progress").textContent).toBe("Starting…");
        await act(async () => void (toolbar.progress = { text: "Reading 3 of 9 files", value: 3 / 9 }));
        expect($("#folder-sync-progress").textContent).toBe("Reading 3 of 9 files");
        await act(async () => void (toolbar.progress = null));
        fireEvent.click($("#btn-folder-cancel"));
        expect(folderCancel).toHaveBeenCalledTimes(1);
        await act(async () => void (settings.folder.syncing = "cancelling"));
        expect($("#btn-folder-cancel").textContent).toBe("Cancelling…");
        expect(($("#btn-folder-cancel") as HTMLButtonElement).disabled).toBe(true);
        await act(async () => void (settings.folder.syncing = false));
        expect($("#btn-vscode").textContent).toBe("Change Folder…");
        expect($("#btn-folder-cancel")).toBeNull();
        await act(async () => void Object.assign(settings.folder, { mode: "off", path: "" }));
    });

    it("Text body types edits settings.json's textTypes: one glob per line, the defaults stored as nothing", async () => {
        const set = vi.fn();
        const remove = vi.fn();
        vi.stubGlobal("chrome", { storage: { local: { set, remove } } });
        try {
            const { SettingsDialog } = await import("../src/ui/dialogs/SettingsDialog");
            const { settings } = await import("../src/ui/state/settings");
            const { DEFAULT_TEXT_TYPES } = await import("../src/shared/bodyKind");
            render(<SettingsDialog />);
            const box = $<HTMLTextAreaElement>("#settings-text-types");
            expect(box.value).toBe(DEFAULT_TEXT_TYPES.join("\n"));
            expect($("#settings-text-types-reset")).toBeNull();

            box.value = "text/*\n  *json \n\napplication/sql";
            fireEvent.change(box);
            expect(set).toHaveBeenCalledWith({ resTextTypes: ["text/*", "*json", "application/sql"] });
            await act(async () => void (settings.textTypes = ["text/*", "*json", "application/sql"]));

            fireEvent.click($("#settings-text-types-reset"));
            expect(remove).toHaveBeenLastCalledWith("resTextTypes");
            // emptied: back to the defaults, not an empty list (which settings.json would reject)
            remove.mockClear();
            box.value = " \n";
            fireEvent.change(box);
            expect(remove).toHaveBeenCalledWith("resTextTypes");
            expect(box.value).toBe(DEFAULT_TEXT_TYPES.join("\n"));
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it("Debugger-friendly overlays starts off and its box writes the setting", async () => {
        const set = vi.fn();
        const remove = vi.fn();
        vi.stubGlobal("chrome", { storage: { local: { set, remove } } });
        try {
            const { SettingsDialog } = await import("../src/ui/dialogs/SettingsDialog");
            render(<SettingsDialog />);
            const box = $<HTMLInputElement>("#settings-debugger-overlays");
            expect(box.checked).toBe(false);
            fireEvent.click(box);
            expect(set).toHaveBeenCalledWith({ resDebuggerOverlays: true });
            fireEvent.click(box);
            expect(remove).toHaveBeenCalledWith("resDebuggerOverlays");
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it("Storage & memory folds 0 B rows into an \"N empty\" note and keeps cleanup at the bottom", async () => {
        const report = {
            collectedAt: 1,
            summary: { localBytes: 10, sessionBytes: 0, sessionQuota: 100, idbBytes: 0, memoryBytes: 0, cacheBytes: 0, originUsage: null, originQuota: null, bgHeap: null },
            global: [
                { id: "a", label: "Scripts", kind: "storage", bytes: 2048, detail: "" },
                { id: "b", label: "Orphans", kind: "storage", bytes: 0, detail: "" },
                { id: "c", label: "Old cache", kind: "storage", bytes: 0, detail: "" },
                { id: "d", label: "Log buffer", kind: "memory", bytes: 0, detail: "", warn: true },
            ],
            tweaks: [],
            counts: { orphanStores: 0, orphanBytes: 0, logLines: 1, networkEntries: 0 },
        };
        const prevChrome = (globalThis as any).chrome;
        (globalThis as any).chrome = {
            ...prevChrome,
            runtime: {
                ...prevChrome?.runtime,
                lastError: undefined,
                getManifest: () => ({ version: "1.0.0" }),
                // only the two replies the section waits for; others stay pending
                sendMessage: (msg: any, cb: (r: any) => void) => {
                    if (msg.type === "getStorageUsage") cb({ report });
                    if (msg.type === "getPageMetrics") cb({ error: "no tabs" });
                },
            },
        };
        vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
        try {
            const { SettingsDialog } = await import("../src/ui/dialogs/SettingsDialog");
            const { dialogs } = await import("../src/ui/state/dialogs");
            render(<SettingsDialog />);
            await act(async () => void (dialogs.settings = true));
            await act(tick);
            const groups = $$("#settings-sec-storage details.storage-group");
            const persistent = groups.find((g) => g.textContent!.includes("Persistent storage"))! as HTMLDetailsElement;
            expect(persistent.open).toBe(true);
            expect([...persistent.querySelectorAll(".storage-row-name")].map((e) => e.textContent)).toEqual(["Scripts"]);
            expect(persistent.querySelector(".storage-empty")!.textContent).toBe("2 empty");
            // a warning stays visible even at 0 B; other groups start closed
            const memory = groups.find((g) => g.textContent!.includes("Runtime memory"))! as HTMLDetailsElement;
            expect(memory.open).toBe(false);
            expect(memory.querySelector(".storage-row-name")!.textContent).toBe("Log buffer");
            expect($$("#settings-sec-storage .storage-head button").map((b) => b.id)).toEqual(["btn-storage-refresh"]);
            expect($$("#settings-sec-storage .storage-free button").map((b) => b.id)).toEqual(["btn-storage-prune", "btn-storage-clear-logs", "btn-storage-clear-net"]);
        } finally {
            const { dialogs } = await import("../src/ui/state/dialogs");
            await act(async () => void (dialogs.settings = false));
            (globalThis as any).chrome = prevChrome;
            vi.unstubAllGlobals();
        }
    });
});

describe("quick open", () => {
    it("filters, moves with the arrows and opens on Enter", async () => {
        const { QuickOpen } = await import("../src/ui/dialogs/QuickOpen");
        const { dialogs } = await import("../src/ui/state/dialogs");
        const { actions } = await import("../src/ui/shell/actions");
        actions.quickOpenItems = () => [
            { id: "s", name: "settings.json" },
            { id: "a", name: "alpha" },
            { id: "b", name: "beta" },
        ];
        const openQuick = vi.fn();
        actions.openQuick = openQuick;
        render(<QuickOpen />);
        await act(async () => void (dialogs.quickOpen = true));
        expect($("#quick-open").classList.contains("hidden")).toBe(false);
        expect(document.activeElement).toBe($("#qo-input"));
        expect($$(".qo-item").map((e) => e.textContent)).toEqual(["settings.json", "alpha", "beta"]);
        fireEvent.change($("#qo-input"), { target: { value: "a" } });
        expect($$(".qo-item").map((e) => e.textContent)).toEqual(["alpha", "beta"]);
        fireEvent.keyDown($("#qo-input"), { key: "ArrowDown" });
        expect($(".qo-item.active").dataset.id).toBe("b");
        fireEvent.keyDown($("#qo-input"), { key: "Enter" });
        await act(tick);
        expect(openQuick).toHaveBeenCalledWith("b");
        expect($("#quick-open").classList.contains("hidden")).toBe(true);
        // reopened: empty query, first row active
        await act(async () => void (dialogs.quickOpen = true));
        expect(($("#qo-input") as HTMLInputElement).value).toBe("");
        expect($(".qo-item.active").dataset.id).toBe("s");
        fireEvent.keyDown($("#qo-input"), { key: "Escape" });
        await act(tick);
        expect(dialogs.quickOpen).toBe(false);
    });
});

describe("settings store", () => {
    it("describes the scripts folder", async () => {
        const { folderStateText } = await import("../src/ui/state/settings");
        expect(folderStateText({ mode: "synced", path: "scripts" })).toBe("scripts");
        expect(folderStateText({ mode: "synced", path: "" })).toBe("(syncing)");
        expect(folderStateText({ mode: "reconnect", path: "x" })).toBe("reconnect needed");
        expect(folderStateText({ mode: "off", path: "x" })).toBe("");
    });

    it("shows the helper's state and the buttons it needs", async () => {
        const { helperView } = await import("../src/ui/state/settings");
        const missing = helperView({ state: "missing", extensionId: "abc" } as any);
        expect(missing.state).toBe("not installed");
        expect(missing.installCommand).toContain("abc");
        expect(missing.detail).toContain(missing.installCommand);
        expect(missing.retry).toBe(true);
        expect(missing.trust).toBe(false);
        const ready = helperView({ state: "ready", version: "1.2", port: 8080, caTrusted: false, extensionId: "abc", scripts: ["one"] } as any);
        expect(ready.state).toBe("running (v1.2) on 127.0.0.1:8080");
        expect(ready.detail.split("\n")[0]).toBe("Scripts: one");
        expect(ready).toMatchObject({ installCommand: "", retry: false, trust: true });
        const idle = helperView({ state: "idle", extensionId: "abc" });
        expect(idle.state).toContain("not needed");
        expect(idle.installCommand).toContain("abc");
        expect(idle.detail).toContain(idle.installCommand);
        expect(idle.detail).toContain("Optional");
        expect(idle.retry).toBe(false);
        const perm = helperView({ state: "permission", extensionId: "abc" } as any);
        expect(perm).toMatchObject({ state: "needs your permission", grant: true, retry: false, installCommand: "" });
        expect(perm.detail).toContain("Click Allow");
        expect(ready.grant).toBe(false);
    });
});

describe("welcome page", () => {
    it("lists the samples; close shows only when there are scripts to go back to", async () => {
        const { Welcome } = await import("../src/ui/dialogs/Welcome");
        const { dialogs } = await import("../src/ui/state/dialogs");
        const { explorer } = await import("../src/ui/state/explorer");
        const { SAMPLES } = await import("../src/ui/samples");
        render(<Welcome />);
        expect($("#welcome").hidden).toBe(true);
        await act(async () => void (dialogs.welcome = true));
        expect($("#welcome").hidden).toBe(false);
        expect($$(".welcome-card")).toHaveLength(SAMPLES.length);
        expect($(`.welcome-card[data-sample="${SAMPLES[0].name}"] .welcome-try`).textContent).toBe("Try it");
        expect($("#welcome-close").hidden).toBe(true);
        await act(async () => void (explorer.scripts = [{ id: "x" }] as any));
        expect($("#welcome-close").hidden).toBe(false);
    });
});

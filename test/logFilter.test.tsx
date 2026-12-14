import { describe, it, expect, vi } from "vitest";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { LogFilterBar, type LogFilter } from "../src/ui/logFilter";
import { addLogTerm, appendLog, logState } from "../src/ui/state/log";
import { LogView } from "../src/ui/panel/LogView";

if (typeof (globalThis as any).localStorage === "undefined") {
    const m = new Map<string, string>();
    (globalThis as any).localStorage = {
        getItem: (k: string) => m.get(k) ?? null,
        setItem: (k: string, v: string) => void m.set(k, String(v)),
        removeItem: (k: string) => void m.delete(k),
        clear: () => m.clear(),
    };
}

describe("Log filter bar", () => {
    it("filters lines from typed Basic text and placeholders name the message", async () => {
        localStorage.clear();
        let f: LogFilter | null = null;
        const host = render(<LogFilterBar data={() => ({ sources: ["pipeline"] })} onFilter={(x) => (f = x)} />).container;
        await waitFor(() => expect(f).not.toBeNull());
        expect(f!.test({ message: "anything", level: "info", source: "page" })).toBe(true);
        const box = host.querySelector("input.net-filter") as HTMLInputElement;
        expect(box.placeholder).toMatch(/Filter message/);
        fireEvent.input(box, { target: { value: "level:>=warn" } });
        fireEvent.keyDown(box, { key: "Enter" });
        await waitFor(() => expect(f!.test({ message: "x", level: "info", source: "page" })).toBe(false));
        expect(f!.test({ message: "x", level: "error", source: "page" })).toBe(true);
        expect(host.querySelector(".net-qchip")?.textContent).toMatch(/level/);
        host.remove();
    });

    it("a line's tag chip adds its term to the filter (AND), once", async () => {
        localStorage.clear();
        let f: LogFilter | null = null;
        const host = render(<LogFilterBar data={() => ({ sources: [] })} onFilter={(x) => (f = x)} />).container;
        await waitFor(() => expect(f).not.toBeNull());
        const line = (tabId: number, level = "info") => ({ message: "x", level, source: "page", tags: { tabId, tweak: "Dark mode" } });
        act(() => addLogTerm("tab:812"));
        await waitFor(() => expect(f!.test(line(5))).toBe(false));
        expect(f!.test(line(812))).toBe(true);
        act(() => addLogTerm('tweak:"Dark mode"'));
        act(() => addLogTerm("tab:812"));
        await waitFor(() => expect(host.querySelectorAll(".net-qchip")).toHaveLength(2));
        expect(f!.test(line(812))).toBe(true);
        host.remove();
    });

    it("shows a line's tab, tweak and operation as chips that filter, and its URL as a link", async () => {
        localStorage.clear();
        let f: LogFilter | null = null;
        const bar = render(<LogFilterBar data={() => ({ sources: [] })} onFilter={(x) => (f = x)} />).container;
        await waitFor(() => expect(f).not.toBeNull());
        logState.level = "debug";
        appendLog({ at: 0, message: "[pipeline] getHookBundle responding", level: "debug", tabId: 812, tags: { frameId: 0, tweak: "Dark mode", op: "reload#4", url: "https://a.test/x" } });
        const view = render(<LogView hidden={false} />).container;
        const row = [...view.querySelectorAll(".log-line")].pop()!;
        expect([...row.querySelectorAll(".log-tag")].map((b) => b.textContent)).toEqual(["tab 812", "Dark mode", "reload#4"]);
        expect(row.querySelector("a.log-url")?.getAttribute("href")).toBe("https://a.test/x");
        act(() => (row.querySelector(".log-tag") as HTMLElement).click());
        await waitFor(() => expect(f!.test({ message: "x", level: "info", source: "page", tags: { tabId: 5 } })).toBe(false));
        bar.remove();
        view.remove();
    });

    it("names a line's tweak once the scripts load; ⌘/Ctrl-click opens the tweak or shows the tab; hover shows the tab's title and URL", async () => {
        const { explorer } = await import("../src/ui/state/explorer");
        const { nameLogTweaks } = await import("../src/ui/state/log");
        const { actions } = await import("../src/ui/shell/actions");
        const select = vi.spyOn(actions, "select").mockImplementation(() => {});
        const update = vi.fn((_id: number, _p: object, cb: (t: object) => void) => cb({ windowId: 3 }));
        const focus = vi.fn((_id: number, _p: object, cb: () => void) => cb());
        const get = vi.fn((_id: number, cb: (t: object) => void) => cb({ title: "Clusters | Atlas", url: "https://cloud.test/v2/1" }));
        (globalThis as any).chrome = { runtime: { lastError: undefined }, tabs: { get, update }, windows: { update: focus } };
        try {
            logState.level = "debug";
            // replayed before the Editor has its scripts: only the id came
            appendLog({ at: 0, message: "[pipeline] onSite ran", level: "debug", tabId: 77, scriptId: "s_tangiray" });
            const view = render(<LogView hidden={false} />).container;
            const chips = () => [...[...view.querySelectorAll(".log-line")].pop()!.querySelectorAll<HTMLElement>(".log-tag")];
            expect(chips().map((b) => b.textContent)).toEqual(["tab 77", "s_tangiray"]);
            act(() => {
                explorer.scripts = [{ id: "s_tangiray", meta: { name: "tangiray/index" } }] as any;
                nameLogTweaks();
            });
            await waitFor(() => expect(chips().map((b) => b.textContent)).toEqual(["tab 77", "tangiray/index"]));
            const [tab, tweak] = chips();
            expect(tweak.title).toMatch(/-click: open the tweak/);
            act(() => void fireEvent.click(tweak, { metaKey: true }));
            expect(select).toHaveBeenCalledWith("s_tangiray");
            await act(async () => void fireEvent.mouseEnter(tab));
            expect(get).toHaveBeenCalledWith(77, expect.any(Function));
            expect(tab.title).toContain("Clusters | Atlas\nhttps://cloud.test/v2/1");
            expect(tab.title).toMatch(/-click: show the tab/);
            act(() => void fireEvent.click(tab, { ctrlKey: true }));
            expect(update).toHaveBeenCalledWith(77, { active: true }, expect.any(Function));
            expect(focus).toHaveBeenCalledWith(3, { focused: true }, expect.any(Function));
            // a file chip: a store's JSON (a tweak's data folder), a data file; one the Editor doesn't have only filters
            act(() => {
                explorer.tweakData = [{ path: "tangiray/.tweak/stores/state.json", root: "tangiray/" }] as any;
                explorer.dataFiles = [{ id: "d_limits", path: "tangiray/limits.json", text: "{}" }] as any;
            });
            for (const file of ["tangiray/.tweak/stores/state.json", "tangiray/limits.json", "gone/x.json"]) appendLog({ at: 0, message: `Folder sync: ${file} changed on disk — applied`, level: "info", tags: { file } });
            await waitFor(() => expect(view.querySelectorAll(".log-line").length).toBeGreaterThanOrEqual(4));
            const fileChip = (name: string) => [...view.querySelectorAll<HTMLElement>(".log-tag")].find((b) => b.textContent === name)!;
            expect(fileChip("state.json").title).toMatch(/-click: open the file/);
            act(() => void fireEvent.click(fileChip("state.json"), { metaKey: true }));
            expect(select).toHaveBeenLastCalledWith("tdata:tangiray/.tweak/stores/state.json");
            act(() => void fireEvent.click(fileChip("limits.json"), { ctrlKey: true }));
            expect(select).toHaveBeenLastCalledWith("d_limits");
            expect(fileChip("x.json").title).not.toMatch(/open the file/);
            select.mockClear();
            act(() => void fireEvent.click(fileChip("x.json"), { metaKey: true }));
            expect(select).not.toHaveBeenCalled();
            view.remove();
        } finally {
            select.mockRestore();
            delete (globalThis as any).chrome;
            explorer.scripts = [] as any;
            explorer.tweakData = [] as any;
            explorer.dataFiles = [] as any;
        }
    });
});

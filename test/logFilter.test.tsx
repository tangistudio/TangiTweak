import { describe, it, expect } from "vitest";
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
});

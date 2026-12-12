import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it, vi } from "vitest";

const store: Record<string, any> = {};
beforeEach(() => {
    (globalThis as any).indexedDB = new IDBFactory();
    (globalThis as any).chrome = {
        runtime: { id: "testid", getManifest: () => ({ name: "TangiTweak", version: "9.9.9", manifest_version: 3 }), getPlatformInfo: (cb: any) => cb({ os: "mac", arch: "arm" }), getURL: (p: string) => `chrome-extension://testid/${p}` },
        storage: { local: { get: async () => ({}), set: async (o: any) => Object.assign(store, o) } },
        tabs: { query: (_q: any, cb: any) => cb([]) },
    };
});

/** a fresh background: the service worker restarted or the browser came back after a crash */
async function restart() {
    vi.resetModules();
    await new Promise((r) => setTimeout(r, 2));
    const scriptStore = await import("../src/background/engine/scriptStore");
    vi.spyOn(scriptStore, "listScripts").mockResolvedValue([]);
    vi.spyOn(scriptStore, "loadAllParamValues").mockResolvedValue({});
    return {
        archive: await import("../src/background/logArchive"),
        logs: await import("../src/background/engine/logs"),
        diagnostics: await import("../src/background/diagnostics"),
    };
}

describe("saved log", () => {
    it("keeps the lines from before a crash or restart for the diagnostics report", async () => {
        const before = await restart();
        before.logs.log("[bonsai] froze here", { tabId: 4, level: "warn", scriptId: "s1" });
        before.archive.saveLine("debug", "[folderSync] reading 171 files");
        await before.archive.flushSaved();

        const after = await restart();
        after.logs.log("fresh line after restart", { tabId: 4 });
        await after.archive.flushSaved();
        const md = await after.diagnostics.collectDiagnostics({ include: { sections: ["saved"], scripts: [] } });
        const saved = md.slice(md.indexOf("## Saved log (2 lines"));
        expect(saved).toContain("WARN  tab=4 tweakId=s1 [bonsai] froze here");
        expect(saved).toContain("DEBUG [folderSync] reading 171 files");
        expect(saved).not.toContain("fresh line after restart");
        // the tab and tweak are fields, not text: the report can name and count them
        expect((await after.archive.savedLines()).map((l) => [l.text, l.tags])).toEqual([
            ["[bonsai] froze here", { tabId: 4, tweakId: "s1" }],
            ["[folderSync] reading 171 files", undefined],
        ]);
    });

    it("upgrades a saved log from before heartbeats, and hands the last heartbeat to the next background", async () => {
        await new Promise<void>((resolve, reject) => {
            const req = indexedDB.open("tangitweak-log", 1);
            req.onupgradeneeded = () => void req.result.createObjectStore("lines", { autoIncrement: true }).add({ at: 1, level: "warn", text: "[bg] old line" });
            req.onsuccess = () => (req.result.close(), resolve());
            req.onerror = () => reject(req.error);
        });
        const hb = { at: 5, busy: ["userScripts:sync (register) 12s"], lagMax: 3200 };
        const before = await restart();
        await before.archive.saveHeartbeat(hb);

        const after = await restart();
        expect(await after.archive.lastHeartbeat()).toEqual(hb);
        expect((await after.archive.savedLines()).map((l) => l.text)).toEqual(["[bg] old line"]);
    });

    it("keeps only the newest 5000 lines and empties on clear", async () => {
        const { archive } = await restart();
        for (let i = 0; i < 5003; i++) archive.saveLine("info", `line ${i}`, 1);
        await archive.flushSaved();
        const lines = await archive.savedLines(Infinity);
        expect(lines.length).toBe(5000);
        expect(lines[0].text).toBe("line 3");

        await archive.clearSaved();
        expect(await archive.savedLines(Infinity)).toEqual([]);
    });
});

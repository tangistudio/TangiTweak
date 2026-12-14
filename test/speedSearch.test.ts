import { describe, it, expect } from "vitest";
import { matchName, matchRow, speedSearchRows } from "../src/ui/speedSearch";
import { explorerTree } from "../src/ui/explorerTree";

const marked = (text: string, query: string): string | null => {
    const hit = matchName(text, query);
    return hit && [...text].map((c, i) => (hit.includes(i) ? c.toUpperCase() : c.toLowerCase())).join("");
};

describe("speed search matching", () => {
    it("matches a part of the name in any case", () => {
        expect(marked("folderSyncBridge.ts", "sync")).toBe("folderSYNCbridge.ts");
        expect(marked("README.md", "readme")).toBe("README.md");
        expect(marked("index.ts", "")).toBe("index.ts");
    });

    it("matches word starts in order: camelCase, separators and digits", () => {
        expect(marked("folderSyncBridge.ts", "fsb")).toBe("FolderSyncBridge.ts");
        expect(marked("folderSyncBridge.ts", "foSyBr")).toBe("FOlderSYncBRidge.ts");
        expect(marked("my-tweak_file.json", "mtf")).toBe("My-Tweak_File.json");
        expect(marked("page2Fix.ts", "p2f")).toBe("Page2Fix.ts");
        // each piece runs as far as it matches: "re" + "t"
        expect(marked("rename-tab.tsx", "ret")).toBe("REname-Tab.tsx");
    });

    it("doesn't match letters scattered inside words", () => {
        expect(matchName("folderSyncBridge.ts", "fyb")).toBeNull();
        expect(matchName("index.ts", "xi")).toBeNull();
    });

    it("a query with a / matches the path, marking only the shown name", () => {
        expect(matchRow("explorer.ts", "src/ui/explorer", "ui/exp")).toEqual([0, 1, 2]);
        expect(matchRow("index.ts", "tangiray/index", "tang/")).toEqual([]);
        expect(matchRow("index.ts", "tangiray/index", "tang/in")).toEqual([0, 1]);
        expect(matchRow("index.ts", "bonsai/index", "tang/")).toBeNull();
    });
});

describe("speed search rows", () => {
    const tree = explorerTree({
        scripts: [
            { id: "s1", name: "tangiray/index" },
            { id: "s2", name: "tangiray/panels/Frames" },
            { id: "s3", name: "bonsai/index" },
        ],
        dataFiles: [{ id: "d1", path: "tangiray/panels/frames.json" }],
        folders: ["empty"],
        collapsed: new Set(["tangiray", "tangiray/panels"]),
        all: true,
    });
    const label = (r: { kind: string; path: string; name: string }) => (r.kind === "script" ? r.name + ".ts" : r.name);

    it("keeps the matches under their folders, shown open even when collapsed", () => {
        const { rows, hits } = speedSearchRows(tree, label as any, "frames");
        expect(rows.map((r) => [r.id, r.expanded])).toEqual([
            ["dir:tangiray", true],
            ["dir:tangiray/panels", true],
            ["s2", undefined],
            ["d1", undefined],
        ]);
        expect([...hits.keys()]).toEqual(["s2", "d1"]);
    });

    it("a matching folder shows without its contents unless they match too", () => {
        const { rows } = speedSearchRows(tree, label as any, "emp");
        expect(rows.map((r) => [r.id, r.expanded])).toEqual([["dir:empty", false]]);
        expect(speedSearchRows(tree, label as any, "zzz").rows).toEqual([]);
    });
});

import { describe, expect, it } from "vitest";
import { keepUnsaved } from "../src/ui/unsavedFiles";

const script = (id: string, name: string) => ({ id, meta: { name } });
const data = (id: string, path: string) => ({ id, path });

describe("files deleted elsewhere with unsaved edits", () => {
    const prevScripts = [script("a", "t/index"), script("b", "t/capture"), script("c", "t/lib")];
    const prevData = [data("d1", "t/data.json"), data("d2", "t/other.json")];

    it("stay listed, whichever tab they're in, until their edits go", () => {
        // t/capture (an inactive tab, edited) and t/other.json (edited) were deleted on disk; t/lib (clean) too
        const dirty = new Set(["b", "d2"]);
        const r = keepUnsaved(prevScripts, prevData, [prevScripts[0]], [prevData[0]], (id) => dirty.has(id));
        expect(r.scripts.map((s) => s.id)).toEqual(["a", "b"]);
        expect(r.dataFiles.map((d) => d.id)).toEqual(["d1", "d2"]);
        expect([...r.kept]).toEqual(["b", "d2"]);
        expect(r.newlyDeleted).toEqual(["t/capture", "t/other.json"]);

        // the next refresh: still edited, still kept, not reported again
        const again = keepUnsaved(r.scripts, r.dataFiles, [prevScripts[0]], [prevData[0]], (id) => dirty.has(id), r.kept);
        expect(again.scripts.map((s) => s.id)).toEqual(["a", "b"]);
        expect(again.newlyDeleted).toEqual([]);

        // its tab closed (edits discarded): it goes
        dirty.delete("b");
        const later = keepUnsaved(again.scripts, again.dataFiles, [prevScripts[0]], [prevData[0]], (id) => dirty.has(id), again.kept);
        expect(later.scripts.map((s) => s.id)).toEqual(["a"]);
        expect([...later.kept]).toEqual(["d2"]);
    });

    it("a file that's still there isn't doubled", () => {
        const r = keepUnsaved(prevScripts, prevData, prevScripts.slice(), prevData.slice(), () => true);
        expect(r.scripts).toHaveLength(3);
        expect(r.dataFiles).toHaveLength(2);
        expect(r.kept.size).toBe(0);
    });
});

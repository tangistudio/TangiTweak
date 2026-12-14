import { commitWorkspace, holdingChanges, newDataFileId } from "./scriptStore";
import { progressReporter } from "./progress";
import { whileBusy } from "./busy";

/** what the Editor's Import… applies, already picked and matched to the existing files */
export interface ImportRequest {
    /** new folders, empty ones included */
    folders: string[];
    /** `id`: the data file it replaces */
    dataFiles: { id?: string; path: string; text: string }[];
    /** `id`: the script it replaces, or a new id */
    scripts: { id: string; name: string; code: string }[];
    /** a package's files its new version doesn't have */
    deletes: { kind: "script" | "data"; id: string; path: string }[];
}

/**
 * Import files as one change: folders, data files, scripts (compiled
 * together, against the data files) and deletions in one storage write, so
 * a failure part-way leaves none of it; the store announces it once, so
 * open tabs only get the finished state. Reports its steps to the Editor.
 * An invalid folder or data file is left out: resolves with those (the
 * rest applies).
 */
export async function importFiles(req: ImportRequest): Promise<{ failed: string[] }> {
    return whileBusy(async () => {
        const progress = progressReporter("import");
        const failed: string[] = [];
        try {
            await holdingChanges(async () => {
                progress.step("compiling", 0, req.scripts.length + req.dataFiles.length);
                await commitWorkspace({
                    folders: req.folders,
                    data: req.dataFiles.map((d) => ({ id: d.id || newDataFileId(), path: d.path, text: d.text })),
                    scripts: req.scripts,
                    deleteScripts: req.deletes.filter((f) => f.kind === "script").map((f) => f.id),
                    deleteData: req.deletes.filter((f) => f.kind === "data").map((f) => f.id),
                    onInvalid: (why) => failed.push(why),
                });
            });
        } finally {
            progress.end();
        }
        return { failed };
    }, "importFiles");
}

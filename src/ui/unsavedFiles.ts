/**
 * Files deleted elsewhere (the synced folder, another tab) while they have
 * unsaved edits here stay in the Editor's lists, so their tabs and models,
 * and the edits, aren't dropped; saving one offers to recreate it.
 */
export function keepUnsaved<S extends { id: string; meta: { name: string } }, D extends { id: string; path: string }>(
    prevScripts: readonly S[],
    prevData: readonly D[],
    scripts: S[],
    dataFiles: D[],
    /** a file's model has unsaved edits */
    isDirty: (id: string) => boolean,
    /** the ones kept before (their deletion was already reported) */
    alreadyKept: ReadonlySet<string> = new Set()
): { scripts: S[]; dataFiles: D[]; kept: Set<string>; newlyDeleted: string[] } {
    const kept = new Set<string>();
    const newlyDeleted: string[] = [];
    const ids = new Set([...scripts.map((s) => s.id), ...dataFiles.map((d) => d.id)]);
    const keep = (id: string, path: string): boolean => {
        if (ids.has(id) || !isDirty(id)) return false;
        kept.add(id);
        if (!alreadyKept.has(id)) newlyDeleted.push(path);
        return true;
    };
    const orphans = prevScripts.filter((s) => keep(s.id, s.meta.name));
    const orphanData = prevData.filter((d) => keep(d.id, d.path));
    return {
        scripts: orphans.length ? [...scripts, ...orphans] : scripts,
        dataFiles: orphanData.length ? [...dataFiles, ...orphanData] : dataFiles,
        kept,
        newlyDeleted,
    };
}

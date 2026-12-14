/**
 * How modules below the script store (the store owner's link to the
 * sandbox, background fetches) look up a script: the script store registers
 * its own `getScript` / `listScripts` here when it loads. They can't import
 * it: it compiles through the sandbox, whose link needs them.
 */
import type { Script } from "./scriptStore";

export interface ScriptLookup {
    getScript(id: string): Promise<Script | undefined>;
    listScripts(): Promise<Script[]>;
}

let lookup: ScriptLookup | null = null;

/** the script store's lookup (it calls this when it loads) */
export function setScriptLookup(l: ScriptLookup): void {
    lookup = l;
}

function current(): ScriptLookup {
    if (!lookup) throw new Error("the script store isn't loaded");
    return lookup;
}

export const getScript = (id: string): Promise<Script | undefined> => current().getScript(id);
export const listScripts = (): Promise<Script[]> => current().listScripts();

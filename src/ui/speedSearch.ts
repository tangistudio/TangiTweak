/**
 * The Explorer's speed search (IntelliJ's): typing while the tree has focus
 * filters it to the rows whose name matches, under their folders. A query
 * matches a name that contains it (any case), or whose words start with its
 * pieces in order: "fsb" or "foSyBr" matches folderSyncBridge.ts, "my-t"
 * matches my-tweak. A query with a / matches the path instead: "ui/exp"
 * matches src/ui/explorer. Pure, so it's unit-tested; Explorer.tsx renders it.
 */
import { isInFolder } from "../shared/folders";
import type { TreeRow } from "./explorerTree";

const WORD = /[\p{L}\p{N}]/u;
const isDigit = (c: string): boolean => c >= "0" && c <= "9";

/** does a word start at `i`: the start, after a separator, a lower→Upper case change or a letter↔digit change */
function wordStart(s: string, i: number): boolean {
    if (i === 0) return true;
    const p = s[i - 1];
    const c = s[i];
    if (!WORD.test(c)) return false;
    if (!WORD.test(p)) return true;
    if (p === p.toLowerCase() && p !== p.toUpperCase() && c !== c.toLowerCase()) return true;
    return isDigit(p) !== isDigit(c);
}

const span = (at: number, n: number): number[] => Array.from({ length: n }, (_, k) => at + k);

/** each piece of `q` from `qi` on starts a word of `s` at or after `from` and goes on as far as it can (a separator — / . - _ — matches anywhere) */
function byWords(s: string, lower: string, q: string, qi: number, from: number): number[] | null {
    if (qi === q.length) return [];
    for (let i = from; i < s.length; i++) {
        if (lower[i] !== q[qi] || (WORD.test(q[qi]) && !wordStart(s, i))) continue;
        let n = 0;
        while (qi + n < q.length && i + n < s.length && lower[i + n] === q[qi + n]) n++;
        // the longest piece first, then shorter ones, so the rest can start a later word
        for (let k = n; k >= 1; k--) {
            const rest = byWords(s, lower, q, qi + k, i + k);
            if (rest) return [...span(i, k), ...rest];
        }
    }
    return null;
}

/** The indexes of `text`'s characters that `query` matches, or null when it doesn't match. */
export function matchName(text: string, query: string): number[] | null {
    const q = query.toLowerCase();
    if (!q) return [];
    const lower = text.toLowerCase();
    const at = lower.indexOf(q);
    if (at >= 0) return span(at, q.length);
    return byWords(text, lower, q, 0, 0);
}

/**
 * Where `query` matches a row's shown name (`label`, the last part of
 * `path`), as indexes into the label; null when it doesn't. A query with a /
 * is matched against the whole path, and only the label's part is marked.
 */
export function matchRow(label: string, path: string, query: string): number[] | null {
    if (!query.includes("/")) return matchName(label, query);
    const full = path.slice(0, path.length - baseLength(path)) + label;
    const hit = matchName(full, query);
    if (!hit) return null;
    const off = full.length - label.length;
    return hit.filter((i) => i >= off).map((i) => i - off);
}

const baseLength = (path: string): number => path.length - path.lastIndexOf("/") - 1;

export interface SpeedSearch {
    /** the matching rows and the folders they're in (shown open), in tree order */
    rows: TreeRow[];
    /** matching rows: id → the indexes of the label's matched characters */
    hits: Map<string, number[]>;
}

/** `all`: every row in tree order (collapsed folders' contents too); `label`: the name a row shows */
export function speedSearchRows(all: readonly TreeRow[], label: (r: TreeRow) => string, query: string): SpeedSearch {
    const hits = new Map<string, number[]>();
    for (const r of all) {
        const hit = matchRow(label(r), r.path, query);
        if (hit) hits.set(r.id, hit);
    }
    const hitPaths = all.filter((r) => hits.has(r.id)).map((r) => r.path);
    const rows: TreeRow[] = [];
    for (const r of all) {
        const holds = r.kind === "folder" && hitPaths.some((p) => isInFolder(p, r.path));
        if (hits.has(r.id) || holds) rows.push(r.kind === "folder" ? { ...r, expanded: holds } : r);
    }
    return { rows, hits };
}

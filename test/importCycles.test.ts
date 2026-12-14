/**
 * No module of src/ imports itself back, through any path. A cycle makes
 * what a module sees at load depend on which side loaded first (a value
 * still undefined), and keeps parts from being tested alone: the background's
 * script store, its compiler link and its store owner used to be one such loop.
 * (Type-only imports don't count: they're gone at runtime.)
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(__dirname, "../src");

function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
        const p = path.join(dir, name);
        if (statSync(p).isDirectory()) return sources(p);
        return /\.tsx?$/.test(name) && !name.endsWith(".d.ts") ? [p] : [];
    });
}

/** the runtime imports of `file` that are files of src/ */
function importsOf(file: string, known: Set<string>): string[] {
    const text = readFileSync(file, "utf8");
    const out: string[] = [];
    for (const m of text.matchAll(/^\s*(import|export)\s+(type\s+)?(?:[^"';]*?\sfrom\s+)?["']([^"']+)["']/gm)) {
        if (m[2] || !m[3].startsWith(".")) continue;
        const base = path.resolve(path.dirname(file), m[3]);
        const hit = [`${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")].find((c) => known.has(c));
        if (hit) out.push(hit);
    }
    return out;
}

/** the import cycles (each as the files on it, from where it was found) */
function cycles(files: string[]): string[][] {
    const known = new Set(files);
    const graph = new Map(files.map((f) => [f, importsOf(f, known)]));
    const state = new Map<string, "open" | "done">();
    const stack: string[] = [];
    const found: string[][] = [];
    const visit = (f: string): void => {
        state.set(f, "open");
        stack.push(f);
        for (const g of graph.get(f) ?? []) {
            if (state.get(g) === "open") found.push(stack.slice(stack.indexOf(g)).concat(g));
            else if (!state.has(g)) visit(g);
        }
        stack.pop();
        state.set(f, "done");
    };
    for (const f of files) if (!state.has(f)) visit(f);
    return found;
}

describe("src/ imports", () => {
    it("have no cycles", () => {
        const rel = (f: string) => path.relative(SRC, f);
        expect(cycles(sources(SRC)).map((c) => c.map(rel).join(" → "))).toEqual([]);
    });
});

/**
 * Page bundles (hook.js, bridge.js, isolated.js) run in every frame and isolated.js is
 * registered once per tweak, so a compiler sneaking in via one shared import costs
 * ~300 KB × every frame × every tweak (d1d8774 did this through scriptImports → scriptSource).
 */
import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

const root = path.resolve(__dirname, "..");
const BANNED = ["acorn", "sucrase", "eslint-scope", "typescript"];

function resolve(from: string, spec: string): string | null {
    const base = path.resolve(path.dirname(from), spec);
    for (const f of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`]) if (existsSync(f) && f.match(/\.tsx?$/)) return f;
    return null;
}

/** bare packages reachable from `entry` through non-type imports */
function bareDeps(entry: string): Map<string, string> {
    const seen = new Set<string>(), bare = new Map<string, string>(), todo = [entry];
    while (todo.length) {
        const file = todo.pop()!;
        if (seen.has(file)) continue;
        seen.add(file);
        const src = readFileSync(file, "utf8").replace(/^\s*(import|export)\s+type\b[^;]*;/gm, "");
        for (const m of src.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"']+)["']/g)) {
            const spec = m[1];
            if (spec.startsWith(".")) {
                const f = resolve(file, spec);
                if (f) todo.push(f);
            } else bare.set(spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0], path.relative(root, file));
        }
    }
    return bare;
}

describe("page bundles stay compiler-free", () => {
    for (const entry of ["src/hook/hook.ts", "src/hook/bridge.ts", "src/hook/isolated.ts"])
        it(entry, () => {
            const deps = bareDeps(path.join(root, entry));
            expect(BANNED.filter((b) => deps.has(b)).map((b) => `${b} ← ${deps.get(b)}`)).toEqual([]);
        });
});

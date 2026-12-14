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

/** the local (relative) source files reachable from `entry` */
function localFiles(entry: string): string[] {
    const seen = new Set<string>(), todo = [entry];
    while (todo.length) {
        const file = todo.pop()!;
        if (seen.has(file)) continue;
        seen.add(file);
        for (const m of readFileSync(file, "utf8").matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.[^"']+)["']/g)) {
            const f = resolve(file, m[1]);
            if (f) todo.push(f);
        }
    }
    return [...seen];
}

/**
 * hook.js (~260 KB) runs in every frame of every tab: once, as the manifest's MAIN-world
 * content script. bridge.js also added `<script src="hook.js">` to each frame (a fallback for
 * browsers without MAIN-world content scripts, which no supported one is), so every frame
 * parsed it twice, and listing it as web-accessible let any site detect the extension.
 */
describe("the page hook loads once per frame", () => {
    const manifest = JSON.parse(readFileSync(path.join(root, "manifest.json"), "utf8"));

    it("is a MAIN-world content script in every frame", () => {
        const hook = manifest.content_scripts.find((c: any) => c.js.includes("hook.js"));
        expect(hook).toMatchObject({ world: "MAIN", all_frames: true, run_at: "document_start" });
    });

    it("isn't web-accessible (nothing loads it by URL)", () => {
        const war = manifest.web_accessible_resources.flatMap((w: any) => w.resources);
        expect(war).not.toContain("hook.js");
    });

    it("bridge.js doesn't inject a second copy", () => {
        const loads = localFiles(path.join(root, "src/hook/bridge.ts")).filter((f) => /getURL\(\s*["'`]hook\.js/.test(readFileSync(f, "utf8")));
        expect(loads.map((f) => path.relative(root, f))).toEqual([]);
    });
});

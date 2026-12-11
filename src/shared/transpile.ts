/**
 * TypeScript and JSX to JavaScript for user scripts, using Sucrase.
 *
 * Importing this module registers its transpiler with {@link setTranspiler}
 * (a side effect: it exports nothing). Only the contexts that start from
 * source import it: the background (`pipeline.ts`, which also transpiles the
 * code it ships to pages), the MV3 sandbox page (`sandbox.ts`) and the
 * `tangitweak/test` harness. Bundles without it (the overlay frame) run code
 * as given, so they receive JavaScript the background already transpiled
 * (`toRunnableJs` in `compile.ts`).
 *
 * - Types are stripped with the formatting preserved: blank lines and
 *   comments survive, so line numbers in errors match the source.
 * - JSX compiles with the automatic runtime from `jsxImportSource(code)`
 *   (the built-in React unless a `@jsxImportSource` pragma picks another).
 * - Code that doesn't parse as TSX (an old-style `<T>value` cast) is retried
 *   as plain TypeScript, without JSX.
 * - Modern syntax (`?.`, `??`, class fields) stays as written: Sucrase would
 *   otherwise rewrite it into helpers declared at the top of the module,
 *   which code run from its source elsewhere wouldn't have.
 * - When both attempts fail, the second attempt's error is thrown; the
 *   compiler then runs the code as written and reports the syntax error
 *   with its line (Problems view).
 *
 * @module
 */

import { parse } from "acorn";
import { transform } from "sucrase";
import { jsxImportSource } from "./builtinSpecs";
import { setTranspiler } from "./compile";
import { dlogLevel } from "./debugLog";
import { plainImportCalls } from "./packageImports";

/**
 * Rewrites `import.meta` MetaProperty AST nodes to `({hot:module.hot})` while
 * preserving exact 1:1 line numbers. Fast-paths out when the source contains no
 * `import.meta` tokens, and never touches strings, comments or property accesses.
 */
function rewriteImportMeta(js: string): string {
    if (!/\bimport\s*\.\s*meta\b/.test(js)) return js;
    let ast: any;
    try {
        ast = parse(js, { ecmaVersion: "latest", sourceType: "module", allowReturnOutsideFunction: true, allowHashBang: true });
    } catch {
        return js;
    }
    const spans: { start: number; end: number }[] = [];
    const visit = (node: any) => {
        if (!node || typeof node !== "object") return;
        if (node.type === "MetaProperty" && node.meta?.name === "import" && node.property?.name === "meta") {
            spans.push({ start: node.start, end: node.end });
            return;
        }
        for (const key of Object.keys(node)) {
            if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
            const v = node[key];
            if (Array.isArray(v)) {
                for (let i = 0; i < v.length; i++) visit(v[i]);
            } else if (v && typeof v === "object" && typeof v.type === "string") {
                visit(v);
            }
        }
    };
    visit(ast);
    if (!spans.length) return js;
    spans.sort((a, b) => b.start - a.start);
    let out = js;
    for (const { start, end } of spans) {
        const nl = out.slice(start, end).split("\n").length - 1;
        out = out.slice(0, start) + `({hot:module.hot}${nl > 0 ? "\n".repeat(nl) : ""})` + out.slice(end);
    }
    return out;
}

const TRANSPILE_CACHE_MAX = 256;
const transpileCache = new Map<string, string>();

setTranspiler((code) => {
    const hit = transpileCache.get(code);
    if (hit !== undefined) {
        transpileCache.delete(code);
        transpileCache.set(code, hit);
        return hit;
    }
    let out: string | undefined;
    try {
        out = rewriteImportMeta(plainImportCalls(transform(code, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", jsxImportSource: jsxImportSource(code), production: true, disableESTransforms: true }).code));
    } catch {}
    if (out === undefined) {
        try {
            out = rewriteImportMeta(plainImportCalls(transform(code, { transforms: ["typescript", "imports"], disableESTransforms: true }).code));
        } catch (e: any) {
            // The script's error (Problems view) carries the syntax error and its line.
            dlogLevel("compile", "debug", "TS transpile failed (a syntax error — see the Problems view)");
            throw e;
        }
    }
    transpileCache.set(code, out);
    if (transpileCache.size > TRANSPILE_CACHE_MAX) transpileCache.delete(transpileCache.keys().next().value!);
    return out;
});

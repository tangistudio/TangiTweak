/**
 * Optimized onSite code: a package module's body minified with terser, run
 * in its own worker (src/background/minifier.ts) and swapped into the
 * module's unit under its unchanged key (shared/siteCode.ts `packageUnit`).
 */
import { minify } from "terser";

/** a package unit's function parameters (shared/siteCode.ts `packageUnit`): kept by name */
const PARAMS = ["require", "module", "exports", "process", "global", "__ttStyle"];
const HEAD = `__m(function(${PARAMS.join(",")}){`;
const TAIL = "});";

/**
 * A package module's CommonJS body, minified: the same body for
 * `function (require, module, exports, process, global, __ttStyle) { … }`.
 * Names stay out of the result's scope, function and class names stay (stack
 * traces, and code that reads `.name`), and `this` stays what it was.
 *
 * @example
 * await minifyModule("const answer = 42;\nmodule.exports = { answer };");
 * // → "const answer=42;module.exports={answer:answer};"
 *
 * @throws When terser can't parse the module or its result isn't that body.
 */
export async function minifyModule(js: string): Promise<string> {
    const r = await minify(`${HEAD}\n${js}\n${TAIL}`, {
        ecma: 2020,
        module: false,
        toplevel: false,
        keep_classnames: true,
        keep_fnames: true,
        compress: { arrows: false, keep_fargs: true },
        mangle: { reserved: PARAMS },
        format: { comments: false },
    });
    const code = r.code ?? "";
    if (!code.startsWith(HEAD) || !code.endsWith(TAIL)) throw new Error("the minified module isn't a package module body");
    return code.slice(HEAD.length, -TAIL.length);
}

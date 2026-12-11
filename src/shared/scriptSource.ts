/**
 * Canonical cached source parsing and scanning for user scripts.
 *
 * Several paths inspect the same script source during save, lint, compile and
 * reload (`scriptLint.ts`, `compile.ts`, `scriptImports.ts`, `transpile.ts`).
 * Caching the Sucrase TS/JSX strip, Acorn ESTree parse and comment/string-blanked
 * scan here ensures each unique source string is parsed once instead of 3–4×.
 *
 * @module
 */
import { parse } from "acorn";
import { transform } from "sucrase";
import { codeOnly } from "./codeScan";

export interface ParsedScriptSource {
    /** ESTree Program AST produced by Acorn (with `locations: true, ranges: true`). */
    ast: any;
    sourceType: "module" | "script";
    /** Plain JS with TypeScript/JSX stripped and original line numbers preserved. */
    esmJs: string;
}

export interface ToastUsage {
    /** 1-based line numbers of every `*.toastStyle(...)` call, in source order. */
    styleLines: number[];
    /** Static string `pane` names passed to `*.toast({ pane: "..." })` calls. */
    paneRefs: { pane: string; line: number }[];
}

const PARSE_CACHE_MAX = 256;
const parseCache = new Map<string, ParsedScriptSource | null>();

const CODE_ONLY_CACHE_MAX = 512;
const codeOnlyCache = new Map<string, string>();

const ACORN_OPTS = {
    ecmaVersion: "latest",
    locations: true,
    ranges: true,
    allowHashBang: true,
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
} as const;

function stripTsJsx(code: string): string | null {
    try {
        return transform(code, {
            transforms: ["typescript", "jsx"],
            jsxRuntime: "automatic",
            production: true,
            disableESTransforms: true,
        }).code;
    } catch {}
    try {
        return transform(code, {
            transforms: ["typescript"],
            disableESTransforms: true,
        }).code;
    } catch {
        return null;
    }
}

function parseEsmJs(esmJs: string): ParsedScriptSource | null {
    try {
        return { ast: parse(esmJs, { ...ACORN_OPTS, sourceType: "module" }), sourceType: "module", esmJs };
    } catch {}
    try {
        return { ast: parse(esmJs, { ...ACORN_OPTS, sourceType: "script" }), sourceType: "script", esmJs };
    } catch {
        return null;
    }
}

/**
 * Strips TypeScript/JSX (preserving line numbers) and parses `code` with Acorn,
 * returning a bounded-LRU cached result or `null` when `code` does not parse.
 */
export function parseScriptSource(code: string): ParsedScriptSource | null {
    if (parseCache.has(code)) {
        const hit = parseCache.get(code)!;
        parseCache.delete(code);
        parseCache.set(code, hit);
        return hit;
    }
    const esmJs = stripTsJsx(code);
    const out = esmJs === null ? null : parseEsmJs(esmJs);
    parseCache.set(code, out);
    if (parseCache.size > PARSE_CACHE_MAX) parseCache.delete(parseCache.keys().next().value!);
    return out;
}

/**
 * Cached wrapper around {@link codeOnly} so repeated lexical scans over the
 * same script source (`importSpecs`, `badPackageImports`, `rewriteImports`,
 * `importKeys`, `importLine`) do not re-blank strings and comments.
 */
export function codeOnlyCached(code: string): string {
    const hit = codeOnlyCache.get(code);
    if (hit !== undefined) {
        codeOnlyCache.delete(code);
        codeOnlyCache.set(code, hit);
        return hit;
    }
    const out = codeOnly(code);
    codeOnlyCache.set(code, out);
    if (codeOnlyCache.size > CODE_ONLY_CACHE_MAX) codeOnlyCache.delete(codeOnlyCache.keys().next().value!);
    return out;
}

const AST_SKIP = new Set(["type", "start", "end", "loc", "range"]);

function staticStringValue(node: any): string | null {
    if (!node) return null;
    if (node.type === "Literal" && typeof node.value === "string") return node.value;
    if (node.type === "TemplateLiteral" && node.expressions?.length === 0 && node.quasis?.length === 1) {
        return node.quasis[0]?.value?.cooked ?? null;
    }
    return null;
}

function unwrapChain(node: any): any {
    return node?.type === "ChainExpression" ? node.expression : node;
}

/**
 * Extracts `*.toastStyle(...)` call lines and static `*.toast({ pane: "..." })`
 * references from the cached AST, avoiding fragile brace-depth regexes.
 */
export function extractToastUsage(code: string): ToastUsage {
    const parsed = parseScriptSource(code);
    if (!parsed) return { styleLines: [], paneRefs: [] };
    const styleLines: number[] = [];
    const paneRefs: { pane: string; line: number }[] = [];
    const visit = (node: any) => {
        if (!node || typeof node !== "object") return;
        if (node.type === "CallExpression") {
            const callee = unwrapChain(node.callee);
            if (callee?.type === "MemberExpression" && !callee.computed && callee.property?.type === "Identifier") {
                const prop = callee.property.name;
                if (prop === "toastStyle") {
                    const line = callee.property.loc?.start?.line ?? node.loc?.start?.line;
                    if (line) styleLines.push(line);
                } else if (prop === "toast") {
                    const arg0 = node.arguments?.[0];
                    if (arg0?.type === "ObjectExpression") {
                        for (const p of arg0.properties || []) {
                            if (p.type !== "Property" || p.computed) continue;
                            const key = p.key?.type === "Identifier" ? p.key.name : p.key?.type === "Literal" ? p.key.value : null;
                            if (key !== "pane") continue;
                            const pane = staticStringValue(p.value);
                            const line = p.key?.loc?.start?.line ?? p.loc?.start?.line;
                            if (pane && line) paneRefs.push({ pane, line });
                        }
                    }
                }
            }
        }
        for (const k in node) {
            if (AST_SKIP.has(k)) continue;
            const v = node[k];
            if (Array.isArray(v)) {
                for (let i = 0; i < v.length; i++) {
                    const c = v[i];
                    if (c && typeof c.type === "string") visit(c);
                }
            } else if (v && typeof v.type === "string") {
                visit(v);
            }
        }
    };
    visit(parsed.ast);
    return { styleLines, paneRefs };
}

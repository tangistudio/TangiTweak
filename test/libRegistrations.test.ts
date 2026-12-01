// A tweak's modules run with its `tweak`: what a module registers — at its
// own top level, or in an exported function the entry calls — is the
// entry's, keyed in run order, the same in the background and the page.
import { describe, it, expect } from "vitest";
import "../src/shared/transpile";
import { compileScript, makeModuleResolver, siteProblems, toRunnableJs } from "../src/shared/compile";
import { makePageShim } from "../src/shared/pageShim";
import { LibModuleCache, makeLibRequire, type ShippedLib } from "../src/shared/scriptImports";
import { ScriptModuleRuntime } from "../src/shared/moduleRuntime";
import type { TweakHost } from "../src/shared/tweakApi";
import { liveTweakHost } from "../src/shared/tweakApi";
import { scriptFunction } from "../src/shared/scriptFn";
import { routeLabel } from "../src/shared/route";

const A = `import { tweak } from "tangitweak"; export function install(p: string) { tweak.onPage(p, () => "a1"); return tweak.onPage(p, () => "a2"); }\ntweak.onPage("*", () => "a-own");`;
const B = `import { tweak } from "tangitweak"; export const install = () => tweak.onPage("*", () => "b");\nexport const site = () => tweak.onSite("*", () => "s");`;
const ROOT = `import { tweak } from "tangitweak"; import { install as a } from "./a";\nimport { install as b, site } from "./b";\na("*");\ntweak.onPage("*", () => "root");\nb();\nsite();\na("*");`;
// a's own top level runs first (on import), then the entry's calls in order
const KEYS = ["onPage:0", "onPage:1", "onPage:2", "onPage:3", "onPage:4", "onSite:0", "onPage:5", "onPage:6"];

const base = { params: {}, log: () => {}, storage: { get: () => undefined, set: () => undefined } };

/** as the page worlds run a tweak: its modules with the entry's shim */
function pageRun(world: "isolated" | "page", code = ROOT) {
    const libs = [
        { name: "t/a", src: toRunnableJs(A) },
        { name: "t/b", src: toRunnableJs(B) },
    ];
    const shim = makePageShim({ ...base, world });
    const requireFrom = makeLibRequire(libs, (lib, require, m) => scriptFunction(lib.src!, lib.name)(shim.host, console, require, m, m.exports));
    const m = { exports: {} as any };
    shim.top(() => scriptFunction(toRunnableJs(code), "t/index")(shim.host, console, requireFrom("t/index"), m, m.exports));
    return { shim, requireFrom };
}

const scripts = [
    { id: "a", name: "t/a", code: A },
    { id: "b", name: "t/b", code: B },
];

describe("a module's registrations belong to the entry", () => {
    it("background: the entry's routes, keyed in run order", () => {
        const c = compileScript(ROOT, { name: "t/index", importModule: makeModuleResolver(scripts, () => ({})).resolveFrom("t/index") });
        expect(c.error).toBeNull();
        expect(c.meta.routes.filter((r) => r.key).map((r) => r.key)).toEqual(KEYS);
        expect(c.meta.routes.every((r) => r.lib === undefined)).toBe(true);
        expect(c.meta.routes.map((r) => r.file)).toEqual(["t/a", "t/a", "t/a", undefined, "t/b", "t/b", "t/a", "t/a"]);
        expect(routeLabel(c.meta.routes.find((r) => r.key === "onPage:1")!)).toBe("onPage #2");
    });

    it("page (onPage): the same handlers, with the background's keys", () => {
        const { shim } = pageRun("isolated");
        expect(shim.dom.map((d) => [d.h, d.fn({})])).toEqual([
            ["onPage:0", "a-own"],
            ["onPage:1", "a1"],
            ["onPage:2", "a2"],
            ["onPage:3", "root"],
            ["onPage:4", "b"],
            ["onPage:5", "a1"],
            ["onPage:6", "a2"],
        ]);
    });

    it("page (onSite): the site's world gets the module's onSite handler", () => {
        expect(pageRun("page").shim.dom.map((d) => [d.h, d.fn({})])).toEqual([["onSite:0", "s"]]);
    });

    it("onSite warnings check the entry's own calls only", () => {
        const code = `import { tweak } from "tangitweak"; import { site } from "./b";\nconst ps = tweak.pageStore({});\nsite();\ntweak.onSite("*", () => ps);`;
        const c = compileScript(code, { name: "t/index", importModule: makeModuleResolver(scripts.slice(1), () => ({})).resolveFrom("t/index") });
        expect(c.error).toBeNull();
        expect(siteProblems(code, c.meta.routes).map((m) => m.slice(0, m.indexOf(":")))).toEqual(["onSite #2"]);
    });
});

describe("LibModuleCache (unchanged-module cache across hot compiles)", () => {
    const compileWithCache = (cache: LibModuleCache, libs: ShippedLib[], entryCode: string, params: Record<string, any> = {}) => {
        let current = makePageShim({ ...base, params, world: "page" });
        const host = liveTweakHost(() => current.host, () => cache.markDynamic());
        const compile = (nextLibs: ShippedLib[], nextCode: string, nextParams: Record<string, any> = {}) => {
            const shim = makePageShim({ ...base, params: nextParams, world: "page" });
            const prev = current;
            const requireFrom = makeLibRequire(
                nextLibs,
                (lib, req, m) => scriptFunction(lib.src!, lib.name)(host, console, req, m, m.exports),
                { cache }
            );
            current = shim;
            const m = { exports: {} as any };
            try {
                shim.top(() => scriptFunction(toRunnableJs(nextCode), "t/index")(shim.host, console, requireFrom("t/index"), m, m.exports));
                cache.prune();
            } catch (e) {
                current = prev;
                throw e;
            }
            return { shim, exports: m.exports };
        };
        return { first: compile(libs, entryCode, params), compile };
    };

    const lib = (name: string, code: string): ShippedLib => ({ name, src: toRunnableJs(code) });

    it("preserves state in unchanged modules across entry edits and invalidates transitively on dep or data changes", () => {
        const cache = new LibModuleCache();
        const stateMod = lib("t/state", `export let inits = 0; inits++; export const bag = new Map<string, number>();`);
        const leaf1 = lib("t/leaf", `import cfg from "./cfg.json"; export const label = "L1:" + cfg.tag;`);
        const leaf2 = lib("t/leaf", `import cfg from "./cfg.json"; export const label = "L2:" + cfg.tag;`);
        const mid = lib("t/mid", `import { label } from "./leaf"; export let runs = 0; runs++; export const out = label + "!";`);
        const cfg1: ShippedLib = { name: "t/cfg.json", json: JSON.stringify({ tag: "c1" }) };
        const cfg2: ShippedLib = { name: "t/cfg.json", json: JSON.stringify({ tag: "c2" }) };
        const entry = (v: string) => `import { tweak } from "tangitweak";
import { inits, bag } from "./state";
import { runs, out } from "./mid";
bag.set("n", (bag.get("n") || 0) + 1);
tweak.onSite("*", () => ({ v: ${JSON.stringify(v)}, inits, n: bag.get("n"), runs, out }));`;

        const run = compileWithCache(cache, [stateMod, leaf1, mid, cfg1], entry("e1"));
        expect(run.first.shim.dom[0].fn({})).toEqual({ v: "e1", inits: 1, n: 1, runs: 1, out: "L1:c1!" });

        // Edit entry only: state, mid and leaf all stay cached
        const r2 = run.compile([stateMod, leaf1, mid, cfg1], entry("e2"));
        expect(r2.shim.dom[0].fn({})).toEqual({ v: "e2", inits: 1, n: 2, runs: 1, out: "L1:c1!" });

        // Edit data file: leaf and mid re-run transitively; unrelated state stays cached
        const r3 = run.compile([stateMod, leaf1, mid, cfg2], entry("e2"));
        expect(r3.shim.dom[0].fn({})).toEqual({ v: "e2", inits: 1, n: 3, runs: 1, out: "L1:c2!" });

        // Edit leaf: mid re-runs transitively; unrelated state stays cached
        const r4 = run.compile([stateMod, leaf2, mid, cfg2], entry("e2"));
        expect(r4.shim.dom[0].fn({})).toEqual({ v: "e2", inits: 1, n: 4, runs: 1, out: "L2:c2!" });
    });

    it("handles cyclic imports: caches unchanged cycles and invalidates the whole cycle when one member changes", () => {
        const cache = new LibModuleCache();
        const a = (tag: string) => lib("t/a", `import { bVal } from "./b"; export const aTag = ${JSON.stringify(tag)}; export const token = {}; export const read = () => aTag + ":" + bVal();`);
        const b = (tag: string) => lib("t/b", `import { aTag } from "./a"; export const bTag = ${JSON.stringify(tag)}; export const bVal = () => bTag + "(" + aTag + ")";`);
        const entry = `import { token, read } from "./a"; module.exports = { token, val: read() };`;

        const run = compileWithCache(cache, [a("A1"), b("B1")], entry);
        const tok1 = run.first.exports.token;
        expect(run.first.exports.val).toBe("A1:B1(A1)");

        // Unchanged cycle keeps the same module instance
        const r2 = run.compile([a("A1"), b("B1")], entry);
        expect(r2.exports.token).toBe(tok1);

        // Changing b invalidates a as well
        const r3 = run.compile([a("A1"), b("B2")], entry);
        expect(r3.exports.token).not.toBe(tok1);
        expect(r3.exports.val).toBe("A1:B2(A1)");
    });

    it("re-runs modules with top-level tweak registrations/params while caching helpers that register on call", () => {
        const cache = new LibModuleCache();
        // helper does NOT call tweak.onSite at top level → cached, and delegates to the active compile's shim
        const helper = lib(
            "t/helper",
            `import { tweak } from "tangitweak";
export const calls = { n: 0 };
export function register(tag: string) {
    tweak.onSite("*", () => tag + ":" + (++calls.n));
}`
        );
        // topReg calls tweak.onSite at top level → must NOT be cached
        const topReg = lib("t/topReg", `import { tweak } from "tangitweak"; tweak.onSite("*", () => "top-own");`);
        // caller calls helper.register at its own top level → caller must NOT be cached, helper STAYS cached
        const caller = lib("t/caller", `import { register } from "./helper"; register("via-caller");`);
        // usesParams reads tweak.params at top level → must NOT be cached so param updates take effect
        const usesParams = lib("t/usesParams", `import { tweak } from "tangitweak"; export const p = tweak.params({ x: { type: "string", default: "d" } });`);
        const entry = (v: string) => `import "./topReg";
import "./caller";
import { register } from "./helper";
import { p } from "./usesParams";
register(${JSON.stringify(v)} + ":" + p.x);`;

        const libs = [helper, topReg, caller, usesParams];
        const run = compileWithCache(cache, libs, entry("v1"), { x: "p1" });
        expect(run.first.shim.dom.map((d) => [d.h, d.fn({})])).toEqual([
            ["onSite:0", "top-own"],
            ["onSite:1", "via-caller:1"],
            ["onSite:2", "v1:p1:2"],
        ]);

        // Recompile with updated entry & params: all 3 handlers register with exact keys, helper keeps calls.n = 2
        const r2 = run.compile(libs, entry("v2"), { x: "p2" });
        expect(r2.shim.dom.map((d) => [d.h, d.fn({})])).toEqual([
            ["onSite:0", "top-own"],
            ["onSite:1", "via-caller:3"],
            ["onSite:2", "v2:p2:4"],
        ]);
    });

    it("keeps cached modules across a failed compile and prunes dropped imports on the next clean compile", () => {
        const cache = new LibModuleCache();
        const stateMod = lib("t/state", `export const token = {};`);
        const okEntry = `import { token } from "./state"; module.exports = token;`;
        const badEntry = `throw new Error("typo before import");`;
        const droppedEntry = `module.exports = "no-state";`;

        const run = compileWithCache(cache, [stateMod], okEntry);
        const tok1 = run.first.exports;

        // Failed compile must NOT prune stateMod
        expect(() => run.compile([stateMod], badEntry)).toThrow("typo before import");
        expect(run.compile([stateMod], okEntry).exports).toBe(tok1);

        // Removing the import prunes it once compile succeeds; re-adding it creates a fresh instance
        expect(run.compile([stateMod], droppedEntry).exports).toBe("no-state");
        expect(run.compile([stateMod], okEntry).exports).not.toBe(tok1);
    });

    it("ScriptModuleRuntime rolls back cache, resolver and liveHost atomically when a second module throws", () => {
        const rt = new ScriptModuleRuntime();
        const modA1 = lib("t/a", `import { tweak } from "tangitweak"; export const ver = "a1"; export const getParam = () => tweak.params({ x: { type: "string", default: "d" } }).x;`);
        const modA2 = lib("t/a", `import { tweak } from "tangitweak"; export const ver = "a2"; export const getParam = () => tweak.params({ x: { type: "string", default: "d" } }).x;`);
        const modB = lib("t/b", `export const val = "b-ok";`);
        const modBBad = lib("t/b", `throw new Error("b boom");`);
        const entry = `import { ver, getParam } from "./a"; import { val } from "./b"; module.exports = { ver, val, getParam };`;

        const runPass = (libs: ShippedLib[], params: Record<string, any>, keepPrevHost = false) => {
            const shim = makePageShim({ ...base, params, world: "page" });
            rt.begin(shim.host);
            try {
                const requireFrom = makeLibRequire(
                    libs,
                    (l, req, m) => scriptFunction(l.src!, l.name)(rt.liveHost, console, req, m, m.exports),
                    { cache: rt.cache }
                );
                const m = { exports: {} as any };
                shim.top(() => scriptFunction(toRunnableJs(entry), "t/index")(shim.host, console, requireFrom("t/index"), m, m.exports));
                rt.commit(keepPrevHost);
                return m.exports;
            } catch (e) {
                rt.rollback();
                throw e;
            }
        };

        const r1 = runPass([modA1, modB], { x: "p1" });
        expect(r1.ver).toBe("a1");
        expect(r1.getParam()).toBe("p1");

        // Compile 2: modA changes (re-evaluates cleanly!) then modB throws -> rollback must restore modA1 AND p1!
        expect(() => runPass([modA2, modBBad], { x: "p2" })).toThrow("b boom");
        expect(r1.getParam()).toBe("p1");

        // Compile 3 with original [modA1, modB] hits the intact committed cache for modA1 (same getParam reference!)
        const r3 = runPass([modA1, modB], { x: "p3" });
        expect(r3.getParam).toBe(r1.getParam);
        expect(r3.getParam()).toBe("p3");

        // keepPrevHost preserves the active host on non-refire compiles
        const r4 = runPass([modA1, modB], { x: "p4" }, true);
        expect(r4.getParam()).toBe("p3");

        // dispose clears committed entries
        rt.dispose();
        const r5 = runPass([modA1, modB], { x: "p5" });
        expect(r5.getParam).not.toBe(r1.getParam);
        expect(r5.getParam()).toBe("p5");
    });

    it("marks libraries that read tweak.toastPane at top level as dynamic", () => {
        const rt = new ScriptModuleRuntime();
        let runs = 0;
        const paneLib = lib("t/pane", `import { tweak } from "tangitweak"; (globalThis as any).__paneLibRuns++; tweak.toastPane("p", () => null);`);
        const entry = `import "./pane";`;
        (globalThis as any).__paneLibRuns = 0;
        try {
            const run = () => {
                rt.begin();
                const req = makeLibRequire([paneLib], (l, r, m) => scriptFunction(l.src!, l.name)(rt.liveHost, console, r, m, m.exports), { cache: rt.cache });
                const c = compileScript(entry, { name: "t/index", importModule: req("t/index"), wrapHost: (h) => rt.bindHost(h as TweakHost) });
                if (c.error) {
                    rt.rollback();
                    throw new Error(c.error);
                }
                rt.commit();
                return c;
            };
            expect(run().handlers.toastPane).toHaveLength(1);
            expect(run().handlers.toastPane).toHaveLength(1);
            expect((globalThis as any).__paneLibRuns).toBe(2);
            runs = (globalThis as any).__paneLibRuns;
        } finally {
            delete (globalThis as any).__paneLibRuns;
        }
        expect(runs).toBe(2);
    });

    it("rewrites import.meta to ({hot:module.hot}) with 1:1 lines without touching strings, comments or properties", () => {
        const src = [
            `const a = import.meta.hot?.data;`,
            `const b = "import.meta.hot";`,
            `const c = \`import.meta.hot\`;`,
            `// import.meta.hot`,
            `const d = ({ import: { meta: 1 } }).import.meta;`,
            `const e = import`,
            `  .meta.hot;`,
            `export const line = new Error().stack;`,
        ].join("\n");
        const out = toRunnableJs(src);
        expect(out.split("\n").length).toBe(src.split("\n").length);
        expect(out).toContain(`const a = ({hot:module.hot}).hot?.data;`);
        expect(out).toContain(`const b = "import.meta.hot";`);
        expect(out).toContain("const c = `import.meta.hot`;");
        expect(out).toContain(`// import.meta.hot`);
        expect(out).toContain(`({ import: { meta: 1 } }).import.meta;`);
        expect(out).toContain(`({hot:module.hot}\n).hot;`);

        // Background compile (no prepareModule): import.meta.hot is undefined
        const bg = compileScript(`export const hasHot = Boolean(import.meta.hot); export const val = import.meta.hot?.data.x ?? "bg";`, { name: "bg/index" });
        expect(bg.error).toBeNull();
        expect(bg.exports).toEqual({ hasHot: false, val: "bg" });
    });

    it("ScriptModuleRuntime drives import.meta.hot data, dispose, accept, prune, rollback and error isolation", () => {
        const events: string[] = [];
        const errors: string[] = [];
        const rt = new ScriptModuleRuntime({
            onError: (e, ctx) => errors.push(`${ctx}: ${(e as Error).message}`),
        });
        (globalThis as any).__hmrEv = events;
        try {
            const runPass = (entryCode: string, libs: ShippedLib[]) => {
                rt.begin();
                try {
                    const entryFn = scriptFunction(toRunnableJs(entryCode), "t/index");
                    const shim = makePageShim({ ...base, world: "page" });
                    rt.bindHost(shim.host);
                    const req = makeLibRequire(
                        libs,
                        (l, r, m) => {
                            const libFn = scriptFunction(l.src!, l.name);
                            if (!l.syntaxError) rt.prepareModule(l.name, m);
                            libFn(rt.liveHost, console, r, m, m.exports);
                        },
                        { cache: rt.cache }
                    );
                    const m: { exports: any; hot?: any } = { exports: {} };
                    rt.prepareModule("t/index", m);
                    shim.top(() => entryFn(shim.host, console, req("t/index"), m, m.exports));
                    rt.commit();
                    return m.exports;
                } catch (e) {
                    rt.rollback();
                    throw e;
                }
            };

            const steady = lib(
                "t/steady",
                `const ev = (globalThis as any).__hmrEv;
                ev.push("steady:eval");
                export let hits = (import.meta.hot?.data.hits ?? 0) + 1;
                import.meta.hot?.dispose((d) => { ev.push("steady:dispose"); d.hits = hits; });
                import.meta.hot?.prune(() => { ev.push("steady:prune"); });
                import.meta.hot?.accept((m) => { ev.push("steady:accept:" + m.hits); });`
            );
            const makeCounter = (step: number, extra = "") =>
                lib(
                    "t/counter",
                    `const ev = (globalThis as any).__hmrEv;
                    export let n = (import.meta.hot?.data.n ?? 0) + ${step};
                    ev.push("counter:eval:" + n);
                    import.meta.hot?.dispose((d) => { ev.push("counter:dispose:" + n); d.n = n; ${extra} });
                    import.meta.hot?.prune((d) => { ev.push("counter:prune:" + d.n); });
                    import.meta.hot?.accept((m) => { ev.push("counter:accept:" + m.n); });`
                );
            const makeEntry = (tag: string, withSteady = true, fail = "") =>
                `import { n } from "./counter";
                ${withSteady ? `import { hits } from "./steady";` : `const hits = -1;`}
                const ev = (globalThis as any).__hmrEv;
                export const info = "${tag}:" + n + ":" + hits + ":" + (import.meta.hot?.data.prev ?? "none");
                ev.push("entry:eval:" + info);
                import.meta.hot?.dispose((d) => { ev.push("entry:dispose:${tag}"); d.prev = "${tag}"; });
                import.meta.hot?.prune(() => { ev.push("entry:prune:${tag}"); });
                import.meta.hot?.accept((m) => { ev.push("entry:accept:" + m.info); });
                ${fail}`;

            // 1. Initial load: no dispose, accept or prune fires
            const r1 = runPass(makeEntry("e1"), [steady, makeCounter(1)]);
            expect(r1.info).toBe("e1:1:1:none");
            expect(events).toEqual(["counter:eval:1", "steady:eval", "entry:eval:e1:1:1:none"]);
            events.length = 0;

            // 2. Edit entry + counter; steady is unchanged -> steady stays cached (no dispose/accept)
            const r2 = runPass(makeEntry("e2"), [steady, makeCounter(10)]);
            expect(r2.info).toBe("e2:11:1:e1");
            expect(events).toEqual([
                "entry:dispose:e1",
                "counter:dispose:1",
                "counter:eval:11",
                "entry:eval:e2:11:1:e1",
                "counter:accept:11",
                "entry:accept:e2:11:1:e1",
            ]);
            events.length = 0;

            // 3. Syntax error in entry skips dispose completely
            expect(() => runPass(`export const broken = (`, [steady, makeCounter(10)])).toThrow();
            expect(events).toEqual([]);

            // 4. Runtime throw after dispose rolls back staged callbacks and skips accept
            expect(() => runPass(makeEntry("eBad", true, `throw new Error("boom");`), [steady, makeCounter(10)])).toThrow("boom");
            expect(events).toEqual(["entry:dispose:e2", "entry:eval:eBad:11:1:e2"]);
            events.length = 0;

            // 5. Drop steady import + throwing dispose callback -> error isolated, steady disposed & pruned
            const r3 = runPass(makeEntry("e3", false), [steady, makeCounter(5, `throw new Error("dispose fail");`)]);
            expect(r3.info).toBe("e3:16:-1:e2");
            expect(events).toEqual([
                "entry:dispose:e2",
                "counter:dispose:11",
                "counter:eval:16",
                "entry:eval:e3:16:-1:e2",
                "counter:accept:16",
                "entry:accept:e3:16:-1:e2",
                "steady:dispose",
                "steady:prune",
            ]);
            events.length = 0;

            // 6. Re-importing pruned steady starts with fresh empty data; counter's throwing dispose is isolated
            const r4 = runPass(makeEntry("e4", true), [steady, makeCounter(1)]);
            expect(r4.info).toBe("e4:17:1:e3");
            expect(errors).toEqual(["t/counter import.meta.hot.dispose: dispose fail"]);
            events.length = 0;

            // 7. runtime.dispose() runs dispose + prune for every active module once (idempotent)
            rt.dispose();
            expect(events).toEqual([
                "steady:dispose",
                "steady:prune",
                "entry:dispose:e4",
                "entry:prune:e4",
                "counter:dispose:17",
                "counter:prune:17",
            ]);
            events.length = 0;
            rt.dispose();
            expect(events).toEqual([]);
        } finally {
            delete (globalThis as any).__hmrEv;
        }
    });
});

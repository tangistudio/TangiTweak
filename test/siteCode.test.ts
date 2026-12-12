import { describe, it, expect, vi, afterEach } from "vitest";
import { SITE_QUEUE, packageUnit, scriptUnit, siteKey, siteUnits, unitsGate } from "../src/shared/siteCode";
import { bundleSiteUnits, siteScripts } from "../src/background/engine/pipeline";
import { EVAL_WRAPPER_LINES } from "../src/shared/scriptError";

/** runs a unit's source with `globalThis` = `g` */
const run = (unit: string, g: any) => new Function("globalThis", unit)(g);

describe("onSite units (Chrome MV3 userScripts in the MAIN world)", () => {
    it("a script unit keeps the user's line 1 at EVAL_WRAPPER_LINES + 1 and runs strict", () => {
        const js = 'exports.x = module.n + 1;\nexports.strict = this === undefined;';
        const u = scriptUnit("hello.ts", js);
        expect(u.split("\n").indexOf("exports.x = module.n + 1;")).toBe(EVAL_WRAPPER_LINES);
        expect(u).toMatch(/\/\/# sourceURL=\S+$/);
        const g: any = {};
        run(u, g);
        const [[key, fn]] = g[Symbol.for(SITE_QUEUE)];
        expect(key).toBe(siteKey("hello.ts", js));
        const exports: any = {};
        fn.call(undefined, console, null, { exports, n: 1 }, exports);
        expect(exports).toEqual({ x: 2, strict: true });
    });

    it("a package unit runs sloppy with the CommonJS parameters", () => {
        const g: any = {};
        run(packageUnit("https://unpkg.com/p@1/index.js", "module.exports = typeof __ttStyle + typeof global;"), g);
        const [[key, fn]] = g[Symbol.for(SITE_QUEUE)];
        expect(key).toBe(siteKey("https://unpkg.com/p@1/index.js", "module.exports = typeof __ttStyle + typeof global;"));
        const module: any = { exports: {} };
        fn(null, module, module.exports, {}, g, () => {});
        expect(module.exports).toBe("functionobject");
    });

    it("keys change with the code, not just the name", () => {
        expect(siteKey("a.ts", "1")).toBe(siteKey("a.ts", "1"));
        expect(siteKey("a.ts", "1")).not.toBe(siteKey("a.ts", "2"));
        expect(siteKey("a.ts", "1")).not.toBe(siteKey("b.ts", "1"));
    });

    it("the hook takes units pushed before and after it starts; the first unit with a key wins", () => {
        const g: any = {};
        run(scriptUnit("a.ts", "exports.v = 'early'"), g);
        const onUnit = vi.fn();
        const units = siteUnits(onUnit, g);
        expect(units.get(siteKey("a.ts", "exports.v = 'early'"))).toBeTypeOf("function");
        expect(onUnit).not.toHaveBeenCalled();
        run(scriptUnit("b.ts", "exports.v = 'late'"), g);
        expect(onUnit).toHaveBeenCalledTimes(1);
        expect(units.get(siteKey("b.ts", "exports.v = 'late'"))).toBeTypeOf("function");
        const first = units.get(siteKey("b.ts", "exports.v = 'late'"));
        g[Symbol.for(SITE_QUEUE)].push([siteKey("b.ts", "exports.v = 'late'"), () => "forged"]);
        expect(units.get(siteKey("b.ts", "exports.v = 'late'"))).toBe(first);
        // the queue can't be replaced
        expect(() => {
            "use strict";
            g[Symbol.for(SITE_QUEUE)] = [];
        }).toThrow();
        expect(units.get("missing")).toBeUndefined();
    });
});

describe("onSite units an open page lacks", () => {
    afterEach(() => vi.useRealTimers());

    /** a hook whose status names the units `want`, of which `have` arrived */
    function hook() {
        const want = new Set<string>();
        const have = new Set<string>();
        const seen: string[] = [];
        const gate = unitsGate({
            missing: () => [...want].filter((k) => !have.has(k)),
            ask: (keys) => seen.push(`ask ${keys.join()}`),
            compile: (hot) => seen.push(`compile${hot ? " hot" : ""} ${[...want].filter((k) => have.has(k)).join()}`),
            timedOut: () => seen.push("timed out"),
            waitMs: 5000,
            retryMs: 1500,
        });
        return {
            seen,
            status(keys: string[], hot = false) {
                want.clear();
                keys.forEach((k) => want.add(k));
                gate.status(hot);
            },
            arrive(key: string) {
                have.add(key);
                gate.unit();
            },
        };
    }

    it("a status whose units are all here compiles at once, without asking", () => {
        const h = hook();
        h.arrive("a");
        h.status(["a"]);
        expect(h.seen).toEqual(["compile a"]);
    });

    it("asks for the units it lacks and compiles when the last one arrives", () => {
        vi.useFakeTimers();
        const h = hook();
        h.arrive("a");
        h.status(["a", "b", "lib"], true);
        expect(h.seen).toEqual(["ask b,lib"]);
        h.arrive("b");
        expect(h.seen).toHaveLength(1);
        h.arrive("lib");
        expect(h.seen).toEqual(["ask b,lib", "compile hot a,b,lib"]);
        vi.advanceTimersByTime(6000);
        expect(h.seen).toHaveLength(2);
    });

    it("a newer status asks again and keeps a waiting hot update hot", () => {
        vi.useFakeTimers();
        const h = hook();
        h.status(["a"], true);
        h.status(["b"]);
        h.arrive("a");
        expect(h.seen).toEqual(["ask a", "ask b"]);
        h.arrive("b");
        expect(h.seen).toEqual(["ask a", "ask b", "compile hot b"]);
    });

    it("asks again while units are missing (a delivery can fail), for what is still missing, until they arrive", () => {
        vi.useFakeTimers();
        const h = hook();
        h.status(["a", "b"], true);
        vi.advanceTimersByTime(1500);
        expect(h.seen).toEqual(["ask a,b", "ask a,b"]);
        h.arrive("a");
        vi.advanceTimersByTime(1500);
        expect(h.seen).toEqual(["ask a,b", "ask a,b", "ask b"]);
        h.arrive("b");
        expect(h.seen).toEqual(["ask a,b", "ask a,b", "ask b", "compile hot a,b"]);
        vi.advanceTimersByTime(10000);
        expect(h.seen).toHaveLength(4);
    });

    it("units that never come: compiles what is here after the wait; when they come after all, they run as a hot update", () => {
        vi.useFakeTimers();
        const h = hook();
        h.arrive("a");
        h.status(["a", "b"]);
        vi.advanceTimersByTime(4999);
        expect(h.seen).toEqual(["ask b", "ask b", "ask b", "ask b"]);
        vi.advanceTimersByTime(1);
        expect(h.seen.slice(4)).toEqual(["timed out", "compile a"]);
        // no more asks once the wait ran out
        vi.advanceTimersByTime(10000);
        h.arrive("other");
        expect(h.seen).toHaveLength(6);
        h.arrive("b");
        expect(h.seen.slice(6)).toEqual(["compile hot a,b"]);
        // once only
        h.arrive("c");
        expect(h.seen).toHaveLength(7);
    });

    it("the background answers with the bundle's own units that have the asked keys", () => {
        const bundle = {
            domHandlers: [
                { name: "one/index", src: "1", fk: siteKey("one/index", "1") },
                { name: "two/index", src: "2", fk: siteKey("two/index", "2") },
            ],
            libs: [
                { name: "one/lib", src: "L", fk: siteKey("one/lib", "L") },
                { name: "https://unpkg.com/p@1/index.js", pkg: { js: "P" } as any, fk: siteKey("https://unpkg.com/p@1/index.js", "P") },
                { name: "one/data.json", json: "{}" },
            ],
        };
        const keys = new Set([siteKey("two/index", "2"), siteKey("one/lib", "L"), siteKey("https://unpkg.com/p@1/index.js", "P"), siteKey("one/index", "an older save"), "anything else"]);
        expect(bundleSiteUnits(bundle, keys)).toEqual([scriptUnit("two/index", "2"), scriptUnit("one/lib", "L"), packageUnit("https://unpkg.com/p@1/index.js", "P")]);
        expect(bundleSiteUnits(bundle, new Set())).toEqual([]);
    });

    it("batches multiple package modules into a single runnable unit while keeping script units separate", () => {
        const k1 = siteKey("https://unpkg.com/a@1/a.js", "module.exports = 1; // trailing comment");
        const k2 = siteKey("https://unpkg.com/a@1/b.js", "module.exports = 2;");
        const ks = siteKey("app/index", "exports.ok = true;");
        const units = bundleSiteUnits(
            {
                domHandlers: [{ name: "app/index", src: "exports.ok = true;", fk: ks }],
                libs: [
                    { name: "https://unpkg.com/a@1/a.js", pkg: { js: "module.exports = 1; // trailing comment" } as any, fk: k1 },
                    { name: "https://unpkg.com/a@1/b.js", pkg: { js: "module.exports = 2;" } as any, fk: k2 },
                ],
            },
            new Set([ks, k1, k2])
        );
        expect(units).toHaveLength(2);
        expect(units[0]).toBe(scriptUnit("app/index", "exports.ok = true;"));
        const g: any = {};
        run(units[1], g);
        const queued: [string, Function][] = g[Symbol.for(SITE_QUEUE)];
        expect(queued.map(([k]) => k)).toEqual([k1, k2]);
        const m1: any = { exports: {} };
        const m2: any = { exports: {} };
        queued[0][1](null, m1, m1.exports, {}, g, () => {});
        queued[1][1](null, m2, m2.exports, {}, g, () => {});
        expect([m1.exports, m2.exports]).toEqual([1, 2]);
    });

    it("a tweak's package modules go in one unit per package version, the same string for every tweak importing the same modules", () => {
        const X = ["https://unpkg.com/x@1.0.0/index.js", "https://unpkg.com/x@1.0.0/util.js"];
        const Y = "https://unpkg.com/@s/y@2.0.0/index.js";
        const pkgs: any = {
            aliases: {},
            modules: {
                [X[0]]: { js: "module.exports = require('./util.js');", requires: { "./util.js": X[1] } },
                [X[1]]: { js: "module.exports = 'x';", requires: {} },
                [Y]: { js: "module.exports = 'y';", requires: {} },
            },
        };
        const tweak = (id: string, deps: string[]) => ({
            script: { id, enabled: true, code: `exports.id = "${id}";`, meta: { name: id } } as any,
            analyzed: { error: null, deps, meta: { active: true, routes: [{ kind: "onDocument", api: "onSite", index: 0, url: ["*"] }] } } as any,
        });
        const ts = [tweak("a", [X[0], Y]), tweak("b", [X[0]])];
        const build = () => siteScripts(ts.map((t) => t.script), new Map(ts.map((t) => [t.script.id, t.analyzed])), pkgs);
        const [a, b] = build();
        // a: its own unit, x's unit (both modules), y's unit; b: its own, the same x unit
        expect(a.units).toHaveLength(3);
        expect(b.units).toHaveLength(2);
        expect(a.units).toContain(b.units[1]);
        expect(a.keys).toContain(b.keys![1]);
        const queued = (u: string) => {
            const g: any = {};
            run(u, g);
            return g[Symbol.for(SITE_QUEUE)].map(([k]: [string]) => k);
        };
        const key = (url: string) => siteKey(url, pkgs.modules[url].js);
        expect(queued(b.units[1])).toEqual([key(X[0]), key(X[1])]);
        expect(a.units.slice(1).map(queued).sort()).toEqual([[key(X[0]), key(X[1])], [key(Y)]].sort());
        // the next build: the same keys and units
        expect(build()).toEqual([a, b]);
    });

    it("a script unit with a syntax error still registers under its siteKey and throws SyntaxError when run", () => {
        const broken = "export function f( {";
        const u = scriptUnit("bonsai/shared/ui/top-layer", broken, "SyntaxError: Unexpected token (line 1)");
        const g: any = {};
        run(u, g);
        const [[key, fn]] = g[Symbol.for(SITE_QUEUE)];
        expect(key).toBe(siteKey("bonsai/shared/ui/top-layer", broken));
        expect(() => fn.call(undefined, console, null, { exports: {} }, {})).toThrow(SyntaxError);
        expect(() => fn.call(undefined, console, null, { exports: {} }, {})).toThrow(/Unexpected token \(line 1\)/);
        // bundleSiteUnits forwards syntaxError so on-demand delivery registers the throwing unit too
        const [delivered] = bundleSiteUnits(
            { domHandlers: [], libs: [{ name: "bonsai/shared/ui/top-layer", src: broken, fk: key, syntaxError: "SyntaxError: Unexpected token (line 1)" }] },
            new Set([key])
        );
        expect(delivered).toBe(u);
    });

    it("giveUp ends the wait at once; retry asks again after a wait timed out", () => {
        vi.useFakeTimers();
        const want = new Set(["a", "b"]);
        const have = new Set(["a"]);
        const seen: string[] = [];
        const gate = unitsGate({
            missing: () => [...want].filter((k) => !have.has(k)),
            ask: (keys) => seen.push(`ask ${keys.join()}`),
            compile: (hot) => seen.push(`compile${hot ? " hot" : ""} ${[...want].filter((k) => have.has(k)).join()}`),
            timedOut: () => seen.push("timed out"),
            waitMs: 5000,
            retryMs: 1500,
        });
        gate.status(true);
        expect(seen).toEqual(["ask b"]);
        // background says reload is unavoidable (e.g. no userScripts.execute): stops waiting without a 5 s timeout
        gate.giveUp();
        expect(seen).toEqual(["ask b", "compile hot a"]);
        vi.advanceTimersByTime(10000);
        // retry is a no-op after giveUp (execute is permanently unavailable)
        gate.retry();
        expect(seen).toHaveLength(2);
        // after an actual timeout (e.g. throttled background tab), retry asks again when the tab becomes visible
        gate.status(true);
        vi.advanceTimersByTime(5000);
        expect(seen[seen.length - 2]).toBe("timed out");
        expect(seen[seen.length - 1]).toBe("compile hot a");
        const beforeRetry = seen.length;
        gate.retry();
        expect(seen.slice(beforeRetry)).toEqual(["ask b"]);
        have.add("b");
        gate.unit();
        expect(seen.slice(beforeRetry)).toEqual(["ask b", "compile hot a,b"]);
    });
});

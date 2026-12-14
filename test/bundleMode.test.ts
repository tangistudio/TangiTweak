// Development and optimized onSite code (engine/bundleMode.ts): a tweak's
// package modules are swapped for minified bodies once it is optimized.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { SITE_QUEUE, siteKey } from "../src/shared/siteCode";
import { minifyModule } from "../src/shared/minifyModule";
import { bundleSiteUnits, siteScripts } from "../src/background/engine/bundleSnapshot";
import {
    AUTO_OPTIMIZE_MS,
    bundleModes,
    bundleModesIdle,
    bundleStatuses,
    loadBundleModes,
    observeSite,
    onBundleModesChanged,
    resetBundleModes,
    setBundleModeSettings,
    type BundleModes,
} from "../src/background/engine/bundleMode";

/** runs a unit's source with `globalThis` = `g`: its [key, fn] pushes */
const pushes = (unit: string): [string, Function][] => {
    const g: any = {};
    new Function("globalThis", unit)(g);
    return g[Symbol.for(SITE_QUEUE)];
};
/** what a package module's pushed function exports */
const exportsOf = (fn: Function, require: (s: string) => any = () => undefined) => {
    const module: any = { exports: {} };
    fn.call(module.exports, require, module, module.exports, { env: { NODE_ENV: "production" } }, {}, () => {});
    return module.exports;
};

const X = ["https://unpkg.com/x@1.0.0/index.js", "https://unpkg.com/x@1.0.0/util.js"];
const pkgs: any = {
    aliases: {},
    modules: {
        [X[0]]: {
            js: "var util = require('./util.js');\nfunction twice(value) {\n  return util.base * 2;\n}\nmodule.exports = { twice: twice, self: this === module.exports };",
            requires: { "./util.js": X[1] },
        },
        [X[1]]: { js: "var unusedLocal = 1;\nexports.base = 21; // the base", requires: {} },
    },
};
const tweak = (id: string, code = `exports.id = "${id}";`) => ({
    script: { id, enabled: true, code, meta: { name: id } } as any,
    analyzed: { error: null, deps: [X[0]], meta: { active: true, routes: [{ kind: "onDocument", api: "onSite", index: 0, url: ["*"] }] } } as any,
});
const build = (ts: ReturnType<typeof tweak>[], modes?: BundleModes, minifiedUsed?: Map<string, string>) =>
    siteScripts(
        ts.map((t) => t.script),
        new Map(ts.map((t) => [t.script.id, t.analyzed])),
        pkgs,
        modes,
        minifiedUsed
    );
const keyOf = (url: string) => siteKey(url, pkgs.modules[url].js);

describe("optimized onSite code (siteScripts)", () => {
    const minified = new Map<string, string>();
    beforeEach(async () => {
        minified.clear();
        for (const u of X) minified.set(keyOf(u), await minifyModule(pkgs.modules[u].js));
    });
    const modes = (optimized: string[]): BundleModes => ({ optimize: (id) => optimized.includes(id), minified: (k) => minified.get(k) });

    it("an optimized tweak's package unit has the minified bodies under the same keys, and a registration that differs", () => {
        const devUsed = new Map<string, string>();
        const optUsed = new Map<string, string>();
        const [devA] = build([tweak("a")], modes([]), devUsed);
        const [optA] = build([tweak("a")], modes(["a"]), optUsed);
        // own code stays as written
        expect(optA.units[0]).toBe(devA.units[0]);
        // the package unit: same push keys, smaller code, same exports
        const [dev, opt] = [pushes(devA.units[1]), pushes(optA.units[1])];
        expect(opt.map(([k]) => k)).toEqual([keyOf(X[0]), keyOf(X[1])]);
        expect(opt.map(([k]) => k)).toEqual(dev.map(([k]) => k));
        expect(optA.units[1].length).toBeLessThan(devA.units[1].length);
        const util = exportsOf(opt[1][1]);
        expect(exportsOf(opt[0][1], () => util).twice()).toBe(42);
        // the registration changes (re-registered), the development identity doesn't
        expect(optA.keys).not.toEqual(devA.keys);
        expect(optA.bundle!.devSig).toBe(devA.bundle!.devSig);
        expect(optA.bundle!.optimize).toBe(true);
        // a frame asking for those keys gets the body the registration has
        const asked = { domHandlers: [], libs: X.map((u) => ({ name: u, pkg: pkgs.modules[u], fk: keyOf(u) })) };
        expect(bundleSiteUnits(asked, new Set(X.map(keyOf)), optUsed)).toEqual([optA.units[1]]);
        // a frame of the earlier snapshot (its registration as written) gets that one, whichever was built last
        expect(bundleSiteUnits(asked, new Set(X.map(keyOf)), devUsed)).toEqual([devA.units[1]]);
    });

    it("a package module a tweak in development imports stays as written for every tweak (a page has one copy)", () => {
        const ts = [tweak("a"), tweak("b")];
        const [devA, devB] = build(ts, modes([]));
        const used = new Map<string, string>();
        const [optA, optB] = build(ts, modes(["a"]), used);
        // whichever registration a page runs first, the module is the one b debugs
        expect(optA.units).toEqual(devA.units);
        expect(optB.units).toEqual(devB.units);
        expect(optA.bundle).toMatchObject({ optimize: true, shared: X.map(keyOf) });
        expect(bundleSiteUnits({ domHandlers: [], libs: X.map((u) => ({ name: u, pkg: pkgs.modules[u], fk: keyOf(u) })) }, new Set(X.map(keyOf)), used)).toEqual([devA.units[1]]);
        // both optimized: both minified
        const [bothA, bothB] = build(ts, modes(["a", "b"]));
        expect(bothA.units[1]).toBe(bothB.units[1]);
        expect(bothA.units[1].length).toBeLessThan(devA.units[1].length);
    });

    it("a module without a minified body runs as written", () => {
        minified.delete(keyOf(X[1]));
        const [a] = build([tweak("a")], modes(["a"]));
        const [, util] = pushes(a.units[1]);
        expect(util[1].toString()).toContain("// the base");
    });
});

describe("bundle modes (Auto, Development, Optimized)", () => {
    let local: Record<string, any>;
    let alarms: { name: string; when: number }[];
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(1_000_000);
        (globalThis as any).indexedDB = new IDBFactory();
        local = {};
        alarms = [];
        (globalThis as any).chrome = {
            storage: {
                local: {
                    get: async (keys: string[]) => Object.fromEntries(keys.filter((k) => k in local).map((k) => [k, structuredClone(local[k])])),
                    set: async (o: any) => Object.assign(local, structuredClone(o)),
                },
            },
            alarms: { create: (name: string, o: { when: number }) => alarms.push({ name, when: o.when }) },
            runtime: {},
        };
        (globalThis as any).__ttMinify = (js: string) =>
            minifyModule(js).then(
                (min) => ({ min }),
                (e) => ({ error: String(e) })
            );
        resetBundleModes();
    });
    afterEach(() => {
        vi.useRealTimers();
        delete (globalThis as any).__ttMinify;
        delete (globalThis as any).chrome;
    });

    /** a build as the pipeline does it: siteScripts with the modes, then observeSite */
    const reload = (ts: ReturnType<typeof tweak>[]) => {
        const site = build(ts, bundleModes);
        observeSite(
            site,
            ts.map((t) => t.script.id)
        );
        return site;
    };

    it("Auto: development until the code has been unchanged for 30 minutes, then minified in the background and re-registered", async () => {
        await loadBundleModes();
        const changed = vi.fn();
        onBundleModesChanged(changed);
        const [first] = reload([tweak("a")]);
        expect(first.bundle!.optimize).toBe(false);
        expect(alarms[alarms.length - 1]).toEqual({ name: "ttBundleOptimize", when: 1_000_000 + AUTO_OPTIMIZE_MS });
        expect(bundleStatuses().a).toMatchObject({ mode: "auto", state: "dev", optimizesAt: 1_000_000 + AUTO_OPTIMIZE_MS });
        vi.setSystemTime(1_000_000 + AUTO_OPTIMIZE_MS - 1);
        expect(reload([tweak("a")])[0].bundle!.optimize).toBe(false);
        vi.setSystemTime(1_000_000 + AUTO_OPTIMIZE_MS);
        // turned stable: optimized, but the modules aren't minified yet (same registration)
        const [stable] = reload([tweak("a")]);
        expect(stable.bundle!.optimize).toBe(true);
        expect(stable.keys).toEqual(first.keys);
        expect(bundleStatuses().a.state).toBe("optimizing");
        await bundleModesIdle();
        expect(changed).toHaveBeenCalledTimes(1);
        const [optimized] = reload([tweak("a")]);
        expect(optimized.keys).not.toEqual(first.keys);
        expect(bundleStatuses().a).toMatchObject({ state: "optimized", modules: 2, done: 2 });
        expect(bundleStatuses().a.optimizedBytes).toBeLessThan(bundleStatuses().a.devBytes);
        // an edit: development again at once, and the wait starts over
        const [edited] = reload([tweak("a", "exports.id = 'edited';")]);
        expect(edited.bundle!.optimize).toBe(false);
        expect(edited.units.slice(1)).toEqual(first.units.slice(1));
    });

    it("a restarted background keeps the wait and the minified modules: no development code in between", async () => {
        await loadBundleModes();
        reload([tweak("a")]);
        vi.setSystemTime(1_000_000 + AUTO_OPTIMIZE_MS);
        reload([tweak("a")]);
        await bundleModesIdle();
        const [before] = reload([tweak("a")]);
        await vi.waitFor(async () => {
            resetBundleModes();
            await loadBundleModes();
            expect(bundleModes.minified(keyOf(X[0]))).toBeDefined();
        });
        const [after] = reload([tweak("a")]);
        expect(after.keys).toEqual(before.keys);
    });

    it("Optimized and Development ignore the wait; a tweak's override beats the global mode", async () => {
        await loadBundleModes();
        await setBundleModeSettings({ mode: "optimized", tweaks: { b: "dev" } });
        const [a, b] = reload([tweak("a"), tweak("b")]);
        expect([a.bundle!.optimize, b.bundle!.optimize]).toEqual([true, false]);
        await setBundleModeSettings({ mode: "dev" });
        expect(reload([tweak("a")])[0].bundle!.optimize).toBe(false);
        expect(local.ttBundleMode).toEqual({ mode: "dev" });
    });

    it("a module the minifier fails on runs as written and isn't tried again", async () => {
        const minify = vi.fn(async () => ({ error: "Unexpected token" }));
        (globalThis as any).__ttMinify = minify;
        await loadBundleModes();
        await setBundleModeSettings({ mode: "optimized" });
        const [dev] = build([tweak("a")]);
        reload([tweak("a")]);
        await bundleModesIdle();
        expect(minify).toHaveBeenCalledTimes(2);
        const [a] = reload([tweak("a")]);
        await bundleModesIdle();
        expect(minify).toHaveBeenCalledTimes(2);
        expect(a.units).toEqual(dev.units);
        expect(bundleStatuses().a).toMatchObject({ state: "optimized", done: 2, optimizedBytes: bundleStatuses().a.devBytes });
    });

    it("a tweak turned off keeps its minified modules, also across a restart; deleted, they go", async () => {
        const minify = vi.fn((globalThis as any).__ttMinify);
        (globalThis as any).__ttMinify = minify;
        await loadBundleModes();
        await setBundleModeSettings({ mode: "optimized" });
        reload([tweak("a")]);
        await bundleModesIdle();
        expect(minify).toHaveBeenCalledTimes(2);
        // turned off: no onSite code built for it, but it's still a tweak
        observeSite([], ["a"]);
        expect(bundleModes.minified(keyOf(X[0]))).toBeDefined();
        await vi.waitFor(async () => {
            resetBundleModes();
            await loadBundleModes();
            expect(bundleModes.minified(keyOf(X[0]))).toBeDefined();
        });
        observeSite([], ["a"]);
        // on again: the modules aren't minified again
        reload([tweak("a")]);
        await bundleModesIdle();
        expect(minify).toHaveBeenCalledTimes(2);
        expect(bundleStatuses().a).toMatchObject({ state: "optimized", done: 2 });
        observeSite([], []);
        expect(bundleModes.minified(keyOf(X[0]))).toBeUndefined();
    });
});

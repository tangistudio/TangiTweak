// The Editor's view of development vs optimized onSite code (ui/state/bundleModes.ts).
import { describe, expect, it } from "vitest";
import { bundleBadge, withTweakMode } from "../src/ui/state/bundleModes";

const now = 1_000_000;
const st = (o: object) => ({ mode: "auto", state: "dev", devBytes: 2_621_440, optimizedBytes: 2_621_440, modules: 389, done: 0, ...o }) as any;

describe("bundleBadge", () => {
    it("says what the tweak runs, how big, and when Auto optimizes it", () => {
        const dev = bundleBadge(st({ optimizesAt: now + 12 * 60_000 }), now)!;
        expect(dev.label).toBe("Development");
        expect(dev.title).toContain("389 package modules (2.5 MB) as written");
        expect(dev.title).toContain("Auto optimizes it in 12 min if you don't change it.");
        expect(bundleBadge(st({ optimizesAt: now - 1 }), now)!.title).toContain("Auto optimizes it shortly.");
        expect(bundleBadge(st({ mode: "dev" }), now)!.title).toContain("set to always run development code");

        expect(bundleBadge(st({ state: "optimizing", done: 97 }), now)).toMatchObject({ label: "Optimizing 24%", state: "optimizing" });

        const opt = bundleBadge(st({ state: "optimized", done: 389, optimizedBytes: 1_048_576 }), now)!;
        expect(opt.label).toBe("Optimized");
        expect(opt.title).toContain("2.5 MB → 1.0 MB (−60%)");
    });

    it("shows nothing for a tweak without packages: its code always runs as written", () => {
        expect(bundleBadge(st({ modules: 0, devBytes: 0, optimizedBytes: 0 }), now)).toBeNull();
        expect(bundleBadge(undefined, now)).toBeNull();
    });
});

describe("withTweakMode", () => {
    it("sets and clears one tweak's override, keeping the global mode", () => {
        const a = withTweakMode({ mode: "auto" }, "t1", "optimized");
        expect(a).toEqual({ mode: "auto", tweaks: { t1: "optimized" } });
        expect(withTweakMode(a, "t2", "dev")).toEqual({ mode: "auto", tweaks: { t1: "optimized", t2: "dev" } });
        expect(withTweakMode(a, "t1", "follow")).toEqual({ mode: "auto" });
    });
});

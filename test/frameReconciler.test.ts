import { describe, it, expect, vi } from "vitest";
import { missingUnitKeys, reconcileFrameUnits, requiredUnitKeys, type ReconcilableBundle } from "../src/background/engine/frameReconciler";
import { siteKey } from "../src/shared/siteCode";

function makeBundle(): ReconcilableBundle {
    const h1 = { name: "alpha.ts", src: "exports.a = 1;", fk: siteKey("alpha.ts", "exports.a = 1;") };
    const h2 = { name: "beta.ts", src: "exports.b = 2;", fk: siteKey("beta.ts", "exports.b = 2;") };
    const lib = { id: "lib1", name: "util.ts", src: "exports.u = 3;", fk: siteKey("util.ts", "exports.u = 3;") };
    return { domHandlers: [h1, h2], libs: [lib] };
}

describe("frameReconciler", () => {
    it("computes required and missing unit keys across push and pull paths", () => {
        const bundle = makeBundle();
        const req = requiredUnitKeys(bundle);
        expect(req.size).toBe(3);

        const [k1, k2, kLib] = [...req];
        // Push mode (no requested filter): subtracts `have`
        expect([...missingUnitKeys(bundle, [k1])]).toEqual([k2, kLib]);

        // Pull mode (with requested filter): intersects with required, ignoring forged/foreign keys
        expect([...missingUnitKeys(bundle, [k1], [k1, k2, "foreign-key"])]).toEqual([k2]);
    });

    it("returns reload when missing units exist and userScripts.execute is unavailable", async () => {
        const bundle = makeBundle();
        const runUnits = vi.fn().mockResolvedValue(undefined);
        const res = await reconcileFrameUnits({
            target: { tabId: 1, frameId: 0 },
            bundle,
            canExecute: false,
            runUnits,
        });
        expect(res).toEqual({ status: "reload", dispatched: 0 });
        expect(runUnits).not.toHaveBeenCalled();
    });

    it("executes only the missing diff and skips execution when frame already holds all units", async () => {
        const bundle = makeBundle();
        const allKeys = [...requiredUnitKeys(bundle)];
        const runUnits = vi.fn().mockResolvedValue(undefined);

        const noop = await reconcileFrameUnits({
            target: { tabId: 7, frameId: 0 },
            bundle,
            have: allKeys,
            canExecute: true,
            runUnits,
        });
        expect(noop).toEqual({ status: "ok", dispatched: 0 });
        expect(runUnits).not.toHaveBeenCalled();

        const partial = await reconcileFrameUnits({
            target: { tabId: 7, frameId: 0, documentId: "doc-1" },
            bundle,
            have: [allKeys[0], allKeys[1]],
            active: true,
            canExecute: true,
            runUnits,
        });
        expect(partial).toEqual({ status: "ok", dispatched: 1 });
        expect(runUnits).toHaveBeenCalledTimes(1);
        expect(runUnits.mock.calls[0][0]).toEqual({ tabId: 7, frameId: 0, documentId: "doc-1" });
        expect(runUnits.mock.calls[0][1]).toHaveLength(1);
        expect(runUnits.mock.calls[0][2]).toBe(true);
    });

    it("bounds wait time on proactive pushes when waitMs is specified", async () => {
        const bundle = makeBundle();
        const runUnits = vi.fn(() => new Promise<void>(() => {})); // never settles
        const start = Date.now();
        const res = await reconcileFrameUnits({
            target: { tabId: 2, frameId: 0 },
            bundle,
            canExecute: true,
            runUnits,
            waitMs: 15,
        });
        expect(res).toEqual({ status: "ok", dispatched: 3 });
        expect(Date.now() - start).toBeLessThan(250);
    });
});

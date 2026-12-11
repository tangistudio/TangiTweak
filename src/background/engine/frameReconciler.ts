/**
 * Declarative per-frame `onSite` unit reconciler.
 *
 * Both proactive hot-update pushes (`getHookBundle` with `pushUnits: true`)
 * and hook pull requests (`siteUnits`) route through this single diff function:
 *   missing = (required(bundle) ∩ requested?) − have
 * ensuring a frame can never receive units outside its own bundle and never
 * duplicates diff logic across push vs. pull paths.
 */
import type { ShippedLib } from "../../shared/scriptImports";
import { bundleSiteUnits } from "./bundleSnapshot";

export interface ReconcilableBundle {
    domHandlers: { name: string; src: string; fk?: string; syntaxError?: string }[];
    libs: ShippedLib[];
    siteOff?: string;
}

export interface FrameTarget {
    tabId: number;
    frameId: number;
    documentId?: string;
}

/** All onSite unit keys required by a frame's bundle (entry scripts + transitive libs). */
export function requiredUnitKeys(bundle: ReconcilableBundle): Set<string> {
    const req = new Set<string>();
    for (const d of bundle.domHandlers) if (d.fk) req.add(d.fk);
    for (const l of bundle.libs) if (l.fk) req.add(l.fk);
    return req;
}

/**
 * Unit keys missing from a frame:
 * - starts from the frame's own `requiredUnitKeys(bundle)`
 * - optionally narrows to `requested` (pull path)
 * - subtracts `have` (units the frame confirmed it already holds)
 */
export function missingUnitKeys(
    bundle: ReconcilableBundle,
    have?: Iterable<string>,
    requested?: Iterable<string>
): Set<string> {
    const req = requiredUnitKeys(bundle);
    const haveSet = have instanceof Set ? have : have ? new Set(have) : null;
    const reqFilter = requested instanceof Set ? requested : requested ? new Set(requested) : null;
    const missing = new Set<string>();
    for (const k of req) {
        if (reqFilter && !reqFilter.has(k)) continue;
        if (haveSet?.has(k)) continue;
        missing.add(k);
    }
    return missing;
}

export interface ReconcileOptions {
    target: FrameTarget;
    bundle: ReconcilableBundle;
    /** Unit keys the frame confirmed it already holds. */
    have?: Iterable<string>;
    /** Specific unit keys the frame asked for (pull mode). Omit for full bundle diff (push mode). */
    requested?: Iterable<string>;
    /** Prioritize active-tab execution over background tabs. */
    active?: boolean;
    /** Whether `chrome.userScripts.execute` is available in this browser. */
    canExecute: boolean;
    /** Executor callback (typically `runSiteUnits`). */
    runUnits: (target: FrameTarget, units: string[], priority: boolean) => Promise<void>;
    /** Optional max wait before returning (used on proactive pushes so paused tabs fall back to pull). */
    waitMs?: number;
    onError?: (err: unknown) => void;
}

export interface ReconcileResult {
    status: "ok" | "reload";
    dispatched: number;
}

/** Compute the missing units for `target` and execute only that diff. */
export async function reconcileFrameUnits(opts: ReconcileOptions): Promise<ReconcileResult> {
    const { target, bundle, have, requested, active = false, canExecute, runUnits, waitMs, onError } = opts;
    if (bundle.siteOff || !bundle.domHandlers.length) return { status: "ok", dispatched: 0 };
    const missing = missingUnitKeys(bundle, have, requested);
    if (!missing.size) return { status: "ok", dispatched: 0 };
    if (!canExecute) return { status: "reload", dispatched: 0 };
    const units = bundleSiteUnits(bundle, missing);
    if (!units.length) return { status: "ok", dispatched: 0 };

    if (typeof waitMs === "number") {
        const exec = runUnits(target, units, active).catch((e) => onError?.(e));
        await Promise.race([exec, new Promise<void>((r) => setTimeout(r, waitMs))]);
    } else {
        await runUnits(target, units, active);
    }
    return { status: "ok", dispatched: units.length };
}

/**
 * Declarative per-frame `onSite` unit reconciler.
 *
 * A frame's hook names the units it lacks (`siteUnits`); only those of the
 * frame's own bundle run there:
 *   missing = required(bundle) ∩ requested
 * so a frame never receives units outside its own bundle, whatever keys it names.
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
    /** the frame's URL, for the log */
    url?: string;
}

/** All onSite unit keys required by a frame's bundle (entry scripts + transitive libs). */
export function requiredUnitKeys(bundle: ReconcilableBundle): Set<string> {
    const req = new Set<string>();
    for (const d of bundle.domHandlers) if (d.fk) req.add(d.fk);
    for (const l of bundle.libs) if (l.fk) req.add(l.fk);
    return req;
}

/** The `requested` unit keys that belong to the frame's own bundle (forged or foreign keys drop out). */
export function missingUnitKeys(bundle: ReconcilableBundle, requested: Iterable<string>): Set<string> {
    const asked = requested instanceof Set ? requested : new Set(requested);
    const missing = new Set<string>();
    for (const k of requiredUnitKeys(bundle)) if (asked.has(k)) missing.add(k);
    return missing;
}

export interface ReconcileOptions {
    target: FrameTarget;
    bundle: ReconcilableBundle;
    /** The unit keys the frame's hook asked for (the ones it lacks). */
    requested: Iterable<string>;
    /** Prioritize active-tab execution over background tabs. */
    active?: boolean;
    /** Whether `chrome.userScripts.execute` is available in this browser. */
    canExecute: boolean;
    /** Executor callback (typically `runSiteUnits`). */
    runUnits: (target: FrameTarget, units: string[], priority: boolean) => Promise<void>;
    /** The minified package bodies of the bundle's snapshot (its registrations use them). */
    minified?: ReadonlyMap<string, string>;
}

export interface ReconcileResult {
    status: "ok" | "reload";
    dispatched: number;
}

/** Compute the missing units for `target` and execute only that diff. */
export async function reconcileFrameUnits(opts: ReconcileOptions): Promise<ReconcileResult> {
    const { target, bundle, requested, active = false, canExecute, runUnits, minified } = opts;
    if (bundle.siteOff || !bundle.domHandlers.length) return { status: "ok", dispatched: 0 };
    const missing = missingUnitKeys(bundle, requested);
    if (!missing.size) return { status: "ok", dispatched: 0 };
    if (!canExecute) return { status: "reload", dispatched: 0 };
    const units = bundleSiteUnits(bundle, missing, minified);
    if (!units.length) return { status: "ok", dispatched: 0 };
    await runUnits(target, units, active);
    return { status: "ok", dispatched: units.length };
}

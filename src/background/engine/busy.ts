import { dlogLevel } from "../../shared/debugLog";

/**
 * Work in flight on script changes — compiling a save, reloading the
 * strategies and pushing the hot-reload — so the toolbar icon can show it.
 */
const SLOW_BUSY_MS = 300;
let inFlight = 0;
const listeners = new Set<(busy: boolean) => void>();
/** a label, or a function giving the current one (e.g. the step a job waits on) */
type BusyLabel = string | (() => string);
const active = new Map<number, { label: BusyLabel; t0: number }>();
let nextId = 0;
const labelText = (l: BusyLabel): string => (typeof l === "function" ? l() : l);

/** Mark work started; call the returned function (once) when it's done. */
export function beginBusy(label?: BusyLabel): () => void {
    const t0 = Date.now();
    const id = ++nextId;
    if (label) active.set(id, { label, t0 });
    if (inFlight++ === 0) for (const f of listeners) f(true);
    let ended = false;
    return () => {
        if (ended) return;
        ended = true;
        active.delete(id);
        if (label) {
            const dt = Date.now() - t0;
            if (dt >= SLOW_BUSY_MS) dlogLevel("busy", "debug", `${labelText(label)} — ${dt} ms`);
        }
        if (--inFlight === 0) for (const f of listeners) f(false);
    };
}

/** labelled work in flight, longest-running first (diagnostics) */
export function busyNow(now = Date.now()): { label: string; ms: number }[] {
    return [...active.values()].map((a) => ({ label: labelText(a.label), ms: now - a.t0 })).sort((a, b) => b.ms - a.ms);
}

export async function whileBusy<T>(work: () => Promise<T>, label?: BusyLabel): Promise<T> {
    const end = beginBusy(label);
    try {
        return await work();
    } finally {
        end();
    }
}

export function onBusyChange(fn: (busy: boolean) => void): () => void {
    listeners.add(fn);
    if (inFlight > 0) fn(true);
    return () => void listeners.delete(fn);
}

/**
 * Resolves once no work has been in flight for `quietMs`: work starting in
 * the meantime (a save's reload is triggered right after the save) restarts
 * the wait. For tests, which wait on this instead of a fixed time.
 */
export function whenIdle(quietMs = 100): Promise<void> {
    return new Promise((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const fn = (busy: boolean): void => {
            clearTimeout(timer);
            if (!busy) timer = setTimeout(done, quietMs);
        };
        const done = (): void => {
            listeners.delete(fn);
            resolve();
        };
        listeners.add(fn);
        fn(inFlight > 0);
    });
}

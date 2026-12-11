import { dlogLevel } from "../../shared/debugLog";

/**
 * Work in flight on script changes — compiling a save, reloading the
 * strategies and pushing the hot-reload — so the toolbar icon can show it.
 */
const SLOW_BUSY_MS = 300;
let inFlight = 0;
const listeners = new Set<(busy: boolean) => void>();

/** Mark work started; call the returned function (once) when it's done. */
export function beginBusy(label?: string): () => void {
    const t0 = Date.now();
    if (inFlight++ === 0) for (const f of listeners) f(true);
    let ended = false;
    return () => {
        if (ended) return;
        ended = true;
        if (label) {
            const dt = Date.now() - t0;
            if (dt >= SLOW_BUSY_MS) dlogLevel("busy", "debug", `${label} — ${dt} ms`);
        }
        if (--inFlight === 0) for (const f of listeners) f(false);
    };
}

export async function whileBusy<T>(work: () => Promise<T>, label?: string): Promise<T> {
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

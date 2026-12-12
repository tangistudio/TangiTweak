/**
 * Starts and talks to the minifier worker (src/background/minifier.ts): in
 * the offscreen document on Chrome (a service worker can't start workers),
 * in the event page itself on Firefox. The worker goes when idle: terser
 * holds megabytes.
 */

export interface MinifyResult {
    /** The minified module body. */
    min?: string;
    /** Why it couldn't be minified. */
    error?: string;
    /** The minifier wasn't reached (not the module's fault): try it again later. */
    transient?: boolean;
}

/** how long the worker may sit with nothing to do */
const IDLE_MS = 60_000;

let worker: Worker | null = null;
let idle: ReturnType<typeof setTimeout> | undefined;
let seq = 0;
const waiting = new Map<number, (r: MinifyResult) => void>();

function stop(): void {
    worker?.terminate();
    worker = null;
}

/** `js` minified by the worker, which starts if it isn't running */
export function minifyInWorker(js: string): Promise<MinifyResult> {
    clearTimeout(idle);
    if (!worker) {
        const w = (worker = new Worker("minifier.js"));
        w.onmessage = (e) => {
            waiting.get(e.data.id)?.(e.data);
            waiting.delete(e.data.id);
        };
        w.onerror = (e) => {
            const all = [...waiting.values()];
            waiting.clear();
            stop();
            for (const done of all)
                done({
                    error: `the minifier failed: ${e.message}`,
                    transient: true,
                });
        };
    }
    const id = ++seq;
    return new Promise((resolve) => {
        waiting.set(id, (r) => {
            resolve(r);
            if (!waiting.size) idle = setTimeout(stop, IDLE_MS);
        });
        worker!.postMessage({ id, js });
    });
}

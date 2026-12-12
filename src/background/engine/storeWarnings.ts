/**
 * Store size warnings: after a tweak's store changes, its stores of a
 * quarter of the cap (storeWarnBytes) or more become Problems view warnings (one per store and
 * scope) and a Log line (once per store and level per worker start).
 */
import { storeAlertBytes, storeSizeWarning, storeWarnBytes, type StoreScope } from "../../shared/storeOps";

export interface StoreSizeWatchDeps {
    largeStores(scriptId: string, min: number): { name: string; scope: StoreScope; bytes: number }[];
    onChange(fn: (scriptId: string, name: string, page?: string, bytes?: number) => void): () => void;
    /** the scripts that have warnings now (survives worker restarts) */
    current(): Promise<Iterable<string>>;
    set(scriptId: string, warnings: string[]): void;
    log(scriptId: string, message: string): void;
    /** the stores' size cap in bytes (Settings `storeCap`); absent: the default */
    cap?(): number;
    delayMs?: number;
}

export function watchStoreSizes(deps: StoreSizeWatchDeps): () => void {
    const delay = deps.delayMs ?? 2000;
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const warned = new Set<string>();
    const ready = deps.current().then(
        (ids) => {
            for (const id of ids) warned.add(id);
        },
        () => {}
    );
    /** `${scriptId}\0${scope}\0${name}` → 1 (warned) or 2 (alerted) */
    const logged = new Map<string, number>();

    const check = (s: string) => {
        timers.delete(s);
        const cap = deps.cap?.();
        const big = deps.largeStores(s, storeWarnBytes(cap)).sort((a, b) => b.bytes - a.bytes);
        const msgs = big.map((b) => storeSizeWarning(b.name, b.scope, b.bytes, cap)!);
        if (msgs.length || warned.has(s)) deps.set(s, msgs);
        if (msgs.length) warned.add(s);
        else warned.delete(s);
        big.forEach((b, i) => {
            const k = `${s}\u0000${b.scope}\u0000${b.name}`;
            const level = b.bytes >= storeAlertBytes(cap) ? 2 : 1;
            if ((logged.get(k) ?? 0) >= level) return;
            logged.set(k, level);
            deps.log(s, msgs[i]);
        });
    };

    const schedule = (s: string, bytes?: number) => {
        // `bytes` is an upper bound: under the threshold, nothing to check unless a warning may have to go
        if (timers.has(s) || (bytes !== undefined && bytes < storeWarnBytes(deps.cap?.()) && !warned.has(s))) return;
        timers.set(s, setTimeout(() => check(s), delay));
    };
    let loaded = false;
    void ready.then(() => (loaded = true));
    const off = deps.onChange((s, _name, _page, bytes) => {
        if (loaded) schedule(s, bytes);
        else void ready.then(() => schedule(s, bytes));
    });
    return () => {
        off();
        for (const t of timers.values()) clearTimeout(t);
        timers.clear();
    };
}

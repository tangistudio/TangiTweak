/**
 * Per-script module runtime shared by `onSite`, `onPage`, `onOverlay` and
 * `tangitweak/test`. Owns a transactional {@link LibModuleCache}, a delegating
 * {@link TweakHost} and per-module `import.meta.hot` lifecycle state (`data`,
 * `dispose`, `prune`, `accept`) so unchanged library modules stay cached across
 * hot recompiles, changed modules can preserve or tear down state cleanly and
 * failed compiles roll back atomically.
 *
 * @module
 */

import { LibModuleCache } from "./scriptImports";
import { liveTweakHost, type TweakHost } from "./tweakApi";

/** Per-module HMR handle exposed as `import.meta.hot` (and `module.hot`). */
export interface ModuleHotApi {
    /** Mutable object preserved for this module across hot reloads until pruned or disposed. */
    readonly data: Record<string, any>;
    /** Registers a cleanup callback invoked with `data` before this module re-evaluates, is pruned or the script stops. */
    dispose(cb: (data: Record<string, any>) => void): void;
    /** Registers a callback invoked with `data` when this module is pruned or the script stops. */
    prune(cb: (data: Record<string, any>) => void): void;
    /** Registers a callback invoked with this module's new exports after a hot reload commits. */
    accept(cb?: (newModule: any) => void): void;
}

/** Options for {@link ScriptModuleRuntime}. */
export interface ScriptModuleRuntimeOptions {
    /** Error sink for exceptions thrown by `import.meta.hot` lifecycle callbacks (`dispose`, `prune`, `accept`). */
    onError?: (err: unknown, context: string) => void;
}

type ModuleLike = { exports: any; hot?: ModuleHotApi };

interface CommittedHot {
    data: Record<string, any>;
    dispose: Array<(data: Record<string, any>) => void>;
    prune: Array<(data: Record<string, any>) => void>;
    accept: Array<(newModule: any) => void>;
}

interface StagedEntry {
    data: Record<string, any>;
    dispose: Array<(data: Record<string, any>) => void>;
    prune: Array<(data: Record<string, any>) => void>;
    accept: Array<(newModule: any) => void>;
    prevAccept: Array<(newModule: any) => void>;
    moduleObj: ModuleLike;
}

interface StagedHot {
    disposed: Set<string>;
    next: Map<string, StagedEntry>;
    order: string[];
}

/**
 * Per-script module runtime combining a transactional {@link LibModuleCache},
 * a live delegating {@link TweakHost} and `import.meta.hot` lifecycle state.
 */
export class ScriptModuleRuntime {
    /** Transactional cache of unchanged library modules for this script. */
    readonly cache = new LibModuleCache();
    private currentHost: TweakHost | undefined;
    private prevHost: TweakHost | undefined;
    private inTx = false;
    private hotMap = new Map<string, CommittedHot>();
    private staged: StagedHot | null = null;
    private readonly onError?: (err: unknown, context: string) => void;
    /** Delegating TweakHost so cached library modules always target the live compile's host. */
    readonly liveHost: TweakHost;

    constructor(opts: ScriptModuleRuntimeOptions = {}) {
        this.onError = opts.onError;
        this.liveHost = liveTweakHost(
            () => this.currentHost!,
            () => this.cache.markDynamic()
        );
    }

    private runCallbacks<T>(cbs: ReadonlyArray<(arg: T) => void>, arg: T, context: string): void {
        for (const cb of cbs) {
            try {
                cb(arg);
            } catch (e) {
                this.onError?.(e, context);
            }
        }
    }

    /** Starts a transactional compile pass, optionally binding a new live host immediately. */
    begin(host?: TweakHost): void {
        this.prevHost = this.currentHost;
        this.inTx = true;
        this.staged = { disposed: new Set(), next: new Map(), order: [] };
        this.cache.begin();
        if (host) this.currentHost = host;
    }

    /** Binds the compile's backing host (used directly or via `compileScript`'s `wrapHost`) and returns `liveHost`. */
    bindHost(host: TweakHost): TweakHost {
        this.currentHost = host;
        return this.liveHost;
    }

    /**
     * Prepares a module right before its parsed code executes: fires its prior
     * `dispose` callbacks if it was previously committed (not on initial load)
     * and attaches its `import.meta.hot` handle to `moduleObj.hot`.
     */
    prepareModule(name: string, moduleObj: ModuleLike): void {
        if (!this.inTx || !this.staged) return;
        const prev = this.hotMap.get(name);
        if (prev && !this.staged.disposed.has(name)) {
            this.staged.disposed.add(name);
            this.runCallbacks(prev.dispose, prev.data, `${name} import.meta.hot.dispose`);
        }
        const data = prev ? prev.data : {};
        const entry: StagedEntry = {
            data,
            dispose: [],
            prune: [],
            accept: [],
            prevAccept: prev ? [...prev.accept] : [],
            moduleObj,
        };
        if (!this.staged.next.has(name)) this.staged.order.push(name);
        this.staged.next.set(name, entry);
        moduleObj.hot = {
            data,
            dispose: (cb) => {
                if (typeof cb === "function") entry.dispose.push(cb);
            },
            prune: (cb) => {
                if (typeof cb === "function") entry.prune.push(cb);
            },
            accept: (cb) => {
                if (typeof cb === "function") entry.accept.push(cb);
            },
        };
    }

    /**
     * Commits the transaction, promoting staged modules and HMR registrations,
     * firing `accept` callbacks for re-evaluated modules and disposing/pruning
     * unreachable libraries. Pass `keepPrevHost = true` when a compile didn't
     * replace the live generation.
     */
    commit(keepPrevHost = false): string[] {
        if (keepPrevHost && this.prevHost) this.currentHost = this.prevHost;
        this.prevHost = undefined;
        this.inTx = false;
        const staged = this.staged;
        this.staged = null;
        const pruned = this.cache.commit();
        if (staged) {
            // Bottom-up: deepest re-evaluated dependencies finish before their importers.
            for (let i = staged.order.length - 1; i >= 0; i--) {
                const name = staged.order[i];
                const entry = staged.next.get(name)!;
                this.hotMap.set(name, {
                    data: entry.data,
                    dispose: entry.dispose,
                    prune: entry.prune,
                    accept: entry.accept,
                });
                if (entry.prevAccept.length) {
                    this.runCallbacks(entry.prevAccept, entry.moduleObj.exports, `${name} import.meta.hot.accept`);
                }
            }
        }
        for (const name of pruned) {
            const prev = this.hotMap.get(name);
            if (!prev) continue;
            this.hotMap.delete(name);
            this.runCallbacks(prev.dispose, prev.data, `${name} import.meta.hot.dispose`);
            this.runCallbacks(prev.prune, prev.data, `${name} import.meta.hot.prune`);
        }
        return pruned;
    }

    /** Rolls back a failed compile, restoring the previous host and committed cache/HMR state. */
    rollback(): void {
        if (!this.inTx) return;
        this.currentHost = this.prevHost;
        this.prevHost = undefined;
        this.inTx = false;
        this.staged = null;
        this.cache.rollback();
    }

    /** Clears all cached state and runs `dispose` then `prune` for every loaded module when the script stops or unloads. */
    dispose(): void {
        this.inTx = false;
        this.staged = null;
        this.currentHost = undefined;
        this.prevHost = undefined;
        this.cache.clear();
        const entries = [...this.hotMap.entries()];
        this.hotMap.clear();
        for (let i = entries.length - 1; i >= 0; i--) {
            const [name, state] = entries[i];
            this.runCallbacks(state.dispose, state.data, `${name} import.meta.hot.dispose`);
            this.runCallbacks(state.prune, state.data, `${name} import.meta.hot.prune`);
        }
    }
}

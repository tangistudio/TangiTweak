/**
 * Per-script module runtime shared by `onSite`, `onPage`, `onOverlay` and
 * `tangitweak/test`. Owns a transactional {@link LibModuleCache} and a
 * delegating {@link TweakHost} so unchanged library modules stay cached across
 * hot recompiles, always target the active compile's `tweak` host and roll back
 * atomically if a compile fails.
 *
 * @module
 */

import { LibModuleCache } from "./scriptImports";
import { liveTweakHost, type TweakHost } from "./tweakApi";

/**
 * Per-script module runtime combining a transactional {@link LibModuleCache}
 * with a live delegating {@link TweakHost}.
 */
export class ScriptModuleRuntime {
    /** Transactional cache of unchanged library modules for this script. */
    readonly cache = new LibModuleCache();
    private currentHost: TweakHost | undefined;
    private prevHost: TweakHost | undefined;
    private inTx = false;
    /** Delegating TweakHost so cached library modules always target the live compile's host. */
    readonly liveHost: TweakHost;

    constructor() {
        this.liveHost = liveTweakHost(
            () => this.currentHost!,
            () => this.cache.markDynamic()
        );
    }

    /** Starts a transactional compile pass, optionally binding a new live host immediately. */
    begin(host?: TweakHost): void {
        this.prevHost = this.currentHost;
        this.inTx = true;
        this.cache.begin();
        if (host) this.currentHost = host;
    }

    /** Binds the compile's backing host (used directly or via `compileScript`'s `wrapHost`) and returns `liveHost`. */
    bindHost(host: TweakHost): TweakHost {
        this.currentHost = host;
        return this.liveHost;
    }

    /**
     * Commits the transaction, promoting staged modules and pruning unused ones.
     * Pass `keepPrevHost = true` when a compile didn't replace the live generation.
     */
    commit(keepPrevHost = false): string[] {
        if (keepPrevHost && this.prevHost) this.currentHost = this.prevHost;
        this.prevHost = undefined;
        this.inTx = false;
        return this.cache.commit();
    }

    /** Rolls back a failed compile, restoring the previous host and committed cache. */
    rollback(): void {
        if (!this.inTx) return;
        this.currentHost = this.prevHost;
        this.prevHost = undefined;
        this.inTx = false;
        this.cache.rollback();
    }

    /** Clears all cached state when the script stops or unloads. */
    dispose(): void {
        this.inTx = false;
        this.currentHost = undefined;
        this.prevHost = undefined;
        this.cache.clear();
    }
}

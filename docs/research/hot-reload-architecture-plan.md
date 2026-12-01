# Hot-Reload & Incremental Compile Architecture Plan

Goal: make TangiTweak's hot-reload pipeline incremental, consistent across every execution world and capable of preserving module state without unnecessary recompilations.

This plan builds directly on `docs/research/compile-speed.md` and the `onSite` hot-reload fixes (`ccbe8f1`, `4be219f`, `6522da5`). It keeps TangiTweak's MV3 CSP-safe CommonJS execution model (no `blob:` URLs, no `eval` in content scripts) and avoids redundant dependencies or speculative abstractions.

---

## Current Bottlenecks & Gaps

Verified in the current codebase:

1. **All-or-nothing SW analysis cache (`src/background/compileHost.ts`)**
   - `analyzeUngated` checks `scripts.every(s => cached[s.id]?.updatedAt === s.updatedAt && cached[s.id]?.paramSig === sig && cached[s.id]?.name === s.name)`.
   - Editing one script, one param or one data file invalidates the cache for every script and triggers a full sandbox `analyze`.
2. **All-or-nothing sandbox compile cache (`src/background/sandboxCore.ts`)**
   - `ensureCompiled` hashes all scripts + all `paramValues` + global `dataSig`. Any change calls `cache.clear()` and re-evaluates every script's top level.
3. **Double compile on every save (`src/background/engine/scriptStore.ts` + `pipeline.ts`)**
   - `saveScriptNow` compiles the saved script (`compileForStorage`), then compiles its importers (`compileManyForStorage`), then `notify()` triggers `pipeline.reloadNow()`, which calls `analyzeScripts` and compiles everything again.
4. **Unscoped reload fan-out (`src/background/engine/pipeline.ts` + `overlayLinks.ts`)**
   - `reloadNow()` always reloads every strategy (`rulesStrategy`, `siteRules`, `schedules`), re-syncs user scripts, sends `iso.update` to every open `onPage` world and broadcasts `bundle.update` / `bundleUpdate` to every tab even when only an unrelated or background-only tweak changed.
5. **Diverged page/overlay module runtimes (`hook.ts`, `isolated.ts`, `overlayRuntime.ts`, `testing/index.ts`)**
   - Only `hook.ts` (`onSite`) uses `LibModuleCache` + `liveTweakHost`.
   - `isolated.ts` (`onPage`), `overlayRuntime.ts` (`onOverlay` / `tweak.site` / toast panes) and `testing/index.ts` re-evaluate every imported library on every save.
   - `LibModuleCache` updates entries eagerly during compile instead of staging and committing atomically on success.
6. **No opt-in same-file state preservation**
   - Editing an entry script or a module itself always resets its top-level closures (except React component state via `HotRegistry` in `onPage`/`onOverlay`).

---

## Architecture: Three Phases

```mermaid
flowchart TB
  subgraph P1["Phase 1: Background Graph & Scoped Reload"]
    MG["moduleGraph.ts<br/>per-script closure signatures"]
    SC["sandboxCore.ts<br/>per-script incremental cache"]
    CH["compileHost.ts<br/>per-script resAnalyzeCache + save priming"]
    PL["pipeline.ts<br/>change-set-scoped reload & push"]
    MG --> SC & CH & PL
  end

  subgraph P2["Phase 2: Unified ScriptModuleRuntime"]
    RT["ScriptModuleRuntime<br/>transactional LibModuleCache + liveTweakHost"]
    HK["hook.ts (onSite)"]
    IS["isolated.ts (onPage + HotRegistry)"]
    OV["overlayRuntime.ts (onOverlay + HotRegistry)"]
    TS["testing/index.ts"]
    RT --> HK & IS & OV & TS
  end

  subgraph P3["Phase 3: Standard import.meta.hot"]
    TR["transpile.ts<br/>AST import.meta rewrite (1:1 lines)"]
    HM["Hot module state<br/>data / dispose / prune / accept"]
    DT["tt-api.d.ts + docs/scripting.md"]
    TR --> HM --> RT
  end
```

---

## Phase 1: Incremental Background Module Graph & Change-Set-Scoped Reload

### 1.1 Per-script closure signatures (`src/shared/moduleGraph.ts`)
Compute a deterministic `closureSig` for each script `s` given `(scripts, paramValues, dataFiles, packages, recordedDeps?)`:
- Own identity: `s.id`, `s.name`, `contentHash(s.code)`, canonical hash of `paramValues[s.id]`.
- Owning bundle `package.json` (if any, via `bundleOf`) so `dependencies`, `tangitweak.roles` and `tangitweak.layer` changes invalidate affected scripts.
- Cycle-safe DFS over all statically referenced specifiers (`importSpecs(s.code)`) plus any previously recorded runtime `deps`:
  - Resolves to script `B`: include `B`'s identity and recurse into `B`.
  - Resolves to data file `D`: include `[D.path, contentHash(D.text)]`.
  - Resolves to package URL or bare npm dependency: include alias + `packageClosure` module hashes (or missing marker).
  - Unresolved specifier (stubbed): include `missing:<importer>:<spec>` so creating or renaming a file into that path immediately invalidates the importer.

Key invariant: if `closureSig(s)` is unchanged, `s`'s top-level compilation result (`meta`, `paramDefs`, `error`, `syntaxError`, `deps`, handlers) cannot have changed.

### 1.2 Per-script incremental sandbox cache (`src/background/sandboxCore.ts`)
- Replace global `cacheSig` + `cache.clear()` with a per-script `Map<id, { s, closureSig, compiled, result }>`.
- On `ensureCompiled(scripts, paramValues, onlyIds?)`:
  - Remove deleted script IDs from `cache`.
  - Compute `closureSigs` for `scripts` (incorporating each cached entry's recorded `deps`).
  - Recompile only scripts whose `closureSig` differs (or that are missing from `cache`), scoped to `onlyIds` when supplied by `analyze`.
  - Refresh `entry.s` (such as `enabled` or `layers`) without recompiling when `closureSig` matches.
- `op: "analyze"` accepts optional `ids?: string[]` so the SW only asks the sandbox to compile scripts that missed `resAnalyzeCache`.

### 1.3 Per-script SW `resAnalyzeCache` + compile-once save path (`src/background/compileHost.ts`, `src/background/engine/scriptStore.ts`)
- Key each `resAnalyzeCache[id]` entry by `closureSig` (instead of global `paramSig` + all-or-nothing `scripts.every(...)`).
- In `analyzeUngated`:
  - Compute `closureSigs` synchronously in the SW.
  - Serve every matching script from `resAnalyzeCache`.
  - Call the sandbox `analyze` op only for the `missing` script IDs; merge and persist only those updated entries.
- Eliminate the save double-compile:
  - In `saveScriptNow`: compute the affected set `[script.id, ...importers]` up front and compile them in one `compileManyForStorage` sandbox round-trip (rather than `compileOne` + `compileMany`).
  - In `compileManyForStorage` (and `compileForStorage` when compiling real stored scripts without temporary `extraData`): seed `resAnalyzeCache` with the freshly compiled results keyed by their `closureSig`, and have `sandboxCore.ts`'s `compileMany` reuse/populate the same per-script cache when running with full scripts so the immediately following `pipeline.reloadNow()` hits 100% cache with zero extra sandbox compilation.

### 1.4 Change-set-scoped `pipeline.reload()` (`src/background/engine/pipeline.ts`, `src/background/engine/overlayLinks.ts`)
Track a compact snapshot of the previous reload's derived signatures:
- `rulesSig` -> skip `rulesStrategy.reload()` when no rules-owning script, param, layer, data file or package changed.
- `siteRulesSig` -> skip `siteRules.reload()` when no `tweak.site` route or `debuggerSafe` flag changed.
- `schedulesSig` -> skip `schedules.reload()` when no script with `tweak.every` or `tweak.toastAction` changed.
- `userScriptsSig` -> skip `syncUserScripts()` when `isoScripts` and `site` units are unchanged.
- `isoSigByScript` -> pass only changed/added/removed script IDs to `pushIsoUpdate(changedIds)` so untouched `onPage` user-script worlds receive zero wake-ups.
- `pageFacingSig` -> skip `pushBundleUpdate`, `revalidateOverlayLinks` and `chrome.tabs.sendMessage(bundleUpdate)` when only background-only scripts (`extension`, `debugger`, `helper`, `rules`, `every`) changed.

### Phase 1 Verification
- Unit tests for `moduleGraph.ts`: direct edit, transitive edit, param change, data file change, package change, unresolved-to-resolved file creation, cycles and unrelated script isolation.
- Unit tests for `sandboxCore.ts` / `compileHost.ts`: editing 1 of N scripts recompiles only that script and its dependants; save followed by `analyzeScripts` hits cache without a second compile.
- Unit tests for `pipeline.ts` / `overlayLinks.ts`: `pushIsoUpdate(changedIds)` notifies only matching script links; background-only changes skip unnecessary page broadcasts.

---

## Phase 2: Unified `ScriptModuleRuntime` Across All Execution Worlds

### 2.1 Transactional `LibModuleCache` (`src/shared/scriptImports.ts`)
Upgrade `LibModuleCache` from eager mutation to explicit transaction phases:
- `begin()`: starts a staged batch (`pending` map + `used` set) without mutating committed `entries`.
- Lookup reads `pending` first, then committed `entries` (validating closure hashes and dynamic-flag checks).
- `commit()`: merges `pending` into `entries`, computes pruned module names (in `entries` before, not in `used`), deletes them and returns the pruned names.
- `rollback()`: discards `pending` and leaves committed `entries` completely untouched.
- `dispose()`: clears all committed entries and returns all module names for cleanup.

### 2.2 `ScriptModuleRuntime` (`src/shared/scriptImports.ts`)
A small per-script runtime controller shared by every execution world:
- Holds `cache: LibModuleCache`, `liveHost: LiveTweakHost` and (in Phase 3) per-module `HotModuleState`.
- Provides `begin(host)` -> `{ require(libs, runLib, opts), commit(keepHost?), rollback() }` and `dispose()`.
- Automatically tracks compile-bound `tweak.*` calls inside libraries (`markDynamic`) and routes cached library `tweak` calls through `liveHost.host` (reverting to `prevHost` on `rollback()`).

### 2.3 Wire all four execution worlds
1. **`src/hook/hook.ts` (`onSite` MAIN world)**: replace manual `modCaches` + `liveHosts` bookkeeping with `Map<scriptId, ScriptModuleRuntime>` (disposed when a script is removed from the bundle).
2. **`src/hook/isolated.ts` (`onPage` USER_SCRIPT world)**: attach one `ScriptModuleRuntime` per isolated script instance; compose cleanly with `hotRegistry(init.name).begin()` so unchanged library modules keep module-level state AND React component state survives across edits; call `runtime.dispose()` in `stopAll()`.
3. **`src/overlay/overlayRuntime.ts` (`onOverlay` / `tweak.site` / toast panes)**: attach one `ScriptModuleRuntime` per overlay runtime; add a tiny `wrapHost` hook in `compileScript` (`src/shared/compile.ts`) so `runInTweak` and cached libraries share `runtime.liveHost`; compose with `hotRegistry(env.hotKey ?? init.name).begin()`; call `runtime.dispose()` in `stop()`.
4. **`src/testing/index.ts`**: keep one `ScriptModuleRuntime` per script per world (`siteRuntime`, `isoRuntime`) on `ScriptWorldState` so `t.update()` / `page.reload()` tests exercise identical caching and rollback behavior.

### Key Invariant: `LibModuleCache` + `HotRegistry` Composition
- When component module `Panel.tsx` is unchanged and `entry.tsx` changes: `Panel.tsx` is reused from `LibModuleCache`. `entry.tsx` renders the same `Panel` function reference; `HotRegistry.byFn` hits immediately and returns the existing `Family.Outer` stand-in, keeping both module closures and React component state.
- When `Panel.tsx` changes: `LibModuleCache` invalidates `Panel.tsx` and its importers, both re-evaluate under the new `HotCompile` epoch, `HotRegistry` updates `Family.impl` and re-renders mounted stand-ins with state preserved.
- When a recompile throws: `runtime.rollback()` restores `prevHost` and discards staged module entries while `exposer.revert()` and `life.discard(gen)` keep the previous generation live.

### Phase 2 Verification
- Unit tests for transactional `LibModuleCache` and `ScriptModuleRuntime` (commit, atomic rollback when a second module throws, pruning, host swap/revert).
- Harness tests (`tangitweak/test`) verifying unchanged library modules are not re-evaluated and keep state across hot updates in `onSite`, `onPage` and `onOverlay`, including React component state preservation alongside `HotRegistry` and rollback on compile error.

---

## Phase 3: Standard `import.meta.hot` Subset

### 3.1 API Surface
Standard Vite-compatible subset exposed on `import.meta.hot` (and `module.hot`) in live execution worlds (`onSite`, `onPage`, `onOverlay` and `testing`), and `undefined` during background/sandbox metadata analysis:

```ts
interface ImportMetaHot {
    readonly data: Record<string, any>;
    dispose(cb: (data: Record<string, any>) => void): void;
    prune(cb: (data: Record<string, any>) => void): void;
    accept(cb?: (newModule: any) => void): void;
}
```

### 3.2 Lifecycle Semantics
- **`data`**: persistent mutable object per module path inside `ScriptModuleRuntime`, surviving hot reloads of that module until pruned or disposed.
- **`dispose(cb)`**:
  - Called with `data` right before a previously loaded module re-evaluates on a hot reload (not on initial load and not when served unchanged from cache).
  - Also called when the script stops or unloads (`runtime.dispose()`), before `prune`.
  - Syntax errors detected before execution (`scriptFunction` parse / `syntaxError`) skip `dispose` so the previous generation stays intact.
- **`prune(cb)`**:
  - Called with `data` after commit when a previously loaded library module is no longer imported, or on `runtime.dispose()`. Clears the module's `data` afterward.
- **`accept(cb?)`**:
  - Registers a callback invoked with the module's fresh `module.exports` after a hot re-evaluation commits.
- Errors thrown inside `dispose`, `prune` or `accept` callbacks are reported via the runtime's error sink without crashing the reload loop.

### 3.3 Line-Preserving, MV3 CSP-Safe Transpile Rewrite (`src/shared/transpile.ts`)
- Classic scripts, `new Function(...)` and `chrome.userScripts` (`scriptUnit`) reject literal `import.meta` with a `SyntaxError`.
- In `src/shared/transpile.ts`, after Sucrase runs:
  - Fast path: if `!js.includes("import.meta")`, return `js` untouched.
  - Otherwise parse `js` with `acorn` (`ecmaVersion: "latest", sourceType: "module"`) — already a runtime dependency — locate every `MetaProperty` (`import.meta`) AST node, and splice `({hot:module.hot})` right-to-left.
  - Preserves 1:1 line numbers (zero newlines inserted or removed), never touches string literals, template strings, regexes or comments, adds zero bytes to content-script bundles and works identically in MV3 `userScripts`.

### 3.4 Types & Documentation
- Add JSDoc-documented `ImportMetaHot` and `interface ImportMeta { readonly hot?: TangiTweak.ImportMetaHot }` in `src/types/tt-api.d.ts` (passes `scripts/build.mjs` SDK JSDoc validation and lights up IntelliSense in Monaco and VS Code).
- Document `import.meta.hot` and unchanged-module caching in `docs/scripting.md`.
- Add a concise entry in `CHANGELOG.md` under `Unreleased` (no em dashes and no Oxford commas).

### Phase 3 Verification
- Unit tests for `transpile.ts`: `import.meta.hot` rewrite preserves exact line numbers, ignores comments/strings/templates, works inside `new Function` and `scriptUnit`.
- Unit and harness tests for `import.meta.hot` (`data`, `dispose`, `prune`, `accept`) across `onSite`, `onPage` and `onOverlay`, including error isolation, unchanged-module preservation (does NOT call `dispose`), prune on removed import and `undefined` in background meta compiles.
- Real-Chromium MV3 e2e test in `test/mv3.e2e.ts` exercising `import.meta.hot` (`data` + `dispose` + `accept`) in live `onSite` user scripts across a hot save, plus verifying unchanged imported modules survive across edits.
- Final validation gates: `npx tsc --noEmit -p .`, `mise exec node@24 -- npx vitest run`, `mise exec node@24 -- npm run build` and real-Chromium MV3 e2e.

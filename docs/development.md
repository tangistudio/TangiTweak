# Development

[<img src="../icons/icon.svg" width="16" height="16" align="absmiddle" alt=""> README](../README.md) · [Glossary](../GLOSSARY.md)

```bash
npm install
npm run build        # bundle to dist-chrome/ (Chrome) and dist-firefox/
npm run watch        # rebuild on change
npm test             # vitest: unit tests and the fake-browser tests (~35 s)
npm run typecheck
npm run test:e2e     # the browser e2e suites in Chromium, 4 at a time (~1 min)
npm run test:e2e:release  # everything, as before a release (see below)
npm run test:smoke   # the same few checks on Chrome and Firefox (test/smoke.e2e.ts)
npm run coverage:e2e # what only the browser runs: coverage/e2e-only.md
```

Tests come in three tiers, cheapest first:

| tier | where | what it runs | cost |
|---|---|---|---|
| unit | `test/*.test.ts(x)` | modules from `src/`, a hand-made `chrome` mock where needed | ms per test |
| fake browser | `test/fakeBrowser*.test.ts` | the built `dist-chrome/` in an in-process Chrome: worker, offscreen sandbox, content scripts, user script worlds, pages (happy-dom) | ~0.3 s to launch, ~30 ms a tab |
| browser e2e | `test/*.e2e.ts` | the built extension in Chromium: the Editor, layout, the debugger | seconds per check, a Chromium per suite |

A behavior that crosses contexts (a save reaching an open page, a store
synced between worlds, a shortcut in a cross-origin iframe) belongs in the
fake browser. Keep the e2e suites for what needs Chrome itself: the Editor
(Monaco, the panels), clicks by position, the `cdp` strategy, Chrome's own
worker lifecycle.

Unit tests run the background as it ships, with one stand-in: the sandbox
(`src/background/sandboxCore.ts`, the only context that may eval) runs
in-process (`test/inProcessSandbox.ts`, loaded by `test/setup.ts`) instead of
in an iframe. `src/background/sandboxLink.ts` is the one seam between the
background and its sandbox, so compiles, handler calls, store traffic and
the sandbox's reverse calls take the same path as in the browser.

### The fake browser

`test/fakeBrowser/` runs the bundles the way Chrome wires them, so a test
drives the extension end to end without a browser. The tests build
`dist-chrome/` first when `src/` is newer. A test:

```ts
const b = await FakeBrowser.launch({ userScripts: "on", web: ({ url }) => ({ body: `<h1>${url.pathname}</h1>`, headers: { "content-type": "text/html" } }) });
const editor = b.extensionClient(); // messages the worker as the Editor does
await saveTweak(editor.send, "s_hot", "hot", code); // compiled in the offscreen sandbox
const tab = await b.openTab("http://site.test/hot"); // hook.js, bridge.js, user scripts at document_start
tab.document.documentElement.dataset; // what onSite / onPage code did
await tab.fetch("/api/items"); // through the hook, as the page's own fetch
b.stopWorker(); // Chrome reaping the worker; the next message starts it again
```

The e2e suites' check blocks (`test/overlayE2e.ts` and friends) run in it
unchanged: `test/fakeBrowser/playwright.ts` is the part of Playwright they
use, and `test/fakeBrowser/nodeRoutes.ts` serves the suites' test server
routes in-process. `test/fakeBrowser.hot.test.ts` is one: a block per test,
each in a fresh browser. A block that clicks by position or needs the Editor
stays in Chromium; `npm run test:e2e` skips the blocks the fake browser runs
(`--full` or `--release` runs them in Chromium too).

Requests go through `webRequest` and the extension's declarativeNetRequest
rules (`test/fakeBrowser/dnr.ts`), the worker and extension pages share an
in-memory origin-private file system (`fileSystem.ts`, folder sync runs on
it), and `b.openPopup()` opens the toolbar popup over the active tab.

`FAKE_BROWSER_TRACE=1` prints the messages, connections, window messages and
file system writes; `FAKE_BROWSER_CONSOLE=1` the extension's console;
`FAKE_BROWSER_CHECKS=1` each check a block made. `FAKE_BROWSER_COVERAGE=<dir>`
records which bundle functions ran, for `npm run coverage:e2e`. `b.errors` holds what threw
in the extension's code, `b.uncaught` what pages and worlds left uncaught.

### Browser e2e

`scripts/e2e.mjs` builds once, then runs the suites as separate processes
(a fresh profile and a free port each), `--jobs` at a time, and prints the
failed checks and a line per suite. Name suites to run only those
(`node scripts/e2e.mjs mv3Places site`); `--no-build` uses `dist-*` as they
are; `--all` adds the opt-in ones (Firefox smoke, the helper's process
strategy, samples); `--release` adds `--full` and waits for Chrome's real
30 s worker idle stop. Tests wait for the extension with the background's
`whenIdle` message (`settle()` in `test/e2eTweak.ts`), not fixed sleeps.

The e2e suites (`test/*.e2e.ts`) launch a fresh Chromium, load `dist-chrome/`
and drive the real Editor page against a local HTTP server. They need a
Chromium that still accepts `--load-extension` (branded Chrome 137+ doesn't);
`test/browserSetup.ts` finds ungoogled-chromium or an old Chrome for Testing,
or set `E2E_CHROMIUM`:

```bash
E2E_CHROMIUM="/path/to/Chromium" npm run test:e2e
```

`test/smoke.e2e.ts` is the cross-browser suite. It runs one set of checks on
Chrome (`dist-chrome/`, over CDP) and on Firefox (`dist-firefox/`, over WebDriver
BiDi): the background answers, a tweak saves and is listed, the `page`
strategy, the browser's network strategy (`debugger` on Chrome, `extension` on
Firefox) and onPage code after the user scripts grant. `test/e2eBrowsers.ts`
launches either browser through puppeteer and keeps what differs per browser
in one place, so a check written once runs on both. Firefox is the installed
one, or set `E2E_FIREFOX`. `E2E_BROWSERS=firefox` (or `chrome`) runs one:

```bash
E2E_BROWSERS=firefox E2E_FIREFOX="/path/to/firefox" npm run test:smoke
```

Load the extension from `dist-chrome/` ("Load unpacked") in Chrome, or
`dist-firefox/` in Firefox.

## Releases

Every user-facing change goes under `## [Unreleased]` in
[CHANGELOG.md](../CHANGELOG.md). To release, rename that heading to
`## [X.Y.Z] - YYYY-MM-DD`, add a fresh empty `## [Unreleased]` above it and a
compare link at the bottom, and bump the version (`manifest.json`'s
`version` without the suffix and `version_name` with it, `package.json` and
`package-lock.json`, `src/background/sandbox.ts`). A unit test fails while the
current version has no changelog section. The release notes are that section
(`scripts/release-notes.mjs`, relative links made absolute) plus a link to
[install.md](install.md); install steps live there, not in the notes.

Pushing a `vX.Y.Z` tag runs the GitHub Action (typecheck → tests → build →
Chrome zip + signed `.crx` → helper binaries → GitHub release), so the artifacts
always match the tagged `manifest.json` version. The Firefox `.xpi` is signed
by Mozilla (AMO) in a separate job, which can take a while: the release is
published without it, and the `.xpi` is added to it when signing finishes (an
unsigned one if signing fails).

### The SDK on npm

`npm run build` also builds the SDK, the npm package `tangitweak`, into
`dist-sdk/` (`buildSdk` in `scripts/build.mjs`): the `tweak` runtime and
typings (`.`), the test SDK (`./test`, from `src/testing/test.ts`), the
`tsconfig.json` tweaks extend, and the built-ins' typings it points to. Its
version is `manifest.json`'s `version_name`, and its README is
`src/testing/README.md`. The build checks with `npm pack --dry-run` that
every file its `exports` name is in the package. The extension carries the
same files as `lib/tangitweak-sdk.json`, which Folder Sync writes to
`.tangitweak/sdk/tangitweak/`.

The release job attaches `tangitweak-sdk-v<version>.tgz` to the GitHub
release and publishes `dist-sdk/` to npm with
[Trusted Publishing](https://docs.npmjs.com/trusted-publishers): the workflow
proves who it is with GitHub's OIDC token, so there's no npm token or secret,
and npm adds a provenance statement. A prerelease (`0.40.0-alpha`) goes under
its dist-tag (`alpha`), any other version under `latest`. A version that's
already on npm is skipped, so rerunning a release is safe.

Before the first automated publish, a maintainer does this once:

1. Publish the package by hand, so it exists on npm: `npm login`, then
   `npm run build` and `cd dist-sdk && npm publish --access public --tag alpha`.
2. On npmjs.com, open the `tangitweak` package's **Settings** → **Trusted
   Publisher** → **GitHub Actions**, and enter the organization
   `tangistudio`, the repository `TangiTweak` and the workflow file
   `release.yml` (no environment).
3. Optional: on the same page, under **Publishing access**, require two-factor
   authentication and disallow tokens, so only the workflow can publish.

After that, pushing a `vX.Y.Z` tag publishes that version.

### Documenting the SDK

Everything the SDK ships is public: `index.d.ts` (`src/types/tt-api.d.ts`),
`tangitweak/test` and every file under `types/` they import, such as
`types/shared/wire.d.ts` (emitted from `src/shared/wire.ts`). Readers land in
any of them through hovers and go-to-definition, so each one is documented
like an API reference. `npm run build` fails when something there has no doc
comment; `node scripts/sdkTypings.mjs [wire]` lists what's missing (all files,
or the ones whose path has `wire` in it) without a full build.

- **File overview.** Each file starts with a `/** … */` saying what the module
  is for, who uses it and how its parts fit, then `@module`, then a blank line.
  Without the blank line it reads as the first declaration's comment. The
  build puts it back at the top of the `.d.ts`, which declaration emit doesn't.
- **Members on their own lines.** Declaration emit drops comments on members
  of one-line object types (`{ a: string; b: number }`), so give each
  documented member its own line.
- **Every declaration and member.** Types, interfaces, functions, classes,
  constants, enum members and properties, including those of object types
  nested in other types. Not needed: private members, index and call
  signatures, and `WireOps` entries' `req`, `res` and `push` keys (the op's
  comment covers them; their fields still need their own).
- **Summary first.** One sentence, capitalized and ending with a period, saying
  what it is or does. Don't repeat the name or the type.
- **Then the details a caller needs**, the ones the type can't say: units (ms,
  bytes), defaults (`@defaultValue`), limits, which world or context runs it
  (background, bridge, page MAIN world, `onSite`), who sends a message and who
  answers it, timing and ordering, what happens on failure (`@throws`, or what
  it returns instead), and what lasts how long.
- **Tags.** `@param` for each parameter whose meaning isn't plain from its name
  and type, `@returns` when the result needs explaining, `@example` for
  anything a tweak calls directly, and `{@link Other}` for related symbols
  (`@see` for docs pages).
- **Facts from the code.** Every detail must match what the code and its tests
  do. Name constants (`{@link WIRE_TIMEOUT_MS}`) rather than copying their
  values, so the comment can't go stale.

```ts
/**
 * How long {@link Endpoint.call} waits for an answer when
 * {@link EndpointOptions.timeoutMs} isn't set, in milliseconds.
 *
 * Past it, the call rejects with a `TimeoutError`. Closing the link rejects
 * pending calls right away with a `DisconnectedError` instead.
 */
export const WIRE_TIMEOUT_MS = 30000;
```

The helper is versioned separately in `helper/Cargo.toml`: bump it only when
the helper changes. When the extension starts depending on new helper
behavior, also raise `MIN_HELPER_VERSION` in `src/shared/helperInstall.ts` —
older helpers then log an upgrade error. Every release still ships helper
binaries, so the install command always fetches the newest one. When nothing
the helper is built or tested from (`helper/src`, `helper/Cargo.*`, the
shared matcher fixtures) changed since the previous release, the Action
copies that release's binaries (checked against its `SHA256SUMS`) instead of
rebuilding them; run the workflow by hand with **rebuild_helper** to force a
rebuild.

## The background's parts

Where things happen in `src/background/`, and the rules between the parts:

| Part | What it owns |
|---|---|
| `engine/scriptStore.ts` | The workspace: scripts, data files, folders, switches and layers in `chrome.storage.local`, behind one write queue |
| `engine/tweakStorage.ts` | Each tweak's own saved data (`tweak.storage`, saved stores) in IndexedDB |
| `engine/storeOwner.ts`, `engine/stores.ts` | The stores' one owner, and its links to the sandbox and the pages |
| `compileHost.ts` | Compiling and running scripts in the sandbox |
| `engine/pipeline.ts` | From what's stored to what runs: the strategies, user-script registrations and the tabs' bundles (the reload loop, hot updates) |
| `messaging/*` | The extension pages' requests about what's stored (`workspace.ts`, `packages.ts`), answered through `router.ts` |
| `folderSync.ts` | The synced folder ⇄ the workspace |

- **No import cycles.** `test/importCycles.test.ts` fails on one. When a lower
  part needs something from a higher one, it gets it injected. For example,
  `stores.ts` looks scripts up through `engine/scriptLookup.ts`, which the
  script store registers with, because the script store compiles through the
  sandbox whose store link `stores.ts` serves.
- **A read that fails isn't an empty answer.** Read what something is decided
  from with `localRead` (`engine/dataFiles.ts`): it tries three times, then
  throws. `localGet` (which answers `{}` on a failure) is only for caches and
  display. A message route that throws answers `{ error }`, and the page keeps
  what it shows.
- **Saves check and write in the same place.** A save downloads its packages
  and compiles outside the write queue. In the queue it reads what's stored
  again, checks the Editor's `base` (a stored copy that moved on since is a
  `conflict`) and writes, compiling again only if something it read changed. A
  change to several files (a package update, an Import) is one storage write
  (`commitWorkspace`).
- **What runs follows what's wanted.** The reload computes the wanted state and
  applies it. A step that fails is tried again with the latest wanted state,
  with a backoff from 1 s to a minute: a user-script registration, the
  `rules` strategy's session rules, the reload itself. A hidden tab that
  missed an update is marked in `chrome.storage.session`, so it catches up
  when shown, also after a worker restart.

## Tweak stores

`tweak.globalStore`, `tweak.pageStore` and `tweak.tabStore` have one owner, in
the background (`src/background/engine/storeOwner.ts`), and a replica in each
context that uses them (`src/shared/storeReplica.ts`): every tab, overlay and
the sandbox keeps its own copy. A change in a tab goes to the owner as ops
(`["set", ["seen", "abc"], true]`), never as the whole store; the owner checks
the size, applies it and sends the same ops to the other replicas.

Where each piece is kept:

| What | Where | Written |
|---|---|---|
| Saved global stores (`"$store:<name>"`) and `tweak.storage` keys | IndexedDB `tangitweak-stores`, one record per `[scriptId, key]` (`storeDb.ts`) | 500 ms after a change, only that record |
| Live state of every store, so a suspended worker resumes at the same rev | IndexedDB `tangitweak-snapshots` (`snapshots.ts`) | every 1.5 s, and right before each write of the saved stores above: the ops since the last save as one batch; a full copy each minute or once the batches reach half the store's size |
| Saved global stores, when folder sync is on | `.tweak/stores/<id>.json` in the tweak's data folder (`folderSync.ts`) | the whole file, on sync |
| `tweak.siteStore` | a proxy in the page's JavaScript world, for the life of the document (`siteStoreHost.ts`) | not saved |

Before this, a tweak's saved stores were one `chrome.storage.local` value
(`resStore.<id>`). `chrome.storage` can't change part of a value, so saving
one store rewrote all of them: in Chromium, 95 ms for a 1 MB store and 480 ms
for a tweak with five 1 MB stores, against under 5 ms for one IndexedDB
record. On the first start, `engine/tweakStorage.ts` copies the keys of each
old `resStore.*` value that IndexedDB doesn't have yet, keeps the old values,
and sets `resStoresCopied`; tweak data waits for that copy (and fails, rather
than look empty, when it can't be made).

The restart copy (`tangitweak-snapshots`) is never older than the saved
stores: each saved-store write writes the restart copy first, and a restart
copy that can't be written is removed. Otherwise a worker stopped between the
two would restart from the older copy, and its next save would write that over
the newer one. After a restart from the copy, saved stores behind it are saved
again.

Every copy of a store applies the same ops the same way
(`src/shared/storeOps.ts` `applyOps`). The writer (`storeView.ts` `jsonWrite`)
sends what JSON keeps:

- A write past an array's end sends the holes as their own `null` items:
  `x.list[3] = 1` on `[]` is four sets, `0`, `1` and `2` to `null` and then
  `3` to `1`. No copy pads by itself.
- An assigned object is stored as a copy. `x.a = x.b` makes two objects in
  every copy, the writer's too.
- When the owner applies a change differently than it was sent, the writer
  shows what the owner kept.

Size: a store holds at most the **Store size limit** (Settings → Tweak
data, `storeCap` in settings.json, 1 to 10 MB, default 1). The owner
enforces it; replicas only refuse above 10 MB and learn the configured limit
from a `store.reject`. A store over a quarter of the limit gets a warning in
Settings, Problems and the Log, and turns red at three quarters (default: 256 KB and 768 KB; at 4 MB: 1 MB and 3 MB). Lowering the
limit deletes nothing: a store above it can shrink but not grow.
`tweak.siteStore` stays at 1 MB because it lives in the page.

Cost per change in a tab doesn't depend on the store's size (about 0.1 ms;
it was about 40 ms at 0.9 MB, when each change copied and diffed the whole
store). Memory does: every tab holds a copy, so a 10 MB store open in 20 tabs
uses about 200 MB. Chrome's 64 MiB message limit
([messaging](https://developer.chrome.com/docs/extensions/develop/concepts/messaging))
is why the limit stops at 10 MB: a new tab receives the whole store in one
message.

## UI

The extension's pages (popup, Editor, Network view) are React components
(`src/ui/`, `.tsx`) with [Valtio](https://valtio.dev) proxy stores for
shared state: components read a store with `useSnapshot`, plain code
mutates it or `subscribe`s to it. Large lists (network entries) sit in a
`ref()` and are replaced as a whole on change, so Valtio doesn't proxy each
item. Monaco is loaded separately (`lib/monaco`) and its objects never go
into a store. The build is not minified, so the bundles stay readable.

The Editor (`editor.html`) is a single `#root` that
`src/ui/shell/mount.tsx` renders synchronously, before the rest of
`editor.ts` runs. `editor.ts` holds no markup: it owns Monaco, the scripts and
the background connection, and drives the UI only through the stores below
(and moves focus). Its layout (explorer and panel shown,
explorer width, panel tab, word wrap) is the `layout` store
(`src/ui/state/layout.ts`), saved to `localStorage` as it changes. Monaco
draws into `<MonacoHost>`; `createCodeEditor()` (`src/ui/shell/codeEditor.ts`)
creates the editor in it once Monaco has loaded.

The panel (`src/ui/panel/`) reads its own stores: `logState` and the log
buffer (`state/log.ts`; `appendLog` adds a line), `panel` (`state/panel.ts`:
the Problems, the Network view's recording and the status bar's counts, kept
in `badges` and announced with `badgesChanged()`) and `dockLayout`
(`state/dock.ts`: which edge the panel and explorer are docked to, and the
panel's size per edge). `PanelDock` keeps one `#log-panel` element and moves
it into `#editor-area`, `#app` or `#sidebar` as it is docked, rendering into
it through a portal; those containers' own React children don't change, so
the extra element doesn't upset React. Components call into `editor.ts`
through the `actions` object (`src/ui/shell/actions.ts`), which `main()`
fills in.

The explorer (`src/ui/explorer/`) renders the `explorer` store
(`state/explorer.ts`): the scripts, data files and folders, the open file,
the cursor row and multi-selection, the collapsed folders (saved to
`localStorage`) and the inline name input being edited (`editing`).
`editor.ts` still owns the file lists and copies them in with
`renderList()` → `syncExplorer()` whenever they change. The right-click menu
(`ContextMenu`) is a portal into `document.body`, rendered by `App` outside
the tree: React bubbles a portal's events through its React parents, so a
menu inside the tree would see its clicks and keys as the tree's.

The dialogs (`src/ui/dialogs/`: Settings, Help, Welcome, Quick Open, the
save-conflict diff and the import/export checklist) open and close through
the `dialogs` store (`state/dialogs.ts`). `resolveConflict()` and
`pickRows()` put their options in the store and return a promise the dialog
settles. Settings' values (theme, synced folder, launch target, helper
status, About, diagnostics) are the `settings` store (`state/settings.ts`),
which `editor.ts` loads from `chrome.storage` and keeps in sync. Form
controls listen with native listeners (`useControl` in
`dialogs/controls.tsx`) because React's `onChange` ignores a `change` event
dispatched by a script, which the e2e tests do. The toast and the tooltip
(`toast.ts`, `tooltip.ts`) stay small DOM helpers: they are shown from
anywhere, including Monaco's callbacks, and hold no state worth rendering.

The Code view's toolbar (`shell/EditorToolbar.tsx`: the Enabled switch, the
status line, Save, folder sync, ↗ and the layout toggles) renders the
`toolbar` store (`state/toolbar.ts`), which `editor.ts` sets. Save's state is
set inside `flushSync` and read with a `{ sync: true }` snapshot, so every
state (`unsaved` → `saving` → `saved`) reaches the DOM, as the e2e tests
expect. The explorer's resize handle (`SplitV`) sizes `#sidebar` directly
while dragging and saves the width to the `layout` store once let go.

An effect's arrow function must not return a value by accident:
`useLayoutEffect(() => el.scrollIntoView())` breaks in Chromium, where
`scrollIntoView()` returns a promise that React then calls as the cleanup.
Write `() => void el.scrollIntoView()`.

Valtio's `useSnapshot` re-renders a component only for the properties it
read, and in a microtask unless `{ sync: true }`: views that must be up to
date right after a `flushSync()` (panel tab, docking) use `sync`.

Two React habits to keep in mind: `onChange` on a text input fires on every
keystroke (use a native `change` listener for "commit on blur/Enter"), and a
document listener added by an effect in response to a click or key may see
that same event; skip it with `openedBy()` from `src/ui/lib/events.ts`.

## Logging

There are two logs. The **debug log** (`src/shared/debugLog.ts`) is the
extension's own trace: a 3000-line ring buffer per context, printed to the
console and, in the background, streamed to the Log view and saved to the
log archive (IndexedDB `tangitweak-log`). The **tweak log**
(`src/background/engine/logs.ts`, `log(message, { tabId, level, scriptId,
url, requestId, tags })`) holds what scripts and their handlers did, per tab.

An entry says what happened (`msg`, a short sentence), where (`tags`) and
the numbers (`data`). Don't write the tab, tweak or URL into the message:
put them in tags, which the Log view shows as filterable chips and the
diagnostics report prints at the start of the line and counts in its
*Log by tab* / *Log by tweak* tables. Set them once per scope with
`logger(src, tags)` and add more with `.with()`:

```ts
const L = logger("pipeline", { tabId, frameId, url, op: `reload#${n}` });
L.debug("getHookBundle responding", { routes: 3, kb: 41 });
L.with({ tweak: meta.name, tweakId: id }).warn("onSite code didn't run", { error: e });
```

Before, the same context was free text, and often missing:

```ts
dlog("pipeline", "getHookBundle", { tabId, frameId, kb, url });
dlogLevel("sync", "info", `Folder sync: "${file}" changed on disk`);
```

After, `logger("sync", { file, tweak, op: "sync#3" }).info("changed on disk")`.
The tags are `tabId`, `frameId`, `documentId`, `url` (hash dropped, capped),
`tweak`/`tweakId`, `bundle` (the page bundle's rev), `requestId`, `op` (one
operation's lines: `reload#12`, `sync#3`) and `file`. `cleanTags()` drops
unknown keys and a negative tab id; an `Error` in `data` becomes its message.
Lines sent from a page, the hook or an overlay get their tab, frame,
document and page URL from the message sender in the background
(`receivedEntry()`; the page can't fake them), so code there only adds the
tweak. `dlog()`/`dlogLevel()` remain for lines that
are about nothing in particular (startup, global rules).

## Built-in modules and overlays

Scripts can import the extension's own valtio and React 19 by name
(`src/shared/builtinSpecs.ts` lists the specifiers, `src/shared/builtins.ts`
resolves them). valtio's vanilla parts are bundled with the compiler;
React is a separate chunk, `builtins-react.js` (`src/builtins/react.ts`),
loaded with a `<script>` tag only when a script imports it. Bumping
`react` in `package.json` changes what scripts get: note it in the
changelog. `.tsx` scripts compile with the automatic JSX runtime
(`"jsx": "react-jsx"` in the generated `tsconfig.json`).

A script's overlay GUI (`tweak.onOverlay`) runs in `overlay.html` + `overlay.js`
(`src/overlay/overlayRuntime.ts`), a web-accessible page the bridge
(`src/hook/bridge.ts`) frames into the top page inside a closed shadow
root, one frame per script. The bridge hands the frame a `MessagePort`;
the frame's code, stores and `from: "page"` fetches go through the
bridge's extension port (`src/background/engine/overlayLinks.ts`
authorizes each script on it). Calls between the overlay, `onPage` and
`onSite` code (handles) use `src/shared/rpc.ts`; a save re-runs handlers
in place through `src/shared/runLifecycle.ts`. The manifest lists
`overlay.html` as a sandbox page, so it runs scripts without the extension
CSP and has an opaque origin. If something else removes a frame (another
extension's debugger attach; the page can't reach the shadow root), the
bridge logs a warning and closes that overlay, and doesn't start it again
until its code hash changes or the page reloads.

## How the build works

`npm run build` produces both bundles, both Manifest V3:

- **`dist-chrome/`** — Chrome, Edge and Brave (the release's
  `tangitweak-chrome-vX.Y.Z.zip`): a background service worker.
- **`dist-firefox/`** — Firefox 154 or later (the `.xpi`). Firefox has no
  background service worker, so `background.scripts` runs `background.js`
  as an event page, and there's no `chrome.offscreen`: the event page hosts
  the sandbox iframe itself (`src/background/compileHost.ts`). It keeps
  blocking `webRequest` (`webRequestBlocking`, `webRequestFilterResponse`)
  for the `extension` strategy, and `userScripts` can only be an optional
  permission there. It's built with `__FIREFOX__`, which leaves out what
  Firefox lacks (`chrome.debugger`, `chrome.offscreen`,
  `webRequest.onActionIgnored`) so AMO's linter doesn't flag it; the build
  fails if such a call gets back in. Check it with
  `npx web-ext lint -s dist-firefox`.

How MV3 differs (no `eval` in the background or extension pages, and no
blocking `webRequest` on Chrome):

- **User scripts compile and run in a sandbox page.** The manifest's
  `sandbox` key exempts `sandbox.html` from the extension CSP — it's the
  only MV3 context where `new Function` is allowed. The service worker
  routes compiles/ executions there through an offscreen document
  (`offscreen.html` bridges chrome.runtime ⇄ iframe postMessage). Handler
  results, script logs and `tweak.storage` round-trip back over the same
  channel.
- **The `page` strategy carries page fetch/XHR interception** (patching in the
  page's MAIN world — same behavior, transforms execute in the sandbox).
  The `extension` strategy is Firefox only (Chrome MV3 has no blocking webRequest).
- **Browser-initiated loads (`<script src>`, `<img>`, stylesheets, fonts,
  main-frame HTML) go through the `debugger` strategy** for handlers whose
  strategy is `debugger` (or through the local helper with `helper`).
  The service worker
  drives `chrome.debugger` / CDP `Fetch` (pausing only URLs matching those
  handlers' routes, fetch/XHR included);
  handler decisions (`onRequest`, `onResponseHeaders`, `onResponseBody`) are
  computed in the sandbox, so only the owning handlers apply.
  `page` handlers stay fetch/XHR-only (a page load they match is warned about).
  Caveats:
  - Chrome shows its "started debugging this browser" banner, and every
    http(s) tab is attached while such scripts exist (the resource's CDN
    host rarely equals the tab's host).
  - The first navigation in a tab usually leaves before the debugger
    attaches. If a script matches the page itself and the request was a
    GET, it is re-issued through the debugger (`Page.navigate`) so it IS
    intercepted ("re-loaded it through the debugger" in the log). Anything
    else that slips through (POSTs, very fast subresources) is logged as a
    **warning** ("… was NOT intercepted by "X" — it loaded before the
    debugger attached … Reload the tab"); a reload is intercepted (tabs
  - `onResponseHeaders` is applied at the Response stage
    (`Fetch.continueResponse` keeps the body streaming when no body handler
    changes it); redirects/error statuses pass through untransformed.
  - Extra permissions: `debugger`, `webNavigation` (attach as early as
    `onBeforeNavigate`), `webRequest` (observe-only, for the Missed warning).
- **Folder sync works** — the poller runs in the service worker: a 25s
  keep-alive ping (any extension API call resets the SW's ~30s idle
  timer) holds the worker open while a folder is connected, with a 30s
  `chrome.alarms` poll as the fallback if the worker is reaped anyway.
- onPage runs in a `userScripts` world; onSite runs in the MAIN world.
- **No `eval` in content scripts.** The Chrome Web Store allows
  running code that isn't in the package only through `chrome.userScripts`
  and `chrome.debugger`, so `hook.js` and `bridge.js` are built with
  `__NO_EVAL__` and never compile code. Each onSite script, the module
  scripts it imports and its package modules are registered as
  `chrome.userScripts` with `world: "MAIN"` (`tt-main-<id>`,
  `src/shared/siteCode.ts`): each pushes its function onto a queue on the
  page's global, keyed by name and code hash, and the hook takes them from
  there. A page whose hook lacks a function its bundle names (a save
  while it was open, a page back from the back/forward cache) asks for it
  through its bridge, and the background runs it in that document
  (`userScripts.execute`, Chrome 135+). With user scripts off, onSite
  code doesn't run. **`document_start` timing caveat:** the service
  worker (Firefox: the event page) must wake first — analyses are cached in `chrome.storage.session` (and
  refreshed on every script change), so the bundle is served from storage
  without waking the sandbox, but a cold SW still costs ~50-100ms; inline
  page scripts may run before an onPage handler does. Fetch/XHR
  interception is unaffected.

### onSite units, keys and optimized packages

A tweak's onSite code is registered as **units**, each named by a key
(`fk`), and the page hook runs units by key
(`src/background/engine/bundleSnapshot.ts`, `src/shared/siteCode.ts`):

| Unit | Key | Example |
|---|---|---|
| The tweak's own onSite code, or a library script it imports | `siteKey(name, src)`: name + content hash | `bonsai/index.tsx\0a91f…` |
| One package version's modules, grouped | `packageKey` of each module: URL + hash | `https://unpkg.com/dayjs@1.11.13/dayjs.min.js\0c03e…` |

- **Packages are held once.** `packageKey` is cached per module object
  (a WeakMap that re-checks url and js), and the unit string per package
  version is cached by its modules' keys, so tweaks that import the same
  package version share one string, and rebuilds don't re-hash it. A
  build evicts the units it no longer uses. Before, each tweak built its own
  copy, and 1,378 package modules overflowed `siteKey`'s 500-entry hash
  cache on every build. A realm reuses a package module while its key holds
  (`makeLibRequire`, `src/shared/scriptImports.ts`).
- **Registrations are compared by keys, not code.** `siteScriptSig()`
  hashes a script's unit keys, and every registration ends with a
  comment-only `// tt-sig:<hash>` entry, so `regHash`
  (`src/background/userScripts.ts`) reads the hash back from Chrome's list
  instead of hashing ~12 MB of code on every sync. A registration from an
  older version has no such entry, differs, and is updated once.
- **Development and optimized code** (`src/background/engine/bundleMode.ts`).
  Optimized code is the same units with each package module minified by
  terser (`src/shared/minifyModule.ts`: function names and the CommonJS
  wrapper's parameters kept). The tweak's own code and library scripts are
  never minified, so error lines and the debugger match the Editor.
  - Each build reports each tweak's `devSig` (the identity of its
    development code) to `observeSite`, which records since when it's been
    unchanged (`ttBundleStable` in `chrome.storage.local`) and sets the
    `ttBundleOptimize` alarm for when Auto's 30 minutes are up.
  - Minifying runs in a worker (`src/background/minifierWorker.ts`; on
    Chrome inside the offscreen document), one module at a time, resting
    as long as each module took, so it uses at most half a core. Each
    result is kept in IndexedDB (`tangitweak-minified`) by its module key:
    a package version is minified once, for every tweak.
  - When a tweak's modules are all done, the next build registers the
    minified units. Each minified module's key gets `\0min` in its group's
    key, so the hook loads them as new units and a page never mixes the two.
  - The setting (`ttBundleMode`: a global mode and per-tweak overrides)
    is read and written by the `getBundleModes`/`setBundleModes` messages;
    the Editor's badge and **Settings → Optimized code** use them
    (`src/ui/state/bundleModes.ts`). See
    [Optimized code](editor.md#optimized-code) for what users see.

  Measured (packages only, terser in the worker):

  | Tweak | Development | Optimized | Time |
  |---|---|---|---|
  | tangiray | 2609 KB | 1079 KB | 1.6 s |
  | jira-cherry | 4271 KB | 1963 KB | 2.2 s |
  | bonsai | 358 KB | 173 KB | 0.2 s |

  The minifier adds `minifier.js` (884 KB), loaded only by the worker.
  There's no tree-shaking yet: each module is minified on its own, and
  packages are converted to CommonJS when downloaded.

Verify the MV3 bundle: `npx tsx test/mv3.e2e.ts` (SW registration, Editor,
script save/list through the sandbox, settings.json, `page` interception,
`debugger` `<script src>` interception incl. gzip, lazy chunks and reloads).

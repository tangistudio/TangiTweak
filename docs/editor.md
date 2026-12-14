# The Editor

[<img src="../icons/icon.svg" width="16" height="16" align="absmiddle" alt=""> README](../README.md) · [Glossary](../GLOSSARY.md)

The Editor is TangiTweak's full-page UI. Its **Code view** embeds **Monaco** (the VS Code editor) with full TypeScript
IntelliSense for the `tweak` API — completions, hover docs, and diagnostics work
out of the box. Shortcuts follow VS Code (⌘ = Ctrl on Windows/Linux; F1
lists the Code view commands, and the **?** dialog's **Shortcuts** tab has a
searchable list of all of them):

| Shortcut | Action |
| --- | --- |
| ⌘S | Save and hot apply the script (or save the data file) |
| ⌘P | Quick-open a script, data file, settings.json or a tweak's data folder file by path (cursor position is remembered per file) |
| ⌘⇧E | Focus the explorer |
| ⌘B | Show/hide the explorer |
| ⌘J or ⌘` | Show/hide the Problems/Log/Network/Preview views |
| ⌥⇧P (or ⌘⇧M) | Show the Problems view and focus its filter (again: hide the panel) |
| ⌥⇧L | Show the Log and focus its filter (again: hide the panel) |
| ⌥⇧N | Show the Network view and focus its filter (again: hide the panel) |
| ⌥⇧V | Show the [Preview](#preview) of the open script's overlay and focus its URL (again: hide the panel) |
| ⌥⇧K | Clear the Log and Network |
| ⌥Z | Toggle word wrap |
| ⌘, | Open Settings |
| ⌘/, ⌘F, ⌘D | Comment, find, select next occurrence (Monaco) |
| F8 / ⇧F8 | Go to the next / previous problem in the script (TypeScript, compile, rules, runtime, route) |
| F12 | Go to definition — also into the `tweak` API typings; on a JSON import it opens the data file |
| Alt+← / Alt+→ (⌃- / ⌃⇧- on macOS) | Go back / forward after a definition jump or a hover type link |

In a hover, the `tweak` API types in the signature (`RouteOptions`, `RequestCtx`, …,
dotted underline) and `{@link}`s in its docs are clickable: a click swaps the
same hover for that type's signature and docs, so you can drill down type by
type without leaving your script; **← Back to …** at the top walks back up.
To read the source, press F12 / ⌘-click on `tweak.onRequest`, `ctx.url`, a
`TangiTweak.*` type: the API typings (`tt-api.d.ts`) open read-only in the
Code view at that declaration. Hovers and F12 work there too, so you can keep
digging; Go back returns to your script with its cursor and unsaved edits
intact.

Tooltips (in the Editor and the popup) and Code view hovers stay open while
the pointer is over them; click one to copy its text (error messages
included) — links in a hover keep working.

Explorer layout, panel visibility and word wrap are remembered. To debug the
engine itself, open `chrome://extensions` and click the service worker
under *Inspect views* (Firefox: `about:debugging`, then **Inspect** on TangiTweak).

If the stored script (or data file) changed since you opened it (synced folder, another tab),
⌘S shows a **save conflict** diff instead of saving. It takes the keyboard:
**O** overwrite with mine, **T** take theirs, **K** or Esc keep editing (for
a deleted script or data file: **R** recreate, **D** discard my text). Saves in quick
succession run one after another, so they never conflict with each other.

The **Save** button shows the save state itself: **● Save** (unsaved
changes), a spinner while saving, and a dimmed **✓ Saved** when there's
nothing to save. Next to it, the folder button shows
[folder sync](#synced-folder) at a glance, and the ↗ button opens the
script's synced file in your editor. **Settings → Open button** picks the
editor: VS Code, VS Code Insiders, **Custom editor (URL)**, or nothing (it
hides the button). Like React DevTools' "Open in Editor URL", a custom
editor is a URL template: `{path}` is the file's absolute path and `{line}`
the cursor line, e.g. `cursor://file{path}:{line}`,
`zed://file{path}:{line}` or `idea://open?file={path}&line={line}`.
The button needs the synced folder's absolute path in **Settings → Synced
folder → Folder path**: the browser's folder picker never reveals it, so
paste it in. The setting says how to copy it on your OS (Finder: ⌥⌘C;
File Explorer: Ctrl+Shift+C; Linux file managers: Ctrl+L), and quotes or a
`file://` URI in what you paste are cleaned up. Right after you pick a
folder (or press the button without a path), Settings opens at Folder path,
flashes it and shows a ⚠ until the path is filled in and ends in the picked
folder's name.

## Explorer

The explorer on the left looks and works like VS Code's explorer: a tree of
[folders](scripting.md#imports-folders-and-data-files) (chevron, indent
guides), one `Name.ts` (or `Name.tsx`, ⚛ icon) row per script ([modules](scripting.md#modules-and-recipes) in italics, disabled tweaks dimmed and
struck through, ● for unsaved changes, ⚠ for errors) and one `name.json` row
per [data file](scripting.md#imports-folders-and-data-files) (`{}` icon,
red when its JSON is invalid; ◈ for an `.svg`). Each folder lists its subfolders
(alphabetical), then its scripts (in stacking order), then its data files
(alphabetical); ⚙ **settings.json** stays at the top. A tweak's folder
also lists its [data folder](#a-tweaks-data-folder) files (`.tweak/settings.json`,
`.tweak/stores/<id>.json`) right below it. Scripts without a
folder sit at the root, as before. Which folders are collapsed is remembered.
Click the **TangiTweak** header to collapse the whole tree.

Hovering the explorer shows the header buttons: **New Tweak…** (a folder
with a `package.json`, `tsconfig.json`, `index.ts` and `.gitignore` — see
[Sharing tweaks](packages.md#sharing-tweaks)), **New JSON
File…**, **New Folder…**, **Install Tweak…** (opens the [install
dialog](packages.md#install-a-tweak); you can also drop a link, a folder
or a `.zip` on the explorer) and **Collapse Folders in Explorer**. A new item
goes into the selected folder (or the selected file's folder) and is named in
an inline box, like VS Code (Enter creates, Esc cancels). A new data file
is `.json` (starting as `{}`) unless you type `.svg` (an empty `<svg>`) and
opens in the Code view.

With the tree focused (⌘⇧E or a click): ↑/↓, Home/End move, ← collapses a
folder (or goes to its parent folder), → expands it (or goes to its first
item), ⌥←/⌥→ on macOS or Ctrl+←/Ctrl+→ on Windows/Linux (or ⌥/Alt-click)
folds or expands a folder and all its subfolders, Enter opens the file and focuses the Code view (on a folder: expand /
collapse), Space opens it and keeps focus in the tree, F2 renames, Delete
(⌘⌫ on macOS) deletes after a confirmation — a folder's warns that it deletes
its contents, with counts — and Esc returns to the Code view. Right-click a
row for **Open** (or **Expand All** / **Fold All** on folders), **Enable/Disable** (a tweak's entry),
**Export Package…** (a tweak's folder — see [Sharing
tweaks](packages.md#sharing-tweaks)), **New Tweak…**, **New JSON
File…**, **New Folder…** (in that folder), **Copy Path**, **Rename…** and
**Delete**; right-click the empty area for **Expand All** / **Fold All** and the New items at the root. Drag a
script, data file or folder onto a folder to move it there (onto the empty
area: to the root); hovering a collapsed folder while dragging expands it.
A tweak's folder — one whose `package.json` lists `tangitweak` in its `dependencies`,
[installed](packages.md) or made with **New Tweak…** — has a box icon (or
its `icon`) instead of a folder. An installed tweak shows ⬆ when an update waits for review (click it to review); its
right-click menu adds **Review Update…**, **Check for Updates**, **Turn
Auto-Update On/Off**, **Roll Back to …**, **Open Source Page** and **Forget
Package (Keep Files)**.

Select several items as in VS Code: ⌘-click (Ctrl-click) adds or removes a
row, Shift-click (or Shift+↑/↓) selects a range, ⌘A (Ctrl+A) selects every
shown row and Esc clears the selection. Drag any selected row to move them all
into a folder, or press Delete (or right-click → **Delete N Items**) to delete
them after one confirmation that counts everything going; right-click also
offers **Copy Paths**. Items inside a selected folder go with it. The
**Enabled** switch in the toolbar turns the open script on or off.

Double-click a file (or F2 on a file or folder) to rename it (Enter saves, Esc cancels).
The box shows the full file name, extension included (`My script.ts`,
`users.json`), with only the name before it selected; the `.ts` of a script is
optional when you type, while `.tsx` makes it a [`.tsx` script](scripting.md#built-in-valtio-and-react). The name is the path in the synced folder; a `/`
moves it into a folder (`mock/api mock` → `mock/api mock.ts`; renaming a
folder moves everything in it). Each segment may hold anything
except `< > : " \ | ? *`, a trailing dot or space, and Windows device names
like `CON`; a name that clashes with another script (data file, folder) is refused.
Moving a file doesn't rewrite the import specifiers that point at it, but
after a move (or a delete) the moved scripts and every script importing them,
directly or through other scripts, are type-checked again, so a broken import
shows up in Problems right away.
Reverting an edit back to the saved text clears the unsaved-changes state —
no discard prompt on a no-op edit.

### Data files

A data file opens in the Code view with Monaco's JSON support (folding,
formatting, bracket matching). JSON syntax errors are squiggled and listed in
the Problems view under the data file, with their line. ⌘S saves it
(unsaved changes, save conflicts and changes from the synced folder or another
tab work like a script's); its importers are recompiled and hot-applied. In a
script, `import limits from "./mock/rate-limits.json"` (relative to the
script's folder) is typed from the data file's current text — hovers and
completions show its properties — and F12 on the import opens the data file.
An `.svg` data file opens as XML; importing it gives its markup, typed `string`.

## Problems, Log, Network and Preview views

The bottom panel holds four views. Drag its header (or a view title) to dock it — a
highlighted preview shows where it lands: **below the Code view**, **full height
beside the Code view**, or **under the explorer**. Drag its edge to resize; each
dock remembers its own size, and Esc cancels a drag.

The explorer moves too: drag its header (the **Explorer** title) to the
left or right edge of the window. ⌘J hides the panel wherever it is docked
(so does the × at the right of its header);
⌘B hides the explorer (and a panel docked under it). The two layout buttons
at the right of the toolbar do the same.

- **Problems view** — what's wrong with your scripts and data files *right now*, grouped by
  file path like VS Code's (`mock/api mock.ts`): TypeScript errors and warnings, compile errors,
  invalid `rules` handlers, the last runtime error (exception in a handler),
  route warnings (a handler its strategy can't run here, or the helper being
  down), hints (an ⓘ, not counted) when handlers of two tweaks may match the
  same request in the same stage, with which one runs after the other
  ([how handlers stack](scripting.md#multiple-handlers--how-they-stack)),
  `settings.json` errors, JSON syntax errors in data files, a tweak
  that needs a newer TangiTweak (from its `package.json`'s
  `dependencies.tangitweak`), and **Needs a rewrite** on files that no
  longer load — a `.ts` file outside a tweak's folder, or one in a folder
  described by a `metadata.json`. Their files are kept. Unlike the Log, entries go away by
  themselves once fixed: TypeScript problems update live as you type (even
  before saving); compile, rules and route problems on save; a runtime error
  on save or with its ×. Every entry has a line and column: where the error
  was thrown, the URL pattern a rules error is about, or the `tweak.*` call that
  registered the handler it names — and is squiggled there in the editor
  like TypeScript errors (its hover comes before the API docs; F8 reaches it). Click an entry (or
  Enter) to open the file at that line; ↑/↓ move, ←/→ collapse/expand a file; the filter box in
  the panel header filters by text. ⌥⇧P (or ⌘⇧M) shows it. Its error/warning counts are at the far left of the
  status bar, and follow the scripts. Compile, TypeScript,
  rules errors and route warnings appear only here, not in the Log; a
  runtime error appears in both (the Log has every occurrence, with its URL).
  A runtime error from script code that runs on a page says where it ran first:
  `overlay › host` (its [overlay](scripting.md#overlays--wtonoverlay)),
  `isolated › host` (its `onPage` code) or `page › host` (its `onSite`
  code). A handle call in `onSite` code (`SiteCannotCallError`) is such an
  error, with a quick fix (Ctrl+. / ⌘.) that moves the handler to
  `tweak.onPage`; a route with the removed `js`, `dom` or `unsafe` option gets
  one to `tweak.onSite` / `tweak.onOverlay`.
  `onPage` or `onSite` code while
  [user scripts are off](scripting.md#user-scripts) is an error
  (on Chrome its `chrome://extensions` link opens TangiTweak's details page); the
  Editor also shows a one-time banner with a **Grant permission** (or
  **Open extension details**) button.
- **Log view** — engine and script log lines with a [filter bar](#log-filter)
  like the Network view's and a minimum-level menu. Lines from script code
  that runs on a page are tagged with where it ran (`overlay ›`,
  `isolated ›` or `page ›` — the page's own world, which includes `page`-strategy
  handlers — and the page's host). A line about a tab, tweak or operation
  shows it as small chips after the message, e.g. `tab 812` `Dark mode`
  `reload#4` (and `frame 3` for a subframe, or a synced file's name);
  clicking a chip adds that filter (`tab:812`, `tweak:"Dark mode"`,
  `op:reload#4`), and the page or request URL the line is about is a link
  at its end. Each view's filter sits
  in the same place, the panel header next to the tabs, with its clear icon
  after it.
  URIs in log lines are links, whatever the scheme: `https:`, `chrome:`,
  `file:` or `data:` ones open in a new tab (⌘/Ctrl- or middle-click: in the
  background), and others such as `vscode:` or `mailto:` go to the app that
  handles them.
  New lines scroll into view; like VS Code, scrolling up pauses that until
  you scroll back to the end, and the 🔒 scroll-lock button stops it
  outright until clicked again.
  The errors and warnings it holds are counted in the status bar; they stay
  until the log is cleared (clear icon), whether or not you've looked.
  A VS Code-style status bar along the bottom holds the counts for all
  three views (Problems errors · warnings at the far left, then Log errors ·
  warnings, Network modified · observed), even while the panel is closed;
  non-zero counts are coloured and the view open in the panel is underlined.
  Clicking an item opens the panel on that view (clicking the open one closes
  the panel). Turn the counts and status bar off in
  **Settings → Logging → Panel counts**. Script
  exceptions in handlers are logged at ERROR, and the script gets a ⚠
  indicator in the list and the popup — as it does for compile, TypeScript
  and rules errors, which go to the Problems view instead of the Log. The
  panel header's actions sit in the same place on Log, Network and
  Problems: **Clear** (Log and Network) empties both the Log and Network, and **Download diagnostics**
  saves the [diagnostics report](#about-and-diagnostics) (the log, the full
  debug log, network requests, scripts and settings) — attach it when
  reporting issues.
- **Network view** — a devtools-style request table: a [filter bar](#network-filter), per-type
  toggles, a tab picker (closed tabs stay listed, dimmed under *Closed tabs*,
  until the log is cleared), a script-activity filter, a script picker
  (only requests one script ran on — the *TangiTweak* column; the activity
  filter then judges that script alone),
  sortable/resizable columns (right-click the header to pick columns) and a
  waterfall. Requests a script handled are flagged with their outcome:
  - **Observed** — a handler (`onRequest`, `onResponseHeaders`, `onResponseBody`,
    …) ran on the request but changed nothing (returned
    `undefined` / `null`). Dashed, muted marker; each such run also
    logs a DEBUG line like `[Foo] onRequest → observed (no change) https://…`.
    An `onResponseBody` that returns a body — even the one it received —
    counts as modified.
    Page-side code counts as observed too: a page's document request names
    each script whose `onPage` ran or whose overlay was shown on it
    (`onPage ran`, `overlay shown`), and a fetch the overlay made as the
    page names its script (`fetched by its overlay`).
  - **Modified** — a handler changed it: body, headers, status, a
    redirect/block or a synthetic response. Solid accent marker and a
    green waterfall bar; the action is logged at INFO as before.

  The filter starts as an `is:touched` chip (anything a script observed or
  modified); remove it to see every request, or use `is:observed` (ran but
  changed nothing), `is:modified`, `type:`, `script:` or `tab:` instead —
  the filter bar is the only filter. The footer counts
  the same two groups ("N observed · M modified", observed = observed only). The
  recorded modified / observed requests are also counted in a solid /
  outlined badge on its title (a request that goes from observed to modified
  moves to the modified count); they stay until the Network log is cleared, and
  are live before the Network view is first opened. Selecting a request shows its headers, request payload, the response
  body (modified and original, when TangiTweak handled it) and what each
  script did (observed entries muted). **Copy** above a payload or response
  body puts it on the clipboard (pretty-printed JSON, as shown). Each body is
  kept up to 2 MB (2048 kB) by default; a longer one is cut and says so — raise the
  cap in **Settings → Network → Body capture** (16–16384 kB, `bodyCap:` in
  `settings.json`). It applies to requests captured afterwards.
  Select several rows with Shift-click (a range), Ctrl/⌘-click (one more) or
  Ctrl/⌘+A, and right-click for **Open in new tab** and **Copy** → **Copy
  URL**, **Copy as cURL** (bash), **Copy as fetch** or **Copy as HAR**,
  devtools-style; with several rows selected these act on all of them (HAR:
  one HAR 1.2 log with headers, cookies, timings and the recorded bodies;
  like the cURL and fetch copies it isn't sanitized). Ctrl/⌘+C copies the
  selected URLs. With the table focused, ↑/↓, PageUp/PageDown and Home/End
  move the selection (Shift extends it); the details pane, when open,
  follows it, and Enter opens it.

  Full recording (every request, headers, timing, bodies) starts the first
  time the Network view is shown and stops when that Editor closes. Before
  and after, requests a script observed, modified or missed are still kept —
  no extra browser listeners, just the engine's own log lines — up to the
  newest 500, without bodies, headers or timing (status shows as unknown).
  Opening the view shows them; closing the Editor keeps only such rows.
  - **Missed** — a script's `onResponseBody` route
    matched a request but the handler never ran on it (the
    [Missed warning](strategies.md#missed-warning)). It is logged as
    a WARN line and shown as a yellow *missed* entry in the request's
    details; it does not mark the row observed or modified.
  - **Handler stack** — the details' **TangiTweak** tab lists every
    handler that matches the request, in the order they run, with its
    strategy, its layer (and where the layer came from) and what it did:
    decided, overruled, skipped, ran on mock, ran or not seen
    ([how handlers stack](scripting.md#multiple-handlers--how-they-stack)).
- **Preview view** — the open script's [overlay](scripting.md#overlays--wtonoverlay),
  live, over a placeholder page; see [Preview](#preview).

### Preview

The **Preview** tab (⌥⇧V) runs the overlay (`tweak.onOverlay`) of the script
open in the Code view in a frame inside the Editor, without opening its
page, so you can work on the GUI before going to the site; a script that's
turned off previews too. It runs the saved script and updates it in place
on every save, as on a page ([hot reload](scripting.md#hot-reload--runs-and-ctx)).

- **Real stores.** The preview's `tweak.globalStore`s are live copies of the
  background's, like a page's overlay: flipping a switch in the preview
  turns a mock on or off for the pages in your tabs, and their overlays
  follow. Its `tweak.siteStore`s belong to the checkerboard "page": they
  start from `initial` and last while the preview does.
- **URL.** The field in the panel header is the URL the overlay gets as
  `ctx.url`, and the base for its relative `fetch` URLs. It starts at a URL
  made from the script's first overlay route (`*://app.example.com/*`
  → `https://app.example.com/`) and is remembered per script; Enter applies
  it, Esc puts back the current one. Only the handlers whose route matches
  it run, as on a page; **no handler matches** shows when none does.
- **Fetches.** There's no page behind the preview, so the overlay's `fetch`
  (and `tweak.fetch`, `from: "page"`) goes from the extension background
  instead — host permissions, no CORS, the browser's cookies — and the
  header shows **fetch runs from the background** once it has. Your
  scripts' handlers see these requests like `tweak.fetch`'s.
- **No page.** `onSite` and `onPage` code don't run in the preview: the
  overlay's calls into them reject with `there's no page in the Editor
  preview`.
- **Viewport.** The menu next to the URL sizes the frame: the panel's size
  (*Fit*), or a laptop, tablet or phone size. ↻ reloads the preview.
- Logs and errors go to the script's Log with `overlay › preview`.
- On Firefox, the Editor must be open in a tab (not a popup window) for
  the preview to connect.

### Network filter

The filter box sits in the panel header. It has two modes, switched with
the `{ }` button inside it (the choice is remembered):

- **Basic** — a URL text box plus chips. Typing suggests fields and values
  (↑/↓ show the highlighted one in the box, Esc puts back what you typed,
  Tab to accept); Enter turns typed `field:value` terms into chips.
  Ctrl+Space shows the suggestions for the word at the caret, or, with
  nothing to suggest, opens the **+ Filter** field list right there.
  **+ Filter** walks field → operator → value (the field list takes ↑/↓,
  a letter to jump, Enter or Tab to pick; then suggestions, ↑/↓ and
  Enter from the value box; on text fields like url, Alt+↑/↓ switch the
  operator — plain ↑/↓ too when there's no suggestion list; Tab adds the filter, like **Add**); click a
  chip's operator to negate it, × to remove it. Picking another value for
  method, status, type, is, tab or script merges into the existing chip
  (either value matches). Chips are joined by AND/OR connectors (click one to
  switch it) and `( … )` groups, so any Advanced query shows here too. Typing
  `OR ` or `AND ` after a filter turns it into a connector, `(` (or `-(` for
  NOT) opens a group that what you type next goes into, and `)` closes it;
  Backspace at the start of the box takes them back one by one. Chips
  select like text: click, drag, Shift+click, Shift+←/→, Ctrl+A, then
  Backspace/Delete, copy or cut. ←/→ move the caret past each chip, so it
  stops on either side of it: type there and Enter (or move away) puts
  the new filters in that spot, and Backspace/Delete remove the chip next
  to the caret. Enter, Space or a double-click on a selected chip turns it
  back into text to edit in place (Enter keeps the edit, Esc drops it).
  `(` / `-(` and `)` work there too, as in text: type `(` before a chip
  and the group runs to the end until you type `)` further on (or the
  other way round); Backspace/Delete next to a parenthesis removes just
  that one, so you can move it. `OR ` / `AND ` typed there set the
  connector on the caret's left (or, at the end of a group, the one that
  joins what you type next); Backspace turns an OR back into AND.
  Shift+←/→, Shift+click and dragging out of the text box select from
  wherever the caret is. Suggestions open under the word being completed;
  status codes show their meaning (404 Not Found, 4xx Client error).
  Ctrl+Z undoes any change, chips included (Ctrl+Shift+Z or Ctrl+Y redoes).
- **Advanced** — a query like a GitHub search, with autocomplete (Ctrl+Space,
  Tab/Enter to accept) and an inline error; while the query has an error the
  last valid one keeps filtering. Switching to Basic asks first only if the
  query has an error.

| Syntax | Meaning |
| --- | --- |
| `word` | URL contains word (case-insensitive); space = AND |
| `field:value` | field contains (or, for method/type, equals) value |
| `field:a,b` | either value |
| `-term`, `NOT term` | exclude |
| `a OR b`, `( … )` | either side; group |
| `"two words"` | quote spaces, commas, parentheses |
| `=value`, `val*`, `/re/` | exact, whole-value wildcard, regex |
| `>`, `>=`, `<`, `<=` | compare status, size (`kb`, `mb`), time (`ms`, `s`) |
| `4xx`, `400..499` | status class or range |

Fields: `url`, `host`, `path`, `method`, `status`, `type`, `mime`,
`req-header`/`res-header` (`name` present, `name=value` contains,
`name=/re/`), `req-body`/`res-body` (only recorded bodies are searched),
`tab` (title or id), `script`, `size`, `time`, and
`is:` `touched`/`observed`/`modified`/`missed`/`failed`/`pending`/`cached`. The **?**
button lists them with clickable examples, e.g.
`status:>=400`, `is:modified -type:img`, `method:POST,PUT host:api`,
`res-header:content-type=json`, `size:>100kb OR time:>1s`.

The tab and script pickers and type toggles still work alongside the query.

### Log filter

The Log's filter bar works the same way — Basic chips or an Advanced query,
same syntax and **?** help — over log lines. A bare word (or `"phrase"`,
`/re/`) searches the message, and matches are highlighted. Fields: `message`,
`source` (script name or component, e.g. `pipeline`, `page`), `level`
(`debug`, `info`, `warn`, `error`, or a comparison like `>=warn`), and
`is:` `observed` (a handler ran without changing the request) / `link`
(has a link). Lines also carry what they are about, as fields:

| Field | Matches | Example |
|---|---|---|
| `tab` | the tab id, exactly | `tab:812` |
| `frame` | the frame id, exactly (`0` is the top frame) | `frame:0` |
| `tweak` | the tweak's name or id | `tweak:"Dark mode"` |
| `op` | one operation's lines (a bundle reload, a folder sync pass) | `op:reload#4`, `op:sync` |
| `url` | part of the page or request URL | `url:mail.google.com` |
| `file` | part of a synced file's path | `file:settings.json` |
| `bundle` | the start of the page bundle's rev | `bundle:3f2a` |

A line without that field never matches it, so `-tab:812` hides tab 812
and keeps background lines that name no tab. E.g. `level:>=warn
-source:page`, `/timeout|refused/`, `is:observed source:myScript`,
`tab:812 tweak:"Dark mode" level:>=warn`, `op:reload#4`. The level menu
beside it still applies, so pick **Debug+** there to see `level:debug`
lines.

## Synced folder

In **Settings → Synced folder**, click **Choose Folder…** and pick a folder
(e.g. `~/TangiTweaks`) — that becomes your synced folder. **Change Folder…**
switches to another one (cancelling the picker keeps the current folder),
and **Disconnect** stops syncing; the folder's files stay. While a newly
picked folder does its first sync the buttons read **Sync In Progress** and
**Cancel**. Cancel keeps the old folder if it hasn't stopped yet; otherwise no
folder stays synced, and files already copied stay on both sides. Its subfolders mirror the explorer's folders (empty ones too),
`.ts` and `.tsx` files are scripts and `.json`, `.md`, `.svg` and image files are
[data files](scripting.md#imports-folders-and-data-files), at their relative
paths. Dot entries (`.git`, `.vscode`, `.tangitweak-backup`, …),
`node_modules`, test files (`*.test.ts`, `*.test.tsx`, `*.spec.ts`,
`*.spec.tsx`, `__tests__/`), test runner configs (`vitest.config.ts`,
`vite.config.ts`, `jest.config.ts`, `playwright.config.ts`), `.d.ts` files and
config JSON at the root (`package.json`, `tsconfig*.json`,
`settings.schema.json`) and `package-lock.json` / `jsconfig.json` anywhere are left alone.
A tweak's own `package.json`, `tsconfig.json` and `.gitignore` sync as its
data files. Connecting runs a two-way initial
sync: files without a script or data file are imported, scripts and data
files without a file are written out, and where both exist but differ the
newer one wins (file modified time vs. the last save) and the other copy is
kept in `.tangitweak-backup/` at the same relative path — the Editor lists
these before connecting so you can cancel. The same reconcile runs on every
reconnect and browser restart; there, only the side that actually changed
since the last sync wins, so a backup is made only when both changed.
A slow drive (network share, cloud folder) that reports an earlier TangiTweak
write back late isn't mistaken for an outside edit; the newer text is
written again.
`tsconfig.json`, `package.json` and `eslint.config.mjs` are written alongside, and the SDK (with the API typings) under `.tangitweak/sdk/tangitweak/`. Edit in VS Code (or any editor) with full
TypeScript completions; saves hot apply instantly. The typings of
[package imports](scripting.md#npm-packages) go to
`.tangitweak/types/`, which TangiTweak owns: it rewrites and prunes them as
scripts change. The built-ins' (`valtio`, `react`, `react-dom`) go to
`.tangitweak/types/builtin/`, so their imports resolve there too. The
running build's SDK goes to `.tangitweak/sdk/tangitweak/`: the same files as
the `tangitweak` npm package (the `tweak` API's typings, the `tsconfig.json`
tweaks extend, and [`tangitweak/test`](testing.md)). The root `package.json`
lists it as the `tangitweak` devDependency
(`file:.tangitweak/sdk/tangitweak`), and its `workspaces` hold every tweak
folder plus the SDK. So `npm install`, at the root or in a tweak's folder,
installs a tweak's `"tangitweak": "^0.50.0-alpha"` dependency as that copy
(as long as the range matches this build), even before it's on npm. A
tweak's `{ "extends": "tangitweak/tsconfig.json" }`,
`import { tweak } from "tangitweak"` and its tests' `tangitweak/test`
resolve there. Two tweaks with the same `name` in their `package.json`
stop npm with `must not have multiple workspaces with the same name`.

The Editor's own checks come along as ESLint rules, in
`.tangitweak/eslint-plugin.mjs`, which `eslint.config.mjs` turns on:

- `tangitweak/no-invalid-world-access`: stores or handles in `onSite`
  code, `tweak.siteStore` in network handlers;
- `tangitweak/no-rules-side-effects` (a warning): logging, timers or store
  writes in `strategy: "rules"` handlers;
- `tangitweak/no-cached-module-side-effects` (a warning): top-level side
  effects (DOM/global mutations, listeners, timers, observers, fetch or
  logging) in a library module that stays cached when importing scripts
  change;
- `tangitweak/valid-selectors-and-shortcuts`: bad CSS selectors and
  shortcut keys;
- `tangitweak/valid-package-imports`: URL imports (import packages by name
  from the tweak's `package.json` `dependencies`).

Run `npm install` once in the folder (the root `package.json` lists ESLint and
typescript-eslint), then `npx eslint .` or VS Code's ESLint extension
shows them. `node_modules` and `package-lock.json` aren't synced. One
difference: the Editor also asks the browser whether a selector is valid,
so a rare selector mistake can show there and not in ESLint.

Those support files are refreshed on every browser start
and extension update, so new APIs, settings, lint rules and test helpers reach an already-synced folder.
`tsconfig.json` and `eslint.config.mjs` are owned by TangiTweak (edits there are overwritten); `package.json` keeps your own `scripts`, `dependencies` and `devDependencies` while maintaining `"type": "module"`, the `tangitweak` devDependency and the ESLint devDependencies. `settings.json` is yours: an
update only adds documentation for settings it doesn't mention yet.

Sync is two-way and watches the folder for **creates, renames/moves and
deletes** too: a new `.ts`/`.tsx` file becomes a script, deleting a file removes its
script, renaming or moving a file renames the script (a tweak's
[data folder](#a-tweaks-data-folder) moves with its folder); the same goes for `.json`/`.svg` files and data files, and
for subfolders and folders. If a file and its script both change before a sync, the file wins
and the script's version goes to `.tangitweak-backup/`. Saving in the Editor
over a script that changed elsewhere shows a diff to overwrite or take theirs. The folder choice is remembered —
the Editor reconnects automatically on open (one click to re-grant after a
browser restart, per Chrome's File System Access rules — click the toolbar
notice or **Reconnect**).

The folder button next to **Save** shows the sync state: no badge (off), a
green dot (connected), a triangle moving up **▲** (writing a change made in the
extension to the folder) or down **▼** (picking up a change from it), and a yellow **!** (disconnected — needs
a re-grant). A change picked up from the folder is never sent back. Deleting a tweak's
entry file on disk leaves its data folder alone. Clicking it reconnects when disconnected; otherwise it opens
**Settings → Synced folder**.

## Appearance

Settings (⚙ in the explorer header, or ⌘,) groups its sections on the left;
pick one to jump to it:

| Group | Sections |
|---|---|
| General | Appearance, Toasts |
| Tweaks | Tweak data (data folder, store size limit), [Optimized code](#optimized-code) |
| Files | Synced folder, Import / Export |
| Connections | Network (body capture, text body types), Local helper |
| Troubleshooting | Logging, Debugging (overlays, editor tracing), Storage & memory |

About comes last.

**Settings → Appearance → Theme** picks *System* (follows the OS), *Dark*
or *Light*. It applies to the Editor (Code view included) and the popup.

## Strategies

[Strategies](strategies.md) explains every strategy, with a table of their
pros and cons and [which browsers run which](strategies.md#compatibility). There is no default
strategy: every network handler names its own
(`tweak.onRequest({ url, strategy: "helper" }, fn)`). There is no fallback
either: a handler whose strategy isn't available doesn't run — the script
gets a ⚠ and the Problems view a warning.

## Optimized code

A tweak's onSite code is its own code, the library scripts it imports and
the [npm packages](scripting.md#npm-packages) it imports. The packages are
most of it: 91% for TangiRay. **Optimized code** is the same tweak with
each package module minified, so pages load about half as much:

| Tweak | Development | Optimized | Minifying took |
|---|---|---|---|
| TangiRay | 2.6 MB | 1.1 MB (−59%) | about 2 s |
| jira-cherry | 4.2 MB | 1.9 MB (−54%) | about 2 s |
| bonsai | 358 KB | 173 KB (−52%) | 0.2 s |

Your own code and library scripts always run as written, in both modes, so
error lines and the debugger match the Editor.

**Which one runs.** The badge next to the tweak's name in the editor
toolbar says it, and its tooltip gives the sizes:

- **Development**: e.g. "Auto optimizes it in 12 min if you don't change it."
- **Optimizing 40%**: minifying in the background; pages keep the
  development code until it's done.
- **Optimized**: e.g. "2.6 MB → 1.1 MB (−59%)".

A tweak whose onSite code imports no packages has no badge: there's
nothing to optimize. Click the badge to open **Settings → Optimized code**.

**Modes.** **Settings → Optimized code → onSite packages**:

- **Auto** (the default) optimizes a tweak once its code hasn't changed for
  30 minutes. Any edit (to the tweak, a library it imports or its
  `package.json`) takes it back to development at once.
- **Always development** never minifies.
- **Always optimized** minifies as soon as it can. A module that isn't
  minified yet (one you just added) runs as written until it is.

The **Tweaks** table below it lists every enabled tweak with packages: what
it runs, its package size (development → optimized) and a mode that
overrides the global one for that tweak only. For example: keep Auto, but
set the tweak you're debugging a package in to Always development. A page
has one copy of each package module, so a module that a tweak in
development imports stays as written for the optimized tweaks that import
it too (they're optimized except for those modules).

**Pros and cons** (the same table is in Settings):

| | Development | Optimized |
|---|---|---|
| Package code pages load | As written. TangiRay: 2.6 MB | Minified, about half. TangiRay: 1.1 MB |
| Your own code and libraries | As written | As written: error lines still match the Editor |
| An error inside a package | Readable: `index.js:120 in render()` | Names kept, lines not: `index.js:1:48213 in render()` |
| Stepping into a package in DevTools | Readable source | One long line: use DevTools' `{}` pretty-print |
| Background work | None | Once per package version, in a worker, at most half a core. TangiRay: about 2 s |
| After you edit a tweak | Runs the edit at once | Auto: back to development at once. Always optimized: new modules run as written until minified |
| Disk | Nothing extra | The minified copies (TangiRay: 1.1 MB) |

Minifying only shrinks each module: unused exports of a package aren't
removed (no tree-shaking). A module the minifier can't parse runs as written.
**Settings → Storage & memory** shows the minified copies as
*Optimized package code*.

## About and diagnostics

**Settings → About** shows the installed version and the latest
[release](https://github.com/tangistudio/TangiTweak/releases) (checked on
GitHub when About opens, with a download link when there's an update), commit and build time,
the build, browser, OS, extension ID and the local helper's state.
**Copy** puts that on the clipboard as text — paste it into bug reports.
**Help…** opens the samples and keyboard shortcuts (the
editor toolbar's **?**).

**Welcome page.** With no tweaks yet, the Editor opens on a welcome page
that lists every sample. **Try it** adds the sample (turned on), waits until
it's running and opens its page in a new tab, already changed; **Open** just
adds it. None of the samples need the local helper. Reopen the page any time
from **?** → **Welcome** (top right of the Help dialog); ✕ closes it.

**Collect diagnostics…** (also *TangiTweak: Collect Diagnostics…* in the
Code view's F1 menu, and **Download diagnostics** at the right of the
Log, Network and Problems panel header) downloads a Markdown report meant to be handed to a person
or an LLM: environment, the Problems view's current problems, scripts,
settings.json, recent log and network
entries, and Editor state (theme, layout). Each log line starts with what
it is about, e.g.
`tab=812 frame=0 tweak="Dark mode" op="reload#4" url="https://mail.google.com/" [pipeline] getHookBundle responding  kb=41`
(a line without `tab=` is from the background), and the **Log by tab** and
**Log by tweak** tables count each tab's and tweak's lines, warnings and
errors with their first and last time, busiest-with-errors first: search
the report for `tab=812` or `tweak="Dark mode"` to follow one. It first opens a picker, like
[Export…](#import--export)'s: every section and every script (under
*Scripts*), all ticked — untick what shouldn't go in; the report says what
was left out. With *Other installed extensions* ticked, **Download** asks for
the optional *management* permission to list them (they can interfere
with request interception); declining just leaves them out. Set Log level to
debug and open the Network view, reproduce the problem, then collect. Review
the file before sharing — scripts, settings and URLs are included;
cookies/authorization headers are redacted. **Copy report** copies the same
text.

## Import / export

**Settings → Export…** downloads a zip (`tangitweak-export.zip`) laid out
like the [synced folder](#synced-folder): scripts as `.ts`/`.tsx`
files and data files at their paths, empty folders as folders, and
`settings.json` at the root with the global settings. Each tweak's
[data folder](#a-tweaks-data-folder) (its `enabled` state, changed params
and saved stores) goes in only when **Include my settings and saved data**
is ticked. **Import…** takes such a zip — or a
zip of a synced scripts folder (its `tsconfig.json`,
`package.json`, `eslint.config.mjs`, and an old `tt-api.d.ts` or `settings.schema.json` at the root are skipped).

Both open the files as a tree, all ticked: tick or untick files, or a whole
folder (its box shows when only some of its files are ticked). The filter
box narrows the tree to paths containing what you type, and **Select
all**/**None** act on what it shows. On import each row says whether it's
**new** or **replaces existing** (a script at the same path is overwritten
rather than duplicated). Untick `settings.json` to leave the global settings
alone. A zip's data folder files are listed in their tweak's folder; ticked,
they set that tweak's `enabled` state, params or store (an invalid one is
skipped and reported). If a picked script imports a module or data
file that isn't picked, the dialog warns and **Add them** ticks the missing
ones.

Importing a new version of a tweak (a zip from **Export Package…**, whose
files are all in one folder, or any folder in the zip with a
`package.json` that lists `tangitweak` in its `dependencies`) also lists the files you have in that folder that the new
version doesn't, struck through and marked **deleted**. They're ticked, so
importing deletes them. Untick any you want to keep.
Import takes zips only. A zip's script outside a tweak's folder imports
but doesn't run: it **needs a rewrite**.

## `settings.json`

The Explorer always has a ⚙ **settings.json** entry at the top (no folder needed; no
toggle, not deletable). Like VS Code's `settings.json`, it stores only
non-default overrides of TangiTweak's global settings (`{}` when everything is
at its default); each tweak's own settings are in its
[data folder](#a-tweaks-data-folder). Omitting any key — or clearing the file to `{}` — resets it to its
default. With a synced folder connected, `settings.json` syncs two-way on disk.
In the Editor it gets completions, hover descriptions and validation.

```json
{
  "logLevel": "debug",
  "dataFolder": ".tweak"
}
```

`debuggerFriendlyOverlays: true` is **Settings → Debugging → Overlays**:
[every overlay and toast pane in the page](scripting.md#debugger-friendly-overlays),
so debugger extensions like Playwriter don't remove them.

`textTypes` is **Settings → Network → Text body types**, one glob per line
(e.g. `application/sql`). It lists the Content-Types `onResponseBody` gets
as text and replaces the defaults ([binary bodies](scripting.md#binary-bodies)).

## A tweak's data folder

Each tweak keeps your settings and saved data for it in a data folder
inside its folder, `.tweak` by default:

```
atlas/
  index.ts
  package.json
  .tweak/
    settings.json        { "enabled": false, "params": { "level": "trace" } }
    stores/cart.json     the data of tweak.globalStore("cart", …)
```

- `settings.json` holds the tweak's enable switch and only the params you
  changed from their defaults. Leaving a param out, or deleting the file,
  puts it back to its default (and the tweak back on).
- `stores/<id>.json` holds one persisted `tweak.globalStore("<id>", …)`
  store, named by its ID. It updates live as the tweak changes the store;
  editing and saving it updates open tabs and overlays without reloading.
  Deleting it deletes the store, so pages go back to its `initial` value.
  `tweak.storage` has no file, and neither has a store declared with
  `{ sync: false }`: it stays in this browser profile
  ([per browser profile](scripting.md#tweakglobalstore)).

The Explorer lists these files right inside the tweak's folder, with the
stores under one `.tweak/stores` row that stays closed until you open it. You can open,
edit and save them, copy their path, or delete them (**Delete (Back to
Defaults)**); they aren't scripts, modules or data files, so they can't be
renamed or moved. With a synced folder connected they sync two-way like
everything else: a change in the extension writes the file, and an edit on
disk is checked and applied. An invalid file (bad JSON, an unknown param, a
value of the wrong type) is reported in the log and left as it is, neither
applied nor overwritten, until you fix it.

The data folder is yours, not the tweak's code: **Export Package…** and
tests leave it out, **Export…** leaves it out unless you tick **Include my
settings and saved data**, and installing or updating a tweak never takes a
package's own data folder (or any dot folder) or touches yours.
**Settings → Tweak data → Tweak data folder** names it (`dataFolder` in
`settings.json`): one folder name of letters, digits, `.`, `-` and `_`,
not `node_modules`. Changing it renames the folder in every tweak; it's
refused when a tweak already has a file or folder at the new name.

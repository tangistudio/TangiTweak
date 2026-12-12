import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useSnapshot } from "valtio";
import { actions } from "../shell/actions";
import { ProgressStatus } from "../shell/EditorToolbar";
import { toolbar } from "../state/toolbar";
import { dialogs, openHelp } from "../state/dialogs";
import { aboutInfo, folderStateText, grantHelperPermission, helperView, queryHelperStatus, refreshAbout, settings, type HelperReport } from "../state/settings";
import { logState } from "../state/log";
import { panel } from "../state/panel";
import { saveTheme, type ThemePref } from "../theme";
import { aboutText } from "../about";
import { cleanFolderPath, copyPathHint, hostOs, type LaunchMode } from "../bundle";
import { BODY_CAP_KEY, BODY_CAP_MAX, BODY_CAP_MIN, DEBUGGER_OVERLAYS_KEY, DEFAULT_BODY_CAP, DEFAULT_STORE_CAP, STORE_CAP_KEY, STORE_CAP_MAX, STORE_CAP_MIN, TEXT_TYPES_KEY } from "../../shared/settingsJson";
import { DEFAULT_DATA_FOLDER } from "../../shared/tweakData";
import { DEFAULT_TEXT_TYPES } from "../../shared/bodyKind";
import { storeAlertBytes, storeSizeWarning } from "../../shared/storeOps";
import { Overlay, useControl, useFlash } from "./controls";
import { toastsApi, type ToastPrefs, type ToastPrefsPatch } from "../lib/toastsApi";
import { TOAST_POSITIONS } from "../../shared/toast";
import { formatBytes } from "../network/netFormat";
import type { CleanupAction, HeapUsage, StorageUsageReport, TweakUsage, UsageBucket } from "../../background/storageUsage";
import { formatMs, type PageMetricsReport, type TweakPageMetrics } from "../../shared/pageMetrics";
import { explorer } from "../state/explorer";
import { bundleBadge, bundleView, saveBundleModes, watchBundleModes, withTweakMode } from "../state/bundleModes";
import type { BundleMode } from "../../background/engine/bundleMode";

/** the nav: groups of sections, in the body's order ("" = no heading) */
const GROUPS: [string, [string, string][]][] = [
    ["General", [["settings-sec-appearance", "Appearance"], ["settings-sec-toasts", "Toasts"]]],
    ["Tweaks", [["settings-sec-tweaks", "Tweak data"], ["settings-sec-code", "Optimized code"]]],
    ["Files", [["settings-sec-folder", "Synced folder"], ["settings-sec-io", "Import / Export"]]],
    ["Connections", [["settings-sec-network", "Network"], ["settings-sec-helper", "Local helper"]]],
    ["Troubleshooting", [["settings-sec-logging", "Logging"], ["settings-sec-debugging", "Debugging"], ["settings-sec-storage", "Storage & memory"]]],
    ["", [["settings-sec-about", "About"]]],
];

/** ⌘, — the Settings dialog. */
export function SettingsDialog() {
    const snap = useSnapshot(dialogs);
    const body = useRef<HTMLDivElement>(null);
    const [active, setActive] = useState(GROUPS[0][1][0][0]);
    const show = (id: string): void => {
        document.getElementById(id)?.scrollIntoView({ block: "start" });
        setActive(id);
    };
    const { helper } = useSnapshot(settings);
    // on opening, the helper status is fetched afresh; About (which shows it) follows it
    useEffect(() => void (snap.settings && queryHelperStatus()), [snap.settings]);
    useEffect(() => void (snap.settings && refreshAbout()), [snap.settings, helper]);
    useLayoutEffect(() => {
        if (snap.settings && snap.settingsSection) show(snap.settingsSection.id);
    }, [snap.settings, snap.settingsSection]);
    /** highlight the nav entry of the section at the top of the scrolled body */
    const onScroll = (): void => {
        const b = body.current!;
        const sections = [...b.querySelectorAll<HTMLElement>(".settings-section")];
        const atEnd = b.scrollTop + b.clientHeight >= b.scrollHeight - 2;
        const top = b.getBoundingClientRect().top + 24;
        const current = atEnd ? sections[sections.length - 1] : (sections.filter((sec) => sec.getBoundingClientRect().top <= top).pop() ?? sections[0]);
        if (current) setActive(current.id);
    };
    return (
        <Overlay id="settings-panel" open={snap.settings} onClose={() => void (dialogs.settings = false)}>
            <div className="dialog settings">
                <div className="dialog-head"><h2>Settings</h2><button className="btn-close" data-close="">✕</button></div>
                <div className="settings-layout">
                    <nav className="settings-nav" aria-label="Settings sections">
                        {GROUPS.map(([group, sections]) => (
                            <div className="settings-nav-group" key={group || "end"}>
                                {group && <span className="settings-nav-head">{group}</span>}
                                {sections.map(([id, label]) => (
                                    <button key={id} data-settings-nav={id} className={active === id ? "active" : undefined} onClick={() => show(id)}>{label}</button>
                                ))}
                            </div>
                        ))}
                    </nav>
                    <div className="dialog-body settings-body" ref={body} onScroll={onScroll}>
                        <Appearance />
                        <Toasts open={snap.settings} />
                        <TweakData />
                        <OptimizedCode open={snap.settings} />
                        <SyncedFolder />
                        <section id="settings-sec-io" className="settings-section">
                            <h3>Import / Export</h3>
                            <div className="setting">
                                <span className="setting-label">Zip</span>
                                <div className="setting-control">
                                    <div id="settings-io-row" className="setting-inline"><button id="btn-export" onClick={() => actions.exportBundle()}>Export…</button>{" "}<button id="btn-import" onClick={() => actions.importBundle()}>Import…</button></div>
                                    <p className="setting-help">Export any subset of scripts, data files, folders and settings.json to a zip laid out like the scripts folder; each tweak's settings and saved data (its data folder) only if you include them. Import such a zip (or a zipped scripts folder), picking which of its files to take, or a single .ts/.tsx/.js file.</p>
                                </div>
                            </div>
                        </section>
                        <Network />
                        <LocalHelper />
                        <Logging />
                        <Debugging />
                        <StorageMemory open={snap.settings} />
                        <About />
                    </div>
                </div>
            </div>
        </Overlay>
    );
}

function Appearance() {
    const snap = useSnapshot(settings);
    const theme = useControl<HTMLSelectElement>(snap.themePref, (el) => saveTheme(el.value as ThemePref));
    return (
        <section id="settings-sec-appearance" className="settings-section">
            <h3>Appearance</h3>
            <div className="setting" id="settings-theme-row">
                <label className="setting-label" htmlFor="settings-theme">Theme</label>
                <div className="setting-control">
                    <select id="settings-theme" ref={theme}>
                        <option value="system">System</option>
                        <option value="dark">Dark</option>
                        <option value="light">Light</option>
                    </select>
                    <p className="setting-help">System follows the OS. Applies to the Editor (Code view included) and the popup.</p>
                </div>
            </div>
        </section>
    );
}

const pathHelp = copyPathHint(hostOs(navigator.platform));

function SyncedFolder() {
    const snap = useSnapshot(settings);
    const { folder } = snap;
    const bar = useSnapshot(toolbar);
    const row = useRef<HTMLDivElement>(null);
    const path = useControl<HTMLInputElement>(snap.vscodePath, (el) => {
        el.value = cleanFolderPath(el.value);
        actions.setVscodePath(el.value);
    });
    // picking "custom" with no URL yet focuses the URL box once its row shows
    const focusUrl = useRef(false);
    const launch = useControl<HTMLSelectElement>(snap.launchMode, (el) => {
        focusUrl.current = el.value === "custom" && !url.current!.value.trim();
        actions.setLaunchMode(el.value as LaunchMode);
    });
    const url = useControl<HTMLInputElement>(snap.editorUrl, (el) => actions.setEditorUrl(el.value.trim()), "input");
    useEffect(() => {
        if (focusUrl.current && snap.launchMode === "custom") url.current!.focus();
        focusUrl.current = false;
    }, [snap.launchMode]);
    // just picked a folder whose path is missing: draw the eye to it
    useEffect(() => {
        const r = row.current!;
        if (!folder.flash || !folder.pathWarning) return;
        r.classList.remove("flash");
        void r.offsetWidth; // restart the animation
        r.classList.add("flash");
        void r.scrollIntoView({ block: "center", behavior: "smooth" });
        path.current!.focus({ preventScroll: true });
    }, [folder.flash]);
    useLayoutEffect(() => void row.current!.classList.toggle("needs-path", !!folder.pathWarning), [folder.pathWarning]);
    const label = folder.mode === "synced" ? "Change Folder…" : folder.mode === "reconnect" ? "Reconnect" : "Choose Folder…";
    return (
        <section id="settings-sec-folder" className="settings-section">
            <h3>Synced folder</h3>
            <div className="setting">
                <span className="setting-label">Folder</span>
                <div className="setting-control">
                    <div id="settings-folder-row" className="setting-inline">
                        {folder.syncing ? (
                            <>
                                <button id="btn-vscode" disabled>
                                    Sync In Progress
                                </button>{" "}
                                <button id="btn-folder-cancel" title="Stop this folder's first sync" disabled={folder.syncing === "cancelling"} onClick={() => actions.folderCancel()}>
                                    {folder.syncing === "cancelling" ? "Cancelling…" : "Cancel"}
                                </button>
                            </>
                        ) : (
                            <>
                                <button
                                    id="btn-vscode"
                                    disabled={!folder.supported}
                                    title={folder.supported ? undefined : "File System Access API unavailable (Firefox) — use Import/Export"}
                                    onClick={() => actions.folderButton()}
                                >
                                    {label}
                                </button>
                                {folder.mode !== "off" && (
                                    <>
                                        {" "}
                                        <button id="btn-folder-disconnect" title="Stop syncing this folder; its files stay" onClick={() => actions.folderDisconnect()}>
                                            Disconnect
                                        </button>
                                    </>
                                )}
                            </>
                        )}
                        {" "}
                        {folder.syncing ? (
                            <ProgressStatus id="folder-sync-progress" progress={bar.progress ?? { text: folder.syncing === "cancelling" ? "Cancelling…" : "Starting…", value: null }} />
                        ) : (
                            <span id="folder-state" className="muted">{folderStateText(folder)}</span>
                        )}
                    </div>
                    <p className="setting-help">Scripts are written there as .ts files; every edit, from either side, syncs instantly.</p>
                </div>
            </div>
            <div className="setting" id="settings-folder-path" ref={row}>
                <label className="setting-label" htmlFor="settings-vscode-path">Folder path</label>
                <div className="setting-control">
                    <input id="settings-vscode-path" ref={path} type="text" spellCheck={false} placeholder={pathHelp.example} title="Absolute path of the synced folder, for the Open in VS Code button" />
                    <p className="setting-help">Absolute path of that folder, used by the ↗ VS Code button — the browser can't read it, so paste it in. <span id="settings-vscode-path-hint">{pathHelp.hint}</span></p>
                    <p id="settings-vscode-path-warn" className="setting-warn" role="alert" hidden={!folder.pathWarning}>{folder.pathWarning}</p>
                </div>
            </div>
            <div className="setting">
                <label className="setting-label" htmlFor="settings-vscode-launch">Open button</label>
                <div className="setting-control">
                    <select id="settings-vscode-launch" ref={launch}>
                        <option value="vscode">VS Code</option>
                        <option value="vscode-insiders">VS Code Insiders</option>
                        <option value="custom">Custom editor (URL)</option>
                        <option value="off">Nothing — hide the button</option>
                    </select>
                    <p className="setting-help">What the ↗ button in the editor toolbar launches.</p>
                </div>
            </div>
            <div className="setting" id="settings-editor-url-row" hidden={snap.launchMode !== "custom"}>
                <label className="setting-label" htmlFor="settings-editor-url">Editor URL</label>
                <div className="setting-control">
                    <input id="settings-editor-url" ref={url} type="text" spellCheck={false} placeholder={"cursor://file{path}:{line}"} title={"URL the ↗ button opens: {path} = absolute file path, {line} = cursor line"} />
                    <p className="setting-help">
                        <code>{"{path}"}</code>
                        {" is the file's absolute path, "}
                        <code>{"{line}"}</code>
                        {" the cursor line. E.g. "}
                        <code>{"cursor://file{path}:{line}"}</code>
                        {", "}
                        <code>{"zed://file{path}:{line}"}</code>
                        {", "}
                        <code>{"idea://open?file={path}&line={line}"}</code>
                        {", "}
                        <code>{"subl://open?url=file://{path}&line={line}"}</code>
                        .
                    </p>
                </div>
            </div>
        </section>
    );
}

function LocalHelper() {
    const { helper } = useSnapshot(settings);
    const view = helper && helperView(helper as HelperReport);
    const [copied, flash] = useFlash();
    return (
        <section id="settings-sec-helper" className="settings-section">
            <h3>Local helper</h3>
            <div className="setting">
                <span className="setting-label">Status</span>
                <div className="setting-control">
                    <div id="process-row" className="setting-inline">
                        <span id="process-state">{view ? view.state : "…"}</span>
                        {" "}
                        <button id="btn-process-grant" hidden={!view?.grant} onClick={grantHelperPermission}>
                            Allow
                        </button>
                        {" "}
                        <button
                            id="btn-process-copy"
                            hidden={!view?.installCommand}
                            data-cmd={view?.installCommand ?? ""}
                            onClick={async () => {
                                await navigator.clipboard.writeText(view?.installCommand || "").catch(() => {});
                                flash("Copied ✓");
                            }}
                        >
                            {copied ?? "Copy install command"}
                        </button>
                        {" "}
                        <button id="btn-process-retry" hidden={view ? !view.retry : false} onClick={() => queryHelperStatus("processRetry")}>Retry</button>
                        {" "}
                        <button id="btn-process-trust" hidden={!view?.trust} onClick={() => chrome.runtime.sendMessage({ type: "processTrustCa" }, () => void chrome.runtime.lastError)}>Trust certificate</button>
                    </div>
                    <pre id="process-detail" className="setting-pre">{view?.detail ?? ""}</pre>
                    <p className="setting-help">Handlers using the <code>helper</code> strategy are intercepted by tangitweak-helper, a small local proxy — no debugger banner, every resource type, Chrome only. More robust than <code>page</code>, which only sees the page's own fetch/XHR calls. Your own proxy setting stays in effect for everything else.</p>
                </div>
            </div>
        </section>
    );
}

function Logging() {
    const log = useSnapshot(logState);
    const { statusBar } = useSnapshot(panel);
    const level = useControl<HTMLSelectElement>(log.level, (el) => {
        chrome.storage.local.set({ resLogLevel: el.value });
        logState.level = el.value;
    });
    const cap = useControl<HTMLInputElement>(String(log.cap), (el) => {
        const n = Math.max(100, Math.min(10000, Number(el.value) || 500));
        el.value = String(n);
        logState.cap = n;
        chrome.storage.local.set({ resLogCap: n });
    });
    const badge = useControl<HTMLInputElement>(statusBar, (el) => {
        panel.statusBar = el.checked;
        chrome.storage.local.set({ resLogBadge: el.checked });
    });
    return (
        <section id="settings-sec-logging" className="settings-section">
            <h3>Logging</h3>
            <div className="setting" id="settings-log-row">
                <label className="setting-label" htmlFor="settings-log-level">Default level</label>
                <div className="setting-control">
                    <select id="settings-log-level" ref={level}>
                        <option value="debug">Debug+</option>
                        <option value="info">Info+</option>
                        <option value="warn">Warn+</option>
                        <option value="error">Error only</option>
                    </select>
                    <p className="setting-help">Minimum level shown in the Log panel (its filter box narrows further).</p>
                </div>
            </div>
            <div className="setting">
                <label className="setting-label" htmlFor="settings-log-cap">Panel history</label>
                <div className="setting-control">
                    <div className="setting-inline"><input id="settings-log-cap" ref={cap} type="number" min="100" max="10000" step="100" title="Max log lines kept in the panel" />{" "}<span className="muted">entries</span></div>
                    <p className="setting-help">Log lines kept in the panel (100–10000).</p>
                </div>
            </div>
            <div className="setting">
                <span className="setting-label">Panel counts</span>
                <div className="setting-control">
                    <label className="setting-check"><input id="settings-log-badge" ref={badge} type="checkbox" /> Count current problems in the Problems view, errors/warnings in the Log view and observed/modified requests in the Network view, in the status bar</label>
                    <p className="setting-help">Problems counts follow the scripts — they drop as problems are fixed. Log and Network counts stay until the view is cleared. Network counts start once the Network view has been opened (that starts recording). Observed: a script handler ran on the request without changing it; modified: a handler changed it.</p>
                </div>
            </div>
        </section>
    );
}

function TweakData() {
    const { dataFolder } = useSnapshot(settings);
    const [error, setError] = useState("");
    const input = useControl<HTMLInputElement>(dataFolder, (el) => {
        const name = el.value.trim();
        void actions.setDataFolder(name).then((e) => {
            setError(e);
            if (e) el.value = settings.dataFolder;
        });
    });
    return (
        <section id="settings-sec-tweaks" className="settings-section">
            <h3>Tweak data</h3>
            <div className="setting">
                <label className="setting-label" htmlFor="settings-data-folder">Tweak data folder</label>
                <div className="setting-control">
                    <input id="settings-data-folder" ref={input} type="text" spellCheck={false} placeholder={DEFAULT_DATA_FOLDER} />
                    {error && <p id="settings-data-folder-error" className="setting-help error">{error}</p>}
                    <p className="setting-help">The folder inside each tweak that holds its settings (enable switch, changed params) and saved stores. It isn't code: builds, tests and exports leave it out. Renaming it renames it in every tweak.</p>
                </div>
            </div>
            <StoreCap />
        </section>
    );
}

/** settings that make TangiTweak easier to debug */
function Debugging() {
    const { monacoVerbose, debuggerOverlays } = useSnapshot(settings);
    const verbose = useControl<HTMLInputElement>(monacoVerbose, (el) => actions.setMonacoVerbose(el.checked));
    const debugSafe = useControl<HTMLInputElement>(debuggerOverlays, (el) => {
        settings.debuggerOverlays = el.checked;
        if (el.checked) chrome.storage.local.set({ [DEBUGGER_OVERLAYS_KEY]: true });
        else chrome.storage.local.remove(DEBUGGER_OVERLAYS_KEY);
    });
    return (
        <section id="settings-sec-debugging" className="settings-section">
            <h3>Debugging</h3>
            <div className="setting">
                <span className="setting-label">Overlays</span>
                <div className="setting-control">
                    <label className="setting-check"><input id="settings-debugger-overlays" ref={debugSafe} type="checkbox" /> Debugger-friendly overlays</label>
                    <p className="setting-help">
                        Lets debugger extensions like Playwriter attach to a tab without removing overlays and toast panes.
                        <br />
                        They draw in the page instead of in an extension frame.
                        <br />
                        The page can see keys you type into them.
                        <br />
                        On Chrome MV3 this needs user scripts on.
                    </p>
                </div>
            </div>
            <div className="setting">
                <span className="setting-label">Editor tracing</span>
                <div className="setting-control">
                    <label className="setting-check"><input id="settings-monaco-verbose" ref={verbose} type="checkbox" /> Verbose Monaco logging</label>
                    <p className="setting-help">Logs navigation, definition lookups and key/mouse triggers to the Log panel.</p>
                </div>
            </div>
        </section>
    );
}

/** development vs optimized, side by side: each row's example is a measured tweak (TangiRay, 389 package modules) */
const CODE_COMPARE: [string, string, string][] = [
    ["Package code pages load", "As written. TangiRay: 2.6 MB", "Minified, about half. TangiRay: 1.1 MB"],
    ["Your own code and libraries", "As written", "As written: error lines still match the Editor"],
    ["An error inside a package", "Readable: index.js:120 in render()", "Names kept, lines not: index.js:1:48213 in render()"],
    ["Stepping into a package in DevTools", "Readable source", "One long line: use DevTools' {} pretty-print"],
    ["Background work", "None", "Once per package version, in a worker, at most half a core. TangiRay: about 2 s"],
    ["After you edit a tweak", "Runs the edit at once", "Auto: back to development at once. Always optimized: new modules run as written until minified"],
    ["Disk", "Nothing extra", "The minified copies (TangiRay: 1.1 MB)"],
];

const MODE_NAMES: Record<BundleMode, string> = { auto: "Auto", dev: "Always development", optimized: "Always optimized" };

/** Optimized code: which code tweaks' onSite pages run (background/engine/bundleMode.ts) */
function OptimizedCode({ open }: { open: boolean }) {
    const b = useSnapshot(bundleView);
    const { scripts } = useSnapshot(explorer);
    useEffect(() => (open ? watchBundleModes() : undefined), [open]);
    const settings = b.settings;
    const now = Date.now();
    const names = new Map(scripts.map((s) => [s.id, s.meta.name]));
    const rows = Object.entries(b.statuses)
        .filter(([, st]) => st.modules > 0)
        .map(([id, st]) => ({ id, st, name: names.get(id) ?? id }))
        .sort((x, y) => x.name.localeCompare(y.name));
    return (
        <section id="settings-sec-code" className="settings-section">
            <h3>Optimized code</h3>
            {b.error && <p className="setting-help error">{b.error}</p>}
            <div className="setting">
                <label className="setting-label" htmlFor="settings-bundle-mode">onSite packages</label>
                <div className="setting-control">
                    <select
                        id="settings-bundle-mode"
                        value={settings?.mode ?? "auto"}
                        disabled={!settings}
                        onChange={(e) => settings && void saveBundleModes({ ...settings, mode: e.target.value as BundleMode })}
                    >
                        <option value="auto">Auto: optimize after 30 minutes without changes (recommended)</option>
                        <option value="dev">Always development</option>
                        <option value="optimized">Always optimized</option>
                    </select>
                    <p className="setting-help">
                        Optimized code is a tweak&apos;s npm packages minified, so pages load less code. Your own code and library scripts always run as written.
                        <br />
                        Auto keeps the code you&apos;re working on readable and optimizes a tweak once you leave it alone. Any edit takes it back to development at once.
                    </p>
                    <details className="setting-more">
                    <summary>Development vs optimized: pros and cons</summary>
                    <table className="storage-table bundle-compare" id="settings-bundle-compare">
                        <thead>
                            <tr><th /><th>Development</th><th>Optimized</th></tr>
                        </thead>
                        <tbody>
                            {CODE_COMPARE.map(([what, dev, opt]) => (
                                <tr key={what}><th scope="row">{what}</th><td>{dev}</td><td>{opt}</td></tr>
                            ))}
                        </tbody>
                    </table>
                    </details>
                </div>
            </div>
            <div className="setting">
                <span className="setting-label">Tweaks</span>
                <div className="setting-control">
                    {!rows.length ? (
                        <p className="muted">No enabled tweak&apos;s onSite code imports npm packages: there&apos;s nothing to optimize.</p>
                    ) : (
                        <table className="storage-table" id="settings-bundle-tweaks">
                            <thead>
                                <tr><th>Tweak</th><th>Runs</th><th className="num">Packages</th><th>Mode</th></tr>
                            </thead>
                            <tbody>
                                {rows.map(({ id, st, name }) => {
                                    const badge = bundleBadge(st, now)!;
                                    const own = settings?.tweaks?.[id] ?? "follow";
                                    return (
                                        <tr key={id} data-tweak={id}>
                                            <td>{name}</td>
                                            <td><span className="bundle-badge" data-state={badge.state} title={badge.title}>{badge.label}</span></td>
                                            <td className="num mono" title={`${st.modules} modules; ${st.done} minified or kept as written`}>
                                                {st.state === "optimized" ? `${formatBytes(st.devBytes)} → ${formatBytes(st.optimizedBytes)}` : formatBytes(st.devBytes)}
                                            </td>
                                            <td>
                                                <select
                                                    aria-label={`${name}: mode`}
                                                    value={own}
                                                    disabled={!settings}
                                                    onChange={(e) => settings && void saveBundleModes(withTweakMode(settings, id, e.target.value as "follow" | "dev" | "optimized"))}
                                                >
                                                    <option value="follow">{settings ? `Like the setting (${MODE_NAMES[settings.mode]})` : "Like the setting"}</option>
                                                    <option value="dev">Always development</option>
                                                    <option value="optimized">Always optimized</option>
                                                </select>
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    )}
                </div>
            </div>
        </section>
    );
}

const CORNER_NAMES: Record<string, string> = {
    "top-left": "Top left",
    "top-center": "Top center",
    "top-right": "Top right",
    "bottom-left": "Bottom left",
    "bottom-center": "Bottom center",
    "bottom-right": "Bottom right",
};

/** Toasts and schedules: the user's say over every tweak's toasts and polling. */
function Toasts({ open }: { open: boolean }) {
    const [prefs, setPrefs] = useState<ToastPrefs | null>(null);
    const [paused, setPaused] = useState(false);
    const [error, setError] = useState("");
    useEffect(() => {
        if (!open) return;
        toastsApi.prefs().then(setPrefs, (e) => setError(String(e?.message ?? e)));
        toastsApi.pausedAll().then(setPaused, () => {});
    }, [open]);
    const patch = (p: ToastPrefsPatch): void =>
        void toastsApi.setPrefs(p).then(
            (next) => (setPrefs(next), setError("")),
            (e) => setError(String(e?.message ?? e))
        );
    const pauseAll = (on: boolean): void =>
        void toastsApi.pauseAll(on).then(
            () => setPaused(on),
            (e) => setError(String(e?.message ?? e))
        );
    const p = prefs ?? {};
    const sites = Object.keys(p.sites ?? {}).length;
    const check = (id: string, key: "muteAll" | "sameLook" | "titleFlash" | "iconDot" | "flashWindow", on: boolean, label: string) => (
        <label className="setting-check">
            <input id={id} type="checkbox" checked={on} disabled={!prefs} onChange={(e) => patch({ [key]: e.target.checked })} /> {label}
        </label>
    );
    return (
        <section id="settings-sec-toasts" className="settings-section">
            <h3>Toasts</h3>
            {error && <p className="setting-help error">{error}</p>}
            <div className="setting">
                <span className="setting-label">Toasts</span>
                <div className="setting-control">
                    {check("settings-toasts-mute", "muteAll", !!p.muteAll, "Mute all toasts")}
                    {check("settings-toasts-same-look", "sameLook", !!p.sameLook, "Use the same look for all toasts")}
                    <p className="setting-help">Muted toasts aren't shown; the popup still lists them. The same look keeps each tweak's accent color only. To mute one tweak, use the bell in the popup.</p>
                </div>
            </div>
            <div className="setting">
                <label className="setting-label" htmlFor="settings-toasts-corner">Corner</label>
                <div className="setting-control">
                    <select id="settings-toasts-corner" value={p.corner ?? ""} disabled={!prefs} onChange={(e) => patch({ corner: (e.target.value || null) as ToastPrefs["corner"] | null })}>
                        <option value="">Each tweak chooses</option>
                        {TOAST_POSITIONS.map((c) => (
                            <option key={c} value={c}>{CORNER_NAMES[c]}</option>
                        ))}
                    </select>
                    {sites > 0 && (
                        <div className="setting-inline">
                            <button id="settings-toasts-forget-sites" onClick={() => patch({ sites: null })}>Forget dragged corners</button>{" "}
                            <span className="muted">{sites === 1 ? "1 site" : `${sites} sites`}</span>
                        </div>
                    )}
                    <p className="setting-help">Dragging toasts to another corner on a site keeps them there on that site.</p>
                </div>
            </div>
            <div className="setting">
                <span className="setting-label">While a toast waits</span>
                <div className="setting-control">
                    {check("settings-toasts-title-flash", "titleFlash", p.titleFlash !== false, "Flash the tab title")}
                    {check("settings-toasts-icon-dot", "iconDot", p.iconDot !== false, "Put a dot on the tab icon")}
                    {check("settings-toasts-flash-window", "flashWindow", !!p.flashWindow, "Flash the browser window when a tweak asks for it")}
                </div>
            </div>
            <div className="setting">
                <span className="setting-label">Schedules</span>
                <div className="setting-control">
                    <label className="setting-check">
                        <input id="settings-schedules-pause" type="checkbox" checked={paused} onChange={(e) => pauseAll(e.target.checked)} /> Pause all schedules
                    </label>
                    <p className="setting-help">No tweak.every runs until you turn this off. The Schedules view in the Editor pauses one at a time.</p>
                </div>
            </div>
        </section>
    );
}

function Network() {
    const { bodyCap, textTypes } = useSnapshot(settings);
    const cap = useControl<HTMLInputElement>(String(bodyCap), (el) => {
        const n = Math.max(BODY_CAP_MIN, Math.min(BODY_CAP_MAX, Math.round(Number(el.value)) || DEFAULT_BODY_CAP));
        el.value = String(n);
        settings.bodyCap = n;
        if (n === DEFAULT_BODY_CAP) chrome.storage.local.remove(BODY_CAP_KEY);
        else chrome.storage.local.set({ [BODY_CAP_KEY]: n });
    });
    const saveTypes = (list: string[]): void => {
        const isDefault = !list.length || list.join("\n") === DEFAULT_TEXT_TYPES.join("\n");
        settings.textTypes = isDefault ? [...DEFAULT_TEXT_TYPES] : list;
        if (isDefault) chrome.storage.local.remove(TEXT_TYPES_KEY);
        else chrome.storage.local.set({ [TEXT_TYPES_KEY]: list });
    };
    const types = useControl<HTMLTextAreaElement>(textTypes.join("\n"), (el) => {
        const list = el.value.split(/[\n,]/).map((t) => t.trim()).filter(Boolean);
        saveTypes(list);
        el.value = settings.textTypes.join("\n");
    });
    const custom = textTypes.join("\n") !== DEFAULT_TEXT_TYPES.join("\n");
    return (
        <section id="settings-sec-network" className="settings-section">
            <h3>Network</h3>
            <div className="setting">
                <label className="setting-label" htmlFor="settings-body-cap">Body capture</label>
                <div className="setting-control">
                    <div className="setting-inline"><input id="settings-body-cap" ref={cap} type="number" min="16" max="16384" step="64" title="Max kB of each body kept in the Network view" />{" "}<span className="muted">kB per body</span></div>
                    <p className="setting-help">How much of each request/response body the Network view keeps (16–16384 kB); longer bodies are cut. Applies to requests captured afterwards. Large values use more memory.</p>
                </div>
            </div>
            <div className="setting">
                <label className="setting-label" htmlFor="settings-text-types">Text body types</label>
                <div className="setting-control">
                    <textarea id="settings-text-types" ref={types} rows={4} spellCheck={false} title="One Content-Type glob per line" />
                    {custom && (
                        <div className="setting-inline">
                            <button id="settings-text-types-reset" onClick={() => saveTypes([])}>Reset to default</button>
                        </div>
                    )}
                    <p className="setting-help">
                        One Content-Type per line; <code>*</code> matches anything. Bodies of these types reach onResponseBody as text, others as bytes (only to handlers with <code>binary: true</code>). Example: add <code>application/sql</code> to read SQL files as text.
                    </p>
                </div>
            </div>
        </section>
    );
}

function StoreCap() {
    const { storeCap } = useSnapshot(settings);
    const cap = useControl<HTMLInputElement>(String(storeCap), (el) => {
        const n = Math.max(STORE_CAP_MIN, Math.min(STORE_CAP_MAX, Math.round(Number(el.value)) || DEFAULT_STORE_CAP));
        el.value = String(n);
        settings.storeCap = n;
        if (n === DEFAULT_STORE_CAP) chrome.storage.local.remove(STORE_CAP_KEY);
        else chrome.storage.local.set({ [STORE_CAP_KEY]: n });
    });
    const bytes = storeCap * 1024 * 1024;
    return (
        <div className="setting">
            <label className="setting-label" htmlFor="settings-store-cap">Store size limit</label>
            <div className="setting-control">
                <div className="setting-inline"><input id="settings-store-cap" ref={cap} type="number" min={STORE_CAP_MIN} max={STORE_CAP_MAX} step="1" title="Max MB of JSON in one tweak store" />{" "}<span className="muted">MB per store</span></div>
                <p className="setting-help">
                    How big one tweak.globalStore, tweak.tabStore or tweak.pageStore can grow ({STORE_CAP_MIN}–{STORE_CAP_MAX} MB); changes past it are refused. A store gets a warning at {formatBytes(bytes / 4)} and a red one at {formatBytes(storeAlertBytes(bytes))}. Every tab running the tweak keeps its own copy, so {storeCap} MB in 20 tabs can use {storeCap * 20} MB. tweak.siteStore stays at 1 MB.
                </p>
            </div>
        </div>
    );
}

type TweakSort = "total" | "name" | "code" | "files" | "stores" | "memory";

const STORAGE_OVERVIEW_TIPS = {
    local:
        "Local storage (chrome.storage.local)\n\n" +
        "Permanent disk storage saved inside your browser profile. Everything here survives browser restarts, extension reloads and computer reboots.\n\n" +
        "Includes: all your TangiTweak scripts and helper modules, data files (JSON, markdown, package.json, text assets), persistent tweak stores (global ctx.store), saved params, downloaded npm packages and TypeScript typings, folder sync bookkeeping and extension settings.\n\n" +
        "If '+ X log archive' appears below the number, that is your saved historical console log stored separately on disk in IndexedDB.",
    session:
        "Session storage (chrome.storage.session)\n\n" +
        "Fast temporary storage held in memory by the browser while it stays open. It is automatically wiped whenever you quit the browser or reload the extension.\n\n" +
        "Why there is a 10 MB limit: Chrome enforces a hard 10 MB cap for the entire extension's session storage. If it fills up, this temporary state can fail to save.\n\n" +
        "Includes: open page tracking, pending toasts, active site-rule state and recent script errors. Live store snapshots are kept in IndexedDB instead and don't count toward this limit.",
    buffers:
        "Background memory (background worker RAM)\n\n" +
        "Data held in JavaScript memory inside TangiTweak's background service worker. It resets whenever the background worker restarts or goes to sleep (except items backed up to local storage or IndexedDB snapshots).\n\n" +
        "Buffers (clearable):\n" +
        "• Live tweak stores (global, tab and page scopes) currently loaded in RAM\n" +
        "• Captured HTTP requests and bodies held for the Network panel\n" +
        "• Recent runtime console logs and internal debug trace lines\n\n" +
        "Caches (the engine's own working copies):\n" +
        "• Parsed scripts, onSite code, reload signatures, packages and the SDK; see 'Engine caches' below\n\n" +
        "Buffers are estimated from JSON size and caches from what they hold; actual V8 memory can be somewhat higher. Use 'Clear network' or 'Clear logs' to free buffers immediately.",
    heap:
        "JS heap (JavaScript engine memory)\n\n" +
        "Total live memory currently used by Chrome's V8 JavaScript engine for TangiTweak's running code and UI, measured via performance.memory.\n\n" +
        "• Editor: Memory used by this Editor window (Monaco code editor, TypeScript language checker, open tabs and UI state).\n" +
        "• BG (Background): Memory used by the extension's background service worker (tweak engine, stores, network buffer and folder sync).\n\n" +
        "Why this is larger than Background memory: JS heap covers everything running in JavaScript (the editor UI, parsed code, libraries and temporary objects waiting for garbage collection), not just your stored tweak data. It naturally rises and drops as Chrome cleans up unused objects.",
    origin:
        "Origin quota (browser disk estimate)\n\n" +
        "Total disk storage Chrome/Firefox reports for this extension's origin (including IndexedDB and browser caches) out of the total quota allowed by the browser, measured via navigator.storage.estimate(). Shown when per-process JS heap stats (performance.memory) are unavailable in this browser.",
} as const;

const STORAGE_GROUP_TIPS = {
    storage:
        "Persistent storage (on disk)\n\n" +
        "Everything TangiTweak saves permanently inside your browser profile (chrome.storage.local plus the IndexedDB log archive). Survives browser restarts and extension reloads. Grows as you add scripts, large data files, npm packages, persistent store data or saved logs.",
    session:
        "Session cache & state (temporary)\n\n" +
        "Temporary working data that keeps TangiTweak fast across Chrome's Manifest V3 background worker sleep/wake cycles. Cleared automatically when the browser closes or the extension reloads. Runtime state lives in chrome.storage.session, which Chrome caps at 10 MB; live store snapshots are kept in IndexedDB and don't count toward that cap.",
    memory:
        "Runtime memory buffers (in RAM)\n\n" +
        "Live data currently held in JavaScript memory inside the background service worker. Resets if the worker restarts. Can grow temporarily while capturing lots of network bodies, logging heavily or holding large live stores.",
    cache:
        "Engine caches (in RAM)\n\n" +
        "Working copies the background worker keeps so saving, compiling and reloading tweaks stay fast: parsed scripts, the onSite code it registers with Chrome, the last reload's change signatures, loaded npm packages and the SDK.\n\n" +
        "Sizes are estimates of what each cache holds. They reset when the background worker restarts. A row is highlighted past 10 MB.",
} as const;

const STORAGE_BUCKET_TIPS: Record<string, string> = {
    scripts:
        "Scripts & code (resScripts and switch overrides in resScriptEnabled)\n\n" +
        "Every TangiTweak script and helper module you have created or synced, including its source code, parsed metadata header (name, routes, permissions) and timestamps. Saved permanently on disk.",
    dataFiles:
        "Data files (resDataFiles in local storage)\n\n" +
        "All non-script files stored inside TangiTweak, such as package.json, JSON datasets, markdown notes, CSS or text files attached to your tweaks. Saved permanently on disk.",
    tweakStores:
        "Tweak stores & KV (IndexedDB: tangitweak-stores; resParams, resScriptLayers in local storage)\n\n" +
        "Persistent data written by your tweaks: saved global stores and tweak.storage keys, one record per key, plus saved tweak parameter overrides (ctx.params) and overlay/layer settings. Survives restarts; grows when tweaks store large objects or history.",
    packageModules:
        "Package cache (resPackageModules in local storage)\n\n" +
        "Downloaded JavaScript code for npm packages imported by your tweaks (for example from unpkg/esm). Shared across all tweaks so each package version is stored only once.\n\n" +
        "Safe to clean: 'Prune caches' removes any cached package no longer imported by any script.",
    packageTypings:
        "Package typings (resPackageTypings in local storage)\n\n" +
        "TypeScript .d.ts type-definition files downloaded for imported npm packages so the Editor can give autocomplete and type checking. Shared across tweaks and safely rebuildable.\n\n" +
        "Safe to clean: 'Prune caches' removes typings for packages no longer imported.",
    folderSync:
        "Folder sync state (local storage)\n\n" +
        "Small bookkeeping records used by Folder Sync to track which files were synced, their content hashes, folder layout and script list order (folderSyncKnown, folderSyncDataSigs, resFolders, resScriptOrder, resMetaVersion).",
    settings:
        "Settings, schedules & UI (local storage)\n\n" +
        "Your extension preferences (theme, editor options, network body capture cap, toast placement), scheduled tweak job definitions and run status, site rules and recent script error snapshots.",
    orphans:
        "Orphaned script storage (deleted scripts' saved stores and keys)\n\n" +
        "Saved store data left behind by scripts that were previously deleted. No existing tweak reads these keys anymore, so they only take up space.\n\n" +
        "Click 'Prune caches' to delete these leftovers safely without affecting active tweaks.",
    logArchive:
        "Saved log archive (IndexedDB: tangitweak-log)\n\n" +
        "Historical tweak console log lines written to disk in IndexedDB so you can still inspect past logs after the background worker or browser restarts.\n\n" +
        "Click 'Clear logs' to wipe this archive.",
    analyzeCache:
        "Compile analyze cache (resAnalyzeCache in local storage)\n\n" +
        "Cached results from parsing and analyzing your scripts so TangiTweak does not have to re-analyze unchanged scripts on extension reload or when the background worker wakes up.\n\n" +
        "Stored in chrome.storage.local and safely rebuildable. Click 'Prune caches' to clear it.",
    sessionStores:
        "Live store snapshots (IndexedDB: tangitweak-snapshots)\n\n" +
        "Copies of live ctx.store data (global, tab and page scopes) so it survives when Chrome suspends the background service worker.\n\n" +
        "Cleared automatically when the browser restarts or the extension reloads. Doesn't count toward Chrome's 10 MB session limit.",
    sessionOther:
        "Session runtime state (session storage)\n\n" +
        "Small temporary state tracking currently connected tabs and pages (ttPages), queued and displayed toasts (ttToastQueue, ttToastShown), tab badge counts and active dynamic site-rule state (ttRulesState).",
    liveStores:
        "Live stores in memory (RAM)\n\n" +
        "Active ctx.store objects (global, tab and page scopes) currently loaded in RAM inside the background worker so running tweaks can read and update them instantly.",
    network:
        "Network capture buffer (RAM)\n\n" +
        "Recent HTTP requests, headers and captured request/response bodies held in memory for the Editor's Network panel. Grows with browsing traffic and the 'Body capture' size limit in Network settings.\n\n" +
        "Click 'Clear network' to free this memory immediately.",
    logs:
        "Log & debug buffers (RAM)\n\n" +
        "Recent tweak console logs (ctx.log) and internal extension diagnostic trace lines kept in memory for the Logs view and diagnostics export.\n\n" +
        "Click 'Clear logs' to empty these buffers.",
    parseCache:
        "Parsed script ASTs (RAM)\n\n" +
        "Syntax trees of the last 256 scripts parsed, kept so unchanged code isn't parsed again.\n\n" +
        "Estimated at about 150 bytes per syntax node (measured in a heap snapshot) plus the converted code. Bounded by count, not size, so a few big scripts can make it large.",
    codeScanCache:
        "Code scan cache (RAM)\n\n" +
        "The last 512 scripts scanned, with comments and strings blanked out, kept so repeated import scans don't redo that work.",
    onSiteCode:
        "onSite code (RAM)\n\n" +
        "The page code of every enabled tweak that uses onSite (its own code plus the libraries and npm packages it imports), kept to register with Chrome.\n\n" +
        "Each package version a tweak imports is one unit, held once however many tweaks import the same parts of it.",
    minifiedCode:
        "Optimized package code (RAM)\n\n" +
        "The minified copies of package modules that optimized tweaks run (Settings → Optimized code). Each module version is minified once and also kept on disk, so a restart doesn't minify it again.\n\n" +
        "Example: a tweak whose packages are 2.6 MB as written holds about 1.1 MB here.",
    reloadSignatures:
        "Reload change signatures (RAM)\n\n" +
        "A snapshot of what the last reload pushed to Chrome, compared on the next reload to skip anything that didn't change. It names onSite code by hash, so it stays small however big that code is.",
    packagesInMemory:
        "Package code & typings (RAM)\n\n" +
        "npm packages and their type definitions loaded into the background worker for compiling and running tweaks. The same data shows under 'Package cache' and 'Package typings' in Persistent storage; this row is its copy in memory.",
    supportFiles:
        "SDK & built-in typings (RAM)\n\n" +
        "The TangiTweak SDK bundle and built-in type definitions, loaded when folder sync writes them to your project folder. 'not loaded' means folder sync hasn't needed them since the background worker started.",
};

const STORAGE_COLUMN_TIPS = {
    name:
        "TangiTweak bundle or standalone script.\n\n" +
        "A bundle groups an entry script together with its helper modules and folder data files so you can see the whole tweak's footprint in one row. Click any row to expand its detailed breakdown, or click this header to sort alphabetically.",
    code:
        "Code size (local storage)\n\n" +
        "Total size of all scripts and helper modules in this TangiTweak saved on disk in chrome.storage.local (source code plus metadata). Click to sort by code size.",
    files:
        "Data files size (local storage)\n\n" +
        "Total size of non-script files inside this TangiTweak's folder (such as package.json, JSON data, markdown or text assets) saved on disk in chrome.storage.local. Click to sort by file size.",
    stores:
        "Persistent stores size (local storage)\n\n" +
        "Data saved permanently on disk by this TangiTweak: global ctx.store values, saved parameter overrides (ctx.params) and overlay/layer settings. Survives browser restarts. Click to sort by persistent store size.",
    memory:
        "Runtime memory & store snapshots\n\n" +
        "Combined live footprint for this TangiTweak: its active ctx.store objects in background RAM plus their IndexedDB snapshots, kept for one browser session. Click to sort by memory usage.",
    total:
        "Direct total footprint\n\n" +
        "Sum of Code + Files + Stores + Mem for this TangiTweak.\n\n" +
        "Shared npm packages are intentionally excluded from this column so they are not double-counted across multiple tweaks; expand a row to see how much shared npm cache it references. Click to sort by total size.",
} as const;

const STORAGE_DETAIL_TIPS = {
    scripts:
        "Scripts in this TangiTweak (local storage)\n\n" +
        "Count and total size of the entry script and any helper modules belonging to this tweak, saved permanently in chrome.storage.local.",
    files:
        "Data files in this TangiTweak (local storage)\n\n" +
        "Count and total size of non-script files inside this tweak's folder (package.json, JSON, markdown, CSS, text), saved permanently in chrome.storage.local.",
    diskStores:
        "Disk stores, params & cache (IndexedDB and local storage)\n\n" +
        "Permanent data saved on disk for this tweak: saved global stores and tweak.storage keys (IndexedDB: tangitweak-stores), saved parameter overrides (resParams), overlay/layer settings (resScriptLayers) and its cached compile analysis (resAnalyzeCache). Survives browser restarts and extension reloads.",
    liveStores:
        "Live stores in RAM\n\n" +
        "Active ctx.store data currently loaded in background worker memory for this tweak, broken down by scope:\n" +
        "• global: shared across all tabs and saved to disk\n" +
        "• tab: lives as long as a specific browser tab is open\n" +
        "• page: lives for a single page load",
    session:
        "Store snapshots (IndexedDB)\n\n" +
        "Copies of this tweak's live stores so they survive worker sleep. Cleared when the browser restarts or the extension reloads.",
    sharedNpm:
        "Shared npm package cache (referenced, not added to Total)\n\n" +
        "Combined size of cached npm package code and TypeScript .d.ts typings used by this tweak's imports. Because multiple tweaks can share the same package version, it is counted once globally under Package cache / Package typings rather than added to each tweak's Total.",
} as const;

const ACTIVITY_COLUMN_TIPS = {
    name:
        "TangiTweak running in one or more open tabs.\n\n" +
        "Collected live on demand across open tabs (no background polling). Click a row to inspect CPU breakdown by work type, active handles and per-tab numbers.",
    recent:
        "CPU time in the last 60 seconds (rolling window)\n\n" +
        "Total synchronous JS time attributed to this tweak across all open tabs over the last minute. Highlights amber above 50 ms and red above 250 ms. Click to sort.",
    peak:
        "Peak single synchronous call\n\n" +
        "Longest single uninterrupted call recorded for this tweak. Calls over 50 ms can cause visible frame drops or input lag on the page. Click to sort.",
    total:
        "Total CPU time since the tab loaded\n\n" +
        "Cumulative synchronous JS time attributed to this tweak across currently open tabs since each frame loaded. Click to sort.",
    dom:
        "Injected DOM elements & CSS\n\n" +
        "Live DOM elements currently inside this tweak's ctx.mount containers across open tabs (plus injected ctx.style sheets when expanded). Click to sort.",
    handles:
        "Active page handles\n\n" +
        "Count of live timers (setTimeout/setInterval/rAF), MutationObservers, ctx.elements/ctx.mount watchers and ctx.patch hooks currently active across open tabs. High or climbing counts can indicate a leak. Click to sort.",
} as const;

const ACTIVITY_DETAIL_TIPS = {
    setup: "Time spent running the tweak's onPage/onSite setup and lifecycle callbacks.",
    dom: "Time spent syncing ctx.elements and ctx.mount selectors and callbacks.",
    patch: "Exclusive time spent inside ctx.patch wrappers (excluding time spent inside the page's original function).",
    timer: "Time spent inside setTimeout, setInterval and requestAnimationFrame callbacks (tracked for onPage scripts).",
    observer: "Time spent inside MutationObserver callbacks (tracked for onPage scripts).",
    mounts: "Live ctx.mount slots and total DOM elements inside them across open tabs.",
    styles: "Live ctx.style stylesheets and total CSS bytes across open tabs.",
    watchers: "Active ctx.elements/ctx.mount watchers and ctx.patch hooks currently attached.",
    timers: "Live setTimeout, setInterval, requestAnimationFrame and MutationObserver handles (tracked for onPage scripts).",
} as const;

type ActivitySort = "name" | "recent" | "peak" | "total" | "dom" | "handles";

function readPageHeap(): HeapUsage | null {
    const m = (performance as any)?.memory;
    if (!m || typeof m.usedJSHeapSize !== "number") return null;
    return { used: m.usedJSHeapSize, total: m.totalJSHeapSize, limit: m.jsHeapSizeLimit };
}

function queryStorageUsage(msg: { type: "getStorageUsage" } | { type: "cleanupStorage"; action: CleanupAction }): Promise<StorageUsageReport> {
    return new Promise((resolve, reject) => {
        chrome.runtime.sendMessage(msg, (res) => {
            if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
            if (!res || res.error) return reject(new Error(res?.error || "Could not read storage usage"));
            resolve(res.report as StorageUsageReport);
        });
    });
}

function queryPageMetrics(): Promise<PageMetricsReport> {
    return new Promise((resolve, reject) => {
        chrome.runtime.sendMessage({ type: "getPageMetrics" }, (res) => {
            if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
            if (!res || res.error) return reject(new Error(res?.error || "Could not collect page activity"));
            resolve(res.report as PageMetricsReport);
        });
    });
}

function StorageMemory({ open }: { open: boolean }) {
    const [report, setReport] = useState<StorageUsageReport | null>(null);
    const [activity, setActivity] = useState<PageMetricsReport | null>(null);
    const [uiHeap, setUiHeap] = useState<HeapUsage | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [error, setError] = useState("");
    const [tab, setTab] = useState<"global" | "tweaks" | "activity">("global");
    const capBytes = useSnapshot(settings).storeCap * 1024 * 1024;
    const [sort, setSort] = useState<TweakSort>("total");
    const [actSort, setActSort] = useState<ActivitySort>("recent");
    const [filter, setFilter] = useState("");
    const [expanded, setExpanded] = useState<string | null>(null);

    const refresh = () => {
        setBusy("refresh");
        setError("");
        void Promise.all([
            queryStorageUsage({ type: "getStorageUsage" }),
            queryPageMetrics().catch(() => null),
        ])
            .then(([r, act]) => {
                setReport(r);
                if (act) setActivity(act);
                setUiHeap(readPageHeap());
            })
            .catch((e) => setError(String(e?.message || e)))
            .finally(() => setBusy(null));
    };

    const runCleanup = (action: CleanupAction) => {
        setBusy(action);
        setError("");
        void queryStorageUsage({ type: "cleanupStorage", action })
            .then((r) => {
                setReport(r);
                setUiHeap(readPageHeap());
            })
            .catch((e) => setError(String(e?.message || e)))
            .finally(() => setBusy(null));
    };

    useEffect(() => {
        if (open) refresh();
    }, [open]);

    const s = report?.summary;
    const sessionPct = s && s.sessionQuota > 0 ? Math.min(100, (s.sessionBytes / s.sessionQuota) * 100) : 0;
    const sessionLevel = sessionPct >= 90 ? "err" : sessionPct >= 70 ? "warn" : "";

    /** a collapsible group; rows at 0 B are folded into an "N empty" note */
    const renderGroup = (title: string, groupTip: string, all: UsageBucket[], open = false) => {
        const total = all.reduce((n, i) => n + i.bytes, 0);
        const items = all.filter((i) => i.bytes > 0 || i.warn);
        const empty = all.length - items.length;
        const max = Math.max(1, ...items.map((i) => i.bytes));
        return (
            <details className="storage-group" key={title} open={open}>
                <summary className="storage-group-head">
                    <span className="storage-tip-label" title={groupTip}>{title}</span>
                    <span className="mono">{formatBytes(total)}</span>
                </summary>
                {items.map((item) => {
                    const pct = item.bytes > 0 ? Math.max(2, Math.round((item.bytes / max) * 100)) : 0;
                    const tip = STORAGE_BUCKET_TIPS[item.id] ?? item.label;
                    return (
                        <div className={`storage-row${item.warn ? " warn" : ""}`} key={item.id}>
                            <span className="storage-row-name"><span className="storage-tip-label" title={tip}>{item.label}</span></span>
                            <span className="storage-row-detail muted">{item.detail}</span>
                            <span className="storage-bar-track" aria-hidden="true">
                                <span className={`storage-bar-fill${item.warn ? " warn" : ""}`} style={{ width: `${pct}%` }} />
                            </span>
                            <span className="storage-row-size mono">{formatBytes(item.bytes)}</span>
                        </div>
                    );
                })}
                {empty > 0 && <p className="storage-empty muted">{empty} empty</p>}
            </details>
        );
    };

    const q = filter.trim().toLowerCase();
    const tweaks = (report?.tweaks ?? [])
        .filter((t) => !q || t.name.toLowerCase().includes(q))
        .slice()
        .sort((a, b) => {
            if (sort === "name") return a.name.localeCompare(b.name);
            const val = (t: TweakUsage) =>
                sort === "code" ? t.codeBytes : sort === "files" ? t.filesBytes : sort === "stores" ? t.storeDiskBytes : sort === "memory" ? t.storeMemBytes + t.sessionBytes : t.totalBytes;
            return val(b) - val(a) || a.name.localeCompare(b.name);
        });
    const maxTweak = Math.max(1, ...tweaks.map((t) => t.totalBytes));
    const actTweaks = (activity?.tweaks ?? [])
        .filter((t) => !q || t.name.toLowerCase().includes(q))
        .slice()
        .sort((a, b) => {
            if (actSort === "name") return a.name.localeCompare(b.name);
            const val = (t: TweakPageMetrics) =>
                actSort === "peak" ? t.peakMs : actSort === "total" ? t.totalMs : actSort === "dom" ? t.domNodes : actSort === "handles" ? t.activeHandles : t.recentMs;
            return val(b) - val(a) || b.totalMs - a.totalMs || a.name.localeCompare(b.name);
        });
    const maxActCpu = Math.max(1, ...actTweaks.map((t) => t.recentMs || t.totalMs));

    return (
        <section id="settings-sec-storage" className="settings-section">
            <div className="storage-head">
                <h3>Storage &amp; memory</h3>
                <button id="btn-storage-refresh" disabled={!!busy} title="Re-measure local storage, session storage, IndexedDB log archive, live background buffers and current JS heap usage right now." onClick={refresh}>{busy === "refresh" ? "Refreshing…" : "Refresh"}</button>
            </div>
            {error && <p className="setting-help error">{error}</p>}
            {!report && !error && <p className="muted">Measuring storage and memory…</p>}
            {report && s && (
                <>
                    <div className="storage-cards" id="storage-overview">
                        <div className="storage-card">
                            <span className="storage-card-label storage-tip-label" title={STORAGE_OVERVIEW_TIPS.local}>Local storage</span>
                            <span className="storage-card-val mono">{formatBytes(s.localBytes)}</span>
                            <span className="storage-card-sub muted">{s.idbBytes > 0 ? `+ ${formatBytes(s.idbBytes)} log archive` : "chrome.storage.local"}</span>
                        </div>
                        <div className="storage-card">
                            <span className="storage-card-label storage-tip-label" title={STORAGE_OVERVIEW_TIPS.session}>Session storage</span>
                            <span className="storage-card-val mono">{formatBytes(s.sessionBytes)}</span>
                            <span className="storage-meter" aria-hidden="true">
                                <span className={`storage-meter-fill ${sessionLevel}`} style={{ width: `${sessionPct}%` }} />
                            </span>
                            <span className="storage-card-sub muted">{Math.round(sessionPct)}% of {formatBytes(s.sessionQuota)} limit</span>
                        </div>
                        <div className="storage-card">
                            <span className="storage-card-label storage-tip-label" title={STORAGE_OVERVIEW_TIPS.buffers}>Background memory</span>
                            <span className="storage-card-val mono">{formatBytes(s.memoryBytes + s.cacheBytes)}</span>
                            <span className="storage-card-sub muted">{`${formatBytes(s.memoryBytes)} buffers · ${formatBytes(s.cacheBytes)} caches`}</span>
                        </div>
                        <div className="storage-card">
                            <span className="storage-card-label storage-tip-label" title={uiHeap || s.bgHeap ? STORAGE_OVERVIEW_TIPS.heap : STORAGE_OVERVIEW_TIPS.origin}>{uiHeap || s.bgHeap ? "JS heap" : "Origin quota"}</span>
                            <span className="storage-card-val mono">
                                {uiHeap || s.bgHeap ? formatBytes((uiHeap?.used ?? 0) + (s.bgHeap?.used ?? 0)) : s.originUsage !== null ? formatBytes(s.originUsage) : "—"}
                            </span>
                            <span className="storage-card-sub muted">
                                {uiHeap && s.bgHeap
                                    ? `Editor ${formatBytes(uiHeap.used)} · BG ${formatBytes(s.bgHeap.used)}`
                                    : uiHeap
                                      ? `Editor (${formatBytes(uiHeap.limit)} limit)`
                                      : s.bgHeap
                                        ? `Background (${formatBytes(s.bgHeap.limit)} limit)`
                                        : s.originQuota !== null
                                          ? `of ${formatBytes(s.originQuota)}`
                                          : "unavailable"}
                            </span>
                        </div>
                    </div>

                    <div className="storage-subbar">
                        <div className="storage-tabs" role="tablist" aria-label="Storage breakdown view">
                            <button role="tab" aria-selected={tab === "global"} className={tab === "global" ? "active" : undefined} title="Shows storage and memory broken down by system category across the whole extension (all tweaks combined plus shared npm caches, settings, logs and network)." onClick={() => setTab("global")}>
                                Global
                            </button>
                            <button role="tab" aria-selected={tab === "tweaks"} className={tab === "tweaks" ? "active" : undefined} title="Shows how much storage and memory each individual TangiTweak bundle is using so you can spot large code, data files, stores or runtime memory." onClick={() => setTab("tweaks")}>
                                Per TangiTweak ({report.tweaks.length})
                            </button>
                            <button role="tab" aria-selected={tab === "activity"} className={tab === "activity" ? "active" : undefined} title="Shows live per-TangiTweak CPU time, peak jank, injected DOM nodes and active timers/observers across currently open tabs." onClick={() => setTab("activity")}>
                                Page activity ({activity?.tweaks.length ?? 0})
                            </button>
                        </div>
                        {(tab === "tweaks" || tab === "activity") && (
                            <input
                                id="storage-tweak-filter"
                                className="storage-filter"
                                type="text"
                                value={filter}
                                onChange={(e) => setFilter(e.target.value)}
                                placeholder="Filter tweaks…"
                                aria-label="Filter tweaks"
                            />
                        )}
                    </div>

                    {tab === "global" ? (
                        <div className="storage-global">
                            {renderGroup("Persistent storage", STORAGE_GROUP_TIPS.storage, report.global.filter((g) => g.kind === "storage"), true)}
                            {renderGroup("Session cache & state", STORAGE_GROUP_TIPS.session, report.global.filter((g) => g.kind === "session"))}
                            {renderGroup("Runtime memory buffers", STORAGE_GROUP_TIPS.memory, report.global.filter((g) => g.kind === "memory"))}
                            {renderGroup("Engine caches (in RAM)", STORAGE_GROUP_TIPS.cache, report.global.filter((g) => g.kind === "cache"))}
                        </div>
                    ) : tab === "activity" ? (
                        <div className="storage-tweaks">
                            {!activity ? (
                                <p className="muted">Collecting live page activity…</p>
                            ) : !actTweaks.length ? (
                                <p className="muted">
                                    {activity.tweaks.length
                                        ? "No tweaks match that filter."
                                        : `No active page scripts reporting across ${activity.tabCount} open ${activity.tabCount === 1 ? "tab" : "tabs"}. Open or reload a tab running an onPage/onSite tweak, then click Refresh.`}
                                </p>
                            ) : (
                                <table className="storage-table">
                                    <thead>
                                        <tr>
                                            <th><button className={`storage-sort${actSort === "name" ? " active" : ""}`} title={ACTIVITY_COLUMN_TIPS.name} onClick={() => setActSort("name")}>TangiTweak</button></th>
                                            <th className="num"><button className={`storage-sort${actSort === "recent" ? " active" : ""}`} title={ACTIVITY_COLUMN_TIPS.recent} onClick={() => setActSort("recent")}>60s CPU</button></th>
                                            <th className="num"><button className={`storage-sort${actSort === "peak" ? " active" : ""}`} title={ACTIVITY_COLUMN_TIPS.peak} onClick={() => setActSort("peak")}>Peak</button></th>
                                            <th className="num"><button className={`storage-sort${actSort === "total" ? " active" : ""}`} title={ACTIVITY_COLUMN_TIPS.total} onClick={() => setActSort("total")}>Total CPU</button></th>
                                            <th className="num"><button className={`storage-sort${actSort === "dom" ? " active" : ""}`} title={ACTIVITY_COLUMN_TIPS.dom} onClick={() => setActSort("dom")}>DOM</button></th>
                                            <th className="num"><button className={`storage-sort${actSort === "handles" ? " active" : ""}`} title={ACTIVITY_COLUMN_TIPS.handles} onClick={() => setActSort("handles")}>Handles</button></th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {actTweaks.map((t) => {
                                            const openRow = expanded === `act:${t.id}`;
                                            const barVal = t.recentMs || t.totalMs;
                                            const pct = barVal > 0 ? Math.max(2, Math.round((barVal / maxActCpu) * 100)) : 0;
                                            const cpuLevel = t.recentMs >= 250 ? " err" : t.recentMs >= 50 ? " warn" : "";
                                            const peakLevel = t.peakMs >= 100 ? " err" : t.peakMs >= 50 ? " warn" : "";
                                            const rowTip =
                                                `${t.name}\n\n` +
                                                `Running on ${t.tabCount} ${t.tabCount === 1 ? "tab" : "tabs"} (${t.frameCount} ${t.frameCount === 1 ? "frame" : "frames"}).\n` +
                                                `Last 60s CPU: ${formatMs(t.recentMs)} (${t.recentCalls} calls). Peak call: ${formatMs(t.peakMs)}.\n` +
                                                `Click to expand CPU breakdown and per-tab stats.`;
                                            return (
                                                <Fragment key={t.id}>
                                                    <tr className={`storage-tweak-row${openRow ? " open" : ""}`} onClick={() => setExpanded(openRow ? null : `act:${t.id}`)}>
                                                        <td className="storage-tweak-name">
                                                            <div className="storage-tweak-title">
                                                                <span className="storage-chev">{openRow ? "▾" : "▸"}</span>
                                                                <span className="storage-tweak-label" title={rowTip}>{t.name}</span>
                                                                <span className="storage-pill">{t.tabCount} {t.tabCount === 1 ? "tab" : "tabs"}</span>
                                                            </div>
                                                            <div className="storage-mini-bar" aria-hidden="true">
                                                                <span className={cpuLevel.trim() || undefined} style={{ width: `${pct}%` }} />
                                                            </div>
                                                        </td>
                                                        <td className={`num mono strong${cpuLevel}`}>{formatMs(t.recentMs)}</td>
                                                        <td className={`num mono${peakLevel}`}>{formatMs(t.peakMs)}</td>
                                                        <td className="num mono">{formatMs(t.totalMs)}</td>
                                                        <td className="num mono">{t.domNodes}</td>
                                                        <td className="num mono">{t.activeHandles}</td>
                                                    </tr>
                                                    {openRow && (
                                                        <tr className="storage-detail-row">
                                                            <td colSpan={6}>
                                                                <div className="storage-detail-grid">
                                                                    <span><span className="storage-tip-label" title={ACTIVITY_DETAIL_TIPS.setup}>Setup</span>: <strong>{formatMs(t.byKind.setup)}</strong> ({t.callsByKind.setup} calls)</span>
                                                                    <span><span className="storage-tip-label" title={ACTIVITY_DETAIL_TIPS.dom}>DOM / mounts</span>: <strong>{formatMs(t.byKind.dom)}</strong> ({t.callsByKind.dom} calls)</span>
                                                                    <span><span className="storage-tip-label" title={ACTIVITY_DETAIL_TIPS.patch}>ctx.patch</span>: <strong>{formatMs(t.byKind.patch)}</strong> ({t.callsByKind.patch} calls)</span>
                                                                    <span><span className="storage-tip-label" title={ACTIVITY_DETAIL_TIPS.timer}>Timers / rAF</span>: <strong>{formatMs(t.byKind.timer)}</strong> ({t.callsByKind.timer} calls)</span>
                                                                    <span><span className="storage-tip-label" title={ACTIVITY_DETAIL_TIPS.observer}>Observers</span>: <strong>{formatMs(t.byKind.observer)}</strong> ({t.callsByKind.observer} calls)</span>
                                                                    <span><span className="storage-tip-label" title={ACTIVITY_DETAIL_TIPS.mounts}>Mounts</span>: <strong>{t.mounts}</strong> ({t.domNodes} DOM nodes)</span>
                                                                    <span><span className="storage-tip-label" title={ACTIVITY_DETAIL_TIPS.styles}>Styles</span>: <strong>{t.styles}</strong> ({formatBytes(t.styleBytes)})</span>
                                                                    <span><span className="storage-tip-label" title={ACTIVITY_DETAIL_TIPS.watchers}>Watchers &amp; patches</span>: <strong>{t.watchers}</strong> watchers · <strong>{t.patches}</strong> patches</span>
                                                                    <span><span className="storage-tip-label" title={ACTIVITY_DETAIL_TIPS.timers}>Timers &amp; observers</span>: <strong>{t.timeouts + t.intervals + t.rafs}</strong> timers ({t.intervals} interval, {t.rafs} rAF) · <strong>{t.observers}</strong> observers</span>
                                                                </div>
                                                                {t.tabs.length > 0 && (
                                                                    <div className="storage-activity-tabs">
                                                                        {t.tabs.slice(0, 6).map((tb) => (
                                                                            <div className="storage-activity-tab" key={tb.tabId}>
                                                                                <span className="storage-activity-tab-title" title={tb.url || tb.title}>{tb.title}</span>
                                                                                <span className="mono muted">60s {formatMs(tb.recentMs)} · peak {formatMs(tb.peakMs)} · {tb.domNodes} DOM · {tb.activeHandles} handles</span>
                                                                            </div>
                                                                        ))}
                                                                    </div>
                                                                )}
                                                            </td>
                                                        </tr>
                                                    )}
                                                </Fragment>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            )}
                            <p className="setting-help">
                                Snapshot across {activity?.tabCount ?? 0} open {activity?.tabCount === 1 ? "tab" : "tabs"} ({activity?.frameCount ?? 0} {activity?.frameCount === 1 ? "frame" : "frames"}). Click Refresh to re-measure; nothing is polled in the background.
                            </p>
                        </div>
                    ) : (
                        <div className="storage-tweaks">
                            {!tweaks.length ? (
                                <p className="muted">{report.tweaks.length ? "No tweaks match that filter." : "No tweaks installed yet."}</p>
                            ) : (
                                <table className="storage-table">
                                    <thead>
                                        <tr>
                                            <th><button className={`storage-sort${sort === "name" ? " active" : ""}`} title={STORAGE_COLUMN_TIPS.name} onClick={() => setSort("name")}>TangiTweak</button></th>
                                            <th className="num"><button className={`storage-sort${sort === "code" ? " active" : ""}`} title={STORAGE_COLUMN_TIPS.code} onClick={() => setSort("code")}>Code</button></th>
                                            <th className="num"><button className={`storage-sort${sort === "files" ? " active" : ""}`} title={STORAGE_COLUMN_TIPS.files} onClick={() => setSort("files")}>Files</button></th>
                                            <th className="num"><button className={`storage-sort${sort === "stores" ? " active" : ""}`} title={STORAGE_COLUMN_TIPS.stores} onClick={() => setSort("stores")}>Stores</button></th>
                                            <th className="num"><button className={`storage-sort${sort === "memory" ? " active" : ""}`} title={STORAGE_COLUMN_TIPS.memory} onClick={() => setSort("memory")}>Mem</button></th>
                                            <th className="num"><button className={`storage-sort${sort === "total" ? " active" : ""}`} title={STORAGE_COLUMN_TIPS.total} onClick={() => setSort("total")}>Total</button></th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {tweaks.map((t) => {
                                            const mem = t.storeMemBytes + t.sessionBytes;
                                            const openRow = expanded === t.id;
                                            const pct = t.totalBytes > 0 ? Math.max(2, Math.round((t.totalBytes / maxTweak) * 100)) : 0;
                                            const storeSummary = [
                                                t.stores.global ? `${t.stores.global} global` : "",
                                                t.stores.tab ? `${t.stores.tab} tab` : "",
                                                t.stores.page ? `${t.stores.page} page` : "",
                                            ]
                                                .filter(Boolean)
                                                .join(", ");
                                            const rowTip =
                                                t.id === "__unbundled__"
                                                    ? "Unbundled data files\n\nLoose data files saved in chrome.storage.local that do not live inside any TangiTweak bundle folder. Click to see file count and size."
                                                    : `${t.name}${t.enabled ? "" : " (disabled)"}\n\n` +
                                                      `Includes ${t.scriptCount} ${t.scriptCount === 1 ? "script" : "scripts"} and ${t.fileCount} data ${t.fileCount === 1 ? "file" : "files"}. ` +
                                                      `Direct footprint is ${formatBytes(t.totalBytes)} (Code + Files + Disk stores + Runtime memory & session cache).` +
                                                      (t.sharedPackageCount ? ` Also references ${t.sharedPackageCount} shared npm ${t.sharedPackageCount === 1 ? "package" : "packages"} (${formatBytes(t.sharedPackageBytes)}, counted once under Global).` : "") +
                                                      "\n\nClick row to expand or collapse details.";
                                            const bigLevel = !t.bigStores?.length ? "" : t.bigStores[0].bytes >= storeAlertBytes(capBytes) ? " err" : " warn";
                                            return (
                                                <Fragment key={t.id}>
                                                    <tr className={`storage-tweak-row${openRow ? " open" : ""}${!t.enabled && t.id !== "__unbundled__" ? " off" : ""}`} onClick={() => setExpanded(openRow ? null : t.id)}>
                                                        <td className="storage-tweak-name">
                                                            <div className="storage-tweak-title">
                                                                <span className="storage-chev">{openRow ? "▾" : "▸"}</span>
                                                                <span className="storage-tweak-label" title={rowTip}>{t.name}</span>
                                                                {!t.enabled && t.id !== "__unbundled__" && <span className="storage-pill">off</span>}
                                                                {bigLevel && (
                                                                    <span className={`storage-pill${bigLevel}`} title={t.bigStores!.map((b) => storeSizeWarning(b.name, b.scope, b.bytes, capBytes)).join("\n\n")}>
                                                                        {bigLevel === " err" ? "store near limit" : t.bigStores!.length === 1 ? "large store" : "large stores"}
                                                                    </span>
                                                                )}
                                                            </div>
                                                            <div className="storage-mini-bar" aria-hidden="true">
                                                                <span style={{ width: `${pct}%` }} />
                                                            </div>
                                                        </td>
                                                        <td className="num mono">{formatBytes(t.codeBytes)}</td>
                                                        <td className="num mono">{formatBytes(t.filesBytes)}</td>
                                                        <td className="num mono">{formatBytes(t.storeDiskBytes)}</td>
                                                        <td className={`num mono${bigLevel}`}>{formatBytes(mem)}</td>
                                                        <td className="num mono strong">{formatBytes(t.totalBytes)}</td>
                                                    </tr>
                                                    {openRow && (
                                                        <tr className="storage-detail-row">
                                                            <td colSpan={6}>
                                                                <div className="storage-detail-grid">
                                                                    <span><span className="storage-tip-label" title={STORAGE_DETAIL_TIPS.scripts}>Scripts</span>: <strong>{t.scriptCount}</strong> ({formatBytes(t.codeBytes)})</span>
                                                                    <span><span className="storage-tip-label" title={STORAGE_DETAIL_TIPS.files}>Data files</span>: <strong>{t.fileCount}</strong> ({formatBytes(t.filesBytes)})</span>
                                                                    <span><span className="storage-tip-label" title={STORAGE_DETAIL_TIPS.diskStores}>Disk stores &amp; params</span>: <strong>{formatBytes(t.storeDiskBytes)}</strong></span>
                                                                    <span><span className="storage-tip-label" title={STORAGE_DETAIL_TIPS.liveStores}>Live stores</span>: <strong>{formatBytes(t.storeMemBytes)}</strong>{storeSummary ? ` (${storeSummary})` : ""}</span>
                                                                    <span><span className="storage-tip-label" title={STORAGE_DETAIL_TIPS.session}>Store snapshots</span>: <strong>{formatBytes(t.sessionBytes)}</strong></span>
                                                                    <span><span className="storage-tip-label" title={STORAGE_DETAIL_TIPS.sharedNpm}>Shared npm cache</span>: <strong>{formatBytes(t.sharedPackageBytes)}</strong>{t.sharedPackageCount ? ` (${t.sharedPackageCount} pkg, shared)` : ""}</span>
                                                                </div>
                                                                {t.bigStores?.map((b) => (
                                                                    <p key={`${b.scope}:${b.name}`} className={`storage-store-warning${b.bytes >= storeAlertBytes(capBytes) ? " err" : " warn"}`}>
                                                                        ⚠ {storeSizeWarning(b.name, b.scope, b.bytes, capBytes)}
                                                                    </p>
                                                                ))}
                                                            </td>
                                                        </tr>
                                                    )}
                                                </Fragment>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            )}
                        </div>
                    )}
                    <p className="setting-help">Hover an underlined label or column header for what it means{tab === "tweaks" ? "; click a tweak for its breakdown" : ""}.</p>
                    <div className="storage-free">
                        <span className="setting-label">Free up space</span>
                    <button id="btn-storage-prune" disabled={!!busy || !report} title="Safely clears rebuildable and leftover data without touching your tweaks or their active stores: removes the compile analyze cache, prunes cached npm packages and typings no longer imported by any script and deletes orphaned storage left behind by deleted scripts." onClick={() => runCleanup("caches")}>
                        {busy === "caches" ? "Pruning…" : "Prune caches"}
                    </button>
                    <button id="btn-storage-clear-logs" disabled={!!busy || !report?.counts.logLines} title="Empties the in-memory runtime log buffer, internal debug trace buffer and saved IndexedDB log archive. Your tweaks and settings are untouched." onClick={() => runCleanup("logs")}>
                        {busy === "logs" ? "Clearing…" : "Clear logs"}
                    </button>
                    <button id="btn-storage-clear-net" disabled={!!busy || !report?.counts.networkEntries} title="Clears all captured HTTP requests and bodies currently held in memory for the Editor's Network panel." onClick={() => runCleanup("network")}>
                        {busy === "network" ? "Clearing…" : "Clear network"}
                    </button>
                    </div>
                </>
            )}
        </section>
    );
}

function About() {
    const { about, diagnostics } = useSnapshot(settings);
    const [copied, flashCopy] = useFlash();
    const [reportCopied, flashReport] = useFlash();
    const copy = (text: string, flash: (t: string) => void) =>
        navigator.clipboard.writeText(text).then(
            () => flash("Copied ✓"),
            () => flash("Copy failed")
        );
    const { latest } = about;
    return (
        <section id="settings-sec-about" className="settings-section">
            <h3>About</h3>
            <dl id="about-info">
                {aboutInfo(about).map(([k, v]) => (
                    <Fragment key={k}>
                        <dt>{k}</dt>
                        <dd className={k === "Commit" || k === "Extension ID" ? "mono" : k === "Latest" && latest.url && latest.update ? "about-update" : undefined}>
                            {v}
                            {k === "Latest" && latest.url && (
                                <>
                                    {" · "}
                                    <a href={latest.url} target="_blank" rel="noopener">{latest.update ? "download" : "releases"}</a>
                                </>
                            )}
                        </dd>
                    </Fragment>
                ))}
            </dl>
            <div className="setting-inline">
                <button
                    id="btn-about-copy"
                    onClick={async () => {
                        if (!settings.about.rows.length) await refreshAbout();
                        await copy(aboutText(aboutInfo(settings.about)), flashCopy);
                    }}
                >
                    {copied ?? "Copy"}
                </button>
                {" "}
                <button
                    id="btn-about-help"
                    title="Sample scripts and keyboard shortcuts (the ? in the editor toolbar)"
                    onClick={() => {
                        dialogs.settings = false;
                        openHelp();
                    }}
                >
                    Help…
                </button>
                {" "}
                <button id="btn-diagnostics" disabled={diagnostics.busy} onClick={() => actions.runDiagnostics()}>Collect diagnostics…</button>
                {" "}
                <span id="diagnostics-state" className="muted" title={diagnostics.title || undefined}>{diagnostics.text}</span>
                {" "}
                <button id="btn-diagnostics-copy" hidden={!diagnostics.report} onClick={() => void copy(settings.diagnostics.report, flashReport)}>{reportCopied ?? "Copy report"}</button>
            </div>
            <p className="setting-help">Set Log level to debug and open the Network tab, reproduce the problem, then collect. Review before sharing — scripts, settings and URLs are included; cookies/authorization headers are redacted.</p>
        </section>
    );
}

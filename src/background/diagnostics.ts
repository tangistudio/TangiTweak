/**
 * Diagnostic report: one Markdown document with everything needed to
 * investigate a problem (environment, engine state, scripts, settings,
 * LOG, debug log, recorded network) — meant to be pasted into an issue or
 * fed to an LLM. Credentials in headers are redacted; bodies are capped.
 */
import { listScripts, loadAllParamValues } from "./engine/scriptStore";
import { listAllStores } from "./engine/stores";
import { allLogs, type LogEntry } from "./engine/logs";
import { getDebugBuffer, entryText, tagText, type DebugEntry, type LogTags } from "../shared/debugLog";
import { savedLines, type SavedLine } from "./logArchive";
import { isRecording, networkSnapshot } from "./network";
import { userScriptsSyncFailure } from "./userScripts";
import { getSettingsText } from "./settingsFile";
import { perf } from "./perfMonitor";
import { collectStorageUsage } from "./storageUsage";
import { collectPageMetrics } from "./pageMetricsCollector";
import { ensureDataFiles, type DataFile } from "./engine/dataFiles";
import { scriptRoles } from "../shared/tweakBundle";
import type { NetBody, NetEntry } from "../shared/netTypes";
import { routeLabel } from "../shared/route";
import { scriptFileName } from "../shared/scriptName";
import type { ProblemGroup } from "../ui/problems";
import { DIAG_SECTIONS, type DiagSection, type DiagnosticsInclude } from "../shared/diagnosticsSections";

const SECRET_HEADERS = /^(cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token)$/i;
const BODY_CAP = 4000;
const NET_CAP = 300;

export interface DiagnosticsExtra {
    /** collected by the UI page: other installed extensions (needs "management") */
    extensions?: { name: string; id: string; version: string; enabled: boolean; permissions?: string[] }[] | string;
    /** UI-side environment, e.g. the page's navigator */
    ui?: Record<string, unknown>;
    /** engine state the caller owns (process helper, folder sync…) */
    state?: Record<string, unknown>;
    /** the Editor's Problems view as shown (live type errors included) */
    problems?: ProblemGroup[];
    /** what the sender chose to put in the report (default: everything) */
    include?: DiagnosticsInclude;
}

/** the Problems view as text: per file, `severity line:col [kind] message` */
export function problemsSection(groups: ProblemGroup[] | undefined): string[] {
    if (!Array.isArray(groups)) return [`## Problems`, "", `_not collected: open the Editor and collect from there_`];
    let errors = 0;
    let warnings = 0;
    const lines: string[] = [];
    for (const g of groups) {
        lines.push(g.label);
        for (const p of g.problems) {
            p.severity === "error" ? errors++ : warnings++;
            const at = p.line ? `${p.line}${p.column ? `:${p.column}` : ""}` : "-";
            lines.push(`  ${p.severity.padEnd(7)} ${at.padEnd(7)} [${p.kind}] ${p.message.replace(/\n/g, "\n            ")}`);
            if (p.context) lines.push(`            context: ${p.context}`);
        }
    }
    const title = `## Problems (${errors} error${errors === 1 ? "" : "s"}, ${warnings} warning${warnings === 1 ? "" : "s"})`;
    return lines.length ? [title, "", fence("text", lines.join("\n"))] : [title, "", "_none_"];
}

const iso = (t: number) => new Date(t).toISOString();

/** A report line's tags, the tweak named when the report may name it (`names`: the scripts in the report). */
type Named = (t: LogTags | undefined) => LogTags;
const namer =
    (names: Map<string, string>): Named =>
    (t) => {
        if (!t) return {};
        const name = t.tweakId && !t.tweak ? names.get(t.tweakId) : undefined;
        return name ? { ...t, tweak: name } : t;
    };

export const logLineTags = (l: LogEntry): LogTags => ({ ...(l.tabId >= 0 ? { tabId: l.tabId } : {}), ...(l.scriptId ? { tweakId: l.scriptId } : {}), ...(l.requestId ? { requestId: l.requestId } : {}), ...l.tags });

const lineText = (at: number, level: string, tags: LogTags, text: string) => {
    const t = tagText(tags);
    return `${iso(at)} ${level.toUpperCase().padEnd(5)} ${t ? `${t} ` : ""}${text}`;
};

interface Sliced {
    at: number;
    level: string;
    tags: LogTags;
}

const shortUrl = (u: string) => {
    try {
        const x = new URL(u);
        return x.host + (x.pathname.length > 40 ? x.pathname.slice(0, 40) + "…" : x.pathname);
    } catch {
        return u.slice(0, 60);
    }
};
const cell = (v: string) => v.replace(/\|/g, "\\|");
const upTo = (set: Set<string>, n: number) => [...set].slice(0, n).join(", ") + (set.size > n ? ` +${set.size - n}` : "");

/**
 * "By tab" and "By tweak": how many lines (and warnings, errors) each tab and
 * each tweak has in the Log and Debug log, when, and on which pages / with
 * which tweaks — where to look first. Grep the lines with `tab=N` or `tweak=…`.
 */
export function logSlices(rows: Sliced[]): string[] {
    type Acc = { n: number; warn: number; error: number; first: number; last: number; a: Set<string>; b: Set<string> };
    const add = (m: Map<string, Acc>, key: string, r: Sliced, a?: string, b?: string) => {
        const x = m.get(key) ?? { n: 0, warn: 0, error: 0, first: r.at, last: r.at, a: new Set(), b: new Set() };
        x.n++;
        if (r.level === "warn") x.warn++;
        if (r.level === "error") x.error++;
        x.first = Math.min(x.first, r.at);
        x.last = Math.max(x.last, r.at);
        if (a) x.a.add(a);
        if (b) x.b.add(b);
        m.set(key, x);
    };
    const tabs = new Map<string, Acc>();
    const tweaks = new Map<string, Acc>();
    for (const r of rows) {
        const tweak = r.tags.tweak ?? r.tags.tweakId;
        if (r.tags.tabId !== undefined) add(tabs, String(r.tags.tabId), r, r.tags.url && shortUrl(r.tags.url), tweak);
        if (tweak) add(tweaks, tweak, r, r.tags.tabId !== undefined ? String(r.tags.tabId) : undefined);
    }
    const time = (t: number) => iso(t).slice(11, 23);
    const order = (m: Map<string, Acc>) => [...m].sort((x, y) => y[1].error - x[1].error || y[1].warn - x[1].warn || y[1].n - x[1].n);
    const out: string[] = [];
    out.push(`## Log by tab (${tabs.size})`, "");
    if (tabs.size) {
        out.push("| tab | lines | warn | error | first | last | pages | tweaks |", "|---|---|---|---|---|---|---|---|");
        for (const [k, x] of order(tabs)) out.push(`| ${k} | ${x.n} | ${x.warn} | ${x.error} | ${time(x.first)} | ${time(x.last)} | ${cell(upTo(x.a, 3))} | ${cell(upTo(x.b, 5))} |`);
    } else out.push("(no lines name a tab)");
    out.push("", `## Log by tweak (${tweaks.size})`, "");
    if (tweaks.size) {
        out.push("| tweak | lines | warn | error | first | last | tabs |", "|---|---|---|---|---|---|---|");
        for (const [k, x] of order(tweaks)) out.push(`| ${cell(k)} | ${x.n} | ${x.warn} | ${x.error} | ${time(x.first)} | ${time(x.last)} | ${cell(upTo(x.a, 8))} |`);
    } else out.push("(no lines name a tweak)");
    out.push("");
    return out;
}

export const debugLine = (named: Named, d: DebugEntry) => lineText(d.at, d.level || "debug", named(d.tags), `[${d.src}] ${entryText(d)}`);
export const savedLine = (named: Named, l: SavedLine) => lineText(l.at, l.level, named(l.tags), l.text);

function fence(lang: string, text: string): string {
    const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
    const f = "`".repeat(longest + 1);
    return `${f}${lang}\n${text.replace(/\n$/, "")}\n${f}`;
}

export function redactHeaders(h?: [string, string][]): [string, string][] | undefined {
    return h?.map(([n, v]) => [n, SECRET_HEADERS.test(n) ? `[redacted, ${v.length} chars]` : v]);
}

function capBody(b?: NetBody): NetBody | undefined {
    if (!b || b.text.length <= BODY_CAP) return b;
    return { ...b, text: b.text.slice(0, BODY_CAP) + `\n…[cut at ${BODY_CAP} chars for the report]`, truncated: true };
}

export function redactEntry(e: NetEntry): NetEntry {
    return {
        ...e,
        requestHeaders: redactHeaders(e.requestHeaders),
        responseHeaders: redactHeaders(e.responseHeaders),
        requestBody: capBody(e.requestBody),
        responseBody: capBody(e.responseBody),
        originalResponseBody: capBody(e.originalResponseBody),
    };
}

async function environment(): Promise<Record<string, unknown>> {
    const manifest = chrome.runtime.getManifest();
    const env: Record<string, unknown> = {
        extension: { name: manifest.name, version: manifest.version_name ?? manifest.version, manifest_version: manifest.manifest_version, id: chrome.runtime.id, build: "mv3", commit: __COMMIT__, builtAt: __BUILD_TIME__ },
        firefox: typeof (globalThis as any).browser?.webRequest?.filterResponseData === "function",
        userAgent: navigator.userAgent,
        language: navigator.language,
    };
    try {
        env.platform = await new Promise((r) => chrome.runtime.getPlatformInfo((p) => r(p)));
    } catch {}
    try {
        const uad = (navigator as any).userAgentData;
        if (uad?.getHighEntropyValues) {
            env.userAgentData = await uad.getHighEntropyValues(["fullVersionList", "platformVersion", "architecture", "bitness", "model"]);
        }
    } catch {}
    try {
        const info = await (globalThis as any).browser?.runtime?.getBrowserInfo?.();
        if (info) env.browserInfo = info;
    } catch {}
    env.apis = {
        webRequestBlocking: __FIREFOX__ && !!chrome.webRequest?.onBeforeRequest,
        onActionIgnored: !__FIREFOX__ && !!(chrome.webRequest as any)?.onActionIgnored,
        debugger: !__FIREFOX__ && !!chrome.debugger,
        proxy: !!chrome.proxy,
        nativeMessaging: !!chrome.runtime.connectNative,
    };
    return env;
}

export async function collectDiagnostics(extra: DiagnosticsExtra = {}): Promise<string> {
    const now = Date.now();
    const has = (id: DiagSection) => !extra.include?.sections || extra.include.sections.includes(id);
    const [env, allScripts, params] = await Promise.all([has("environment") ? environment() : null, listScripts(), loadAllParamValues()]);
    const picked = extra.include?.scripts;
    const scripts = picked ? allScripts.filter((s) => picked.includes(s.id)) : allScripts;
    let settings = "";
    if (has("settings")) {
        try {
            settings = await getSettingsText();
        } catch (e: any) {
            settings = JSON.stringify({ error: `could not render settings.json: ${e?.message || e}` });
        }
    }
    const tabs: { id?: number; url?: string; title?: string }[] = !has("state")
        ? []
        : await new Promise((r) => {
              try {
                  chrome.tabs.query({}, (t) => r((t || []).map((x) => ({ id: x.id, url: x.url, title: x.title }))));
              } catch {
                  r([]);
              }
          });
    const logs = allLogs();
    const debug = getDebugBuffer();
    const saved = has("saved") ? await savedLines() : [];
    const net = has("network") ? networkSnapshot().slice(-NET_CAP).map(redactEntry) : [];
    const stores = has("stores") ? await listAllStores(scripts) : [];
    let perfSection: Record<string, unknown> | null = null;
    if (has("performance")) {
        const [storageRes, pageRes, dataFiles] = await Promise.all([
            collectStorageUsage().catch((e) => ({ error: String(e?.message || e) })),
            collectPageMetrics().catch((e) => ({ error: String(e?.message || e) })),
            picked ? ensureDataFiles().catch(() => [] as DataFile[]) : Promise.resolve([] as DataFile[]),
        ]);
        const allowedTweaks = picked
            ? (() => {
                  const roles = scriptRoles(allScripts, dataFiles);
                  const byName = new Map(allScripts.map((s) => [s.meta.name.toLowerCase(), s.id]));
                  const set = new Set<string>();
                  for (const id of picked) {
                      const r = roles.get(id);
                      const entryId = r?.role === "module" && r.entry ? byName.get(r.entry.toLowerCase()) : undefined;
                      set.add(entryId ?? id);
                  }
                  return set;
              })()
            : null;
        const storageOut =
            "error" in storageRes
                ? storageRes
                : {
                      summary: storageRes.summary,
                      global: storageRes.global.map((g) => ({ id: g.id, label: g.label, kind: g.kind, bytes: g.bytes, detail: g.detail, ...(g.count !== undefined ? { count: g.count } : {}) })),
                      counts: storageRes.counts,
                      tweaks: storageRes.tweaks
                          .filter((t) => !allowedTweaks || allowedTweaks.has(t.id))
                          .map((t) => ({
                              id: t.id,
                              name: t.name,
                              enabled: t.enabled,
                              totalBytes: t.totalBytes,
                              codeBytes: t.codeBytes,
                              filesBytes: t.filesBytes,
                              storeDiskBytes: t.storeDiskBytes,
                              storeMemBytes: t.storeMemBytes,
                              sessionBytes: t.sessionBytes,
                              stores: t.stores,
                          })),
                  };
        const pageOut =
            "error" in pageRes
                ? pageRes
                : {
                      tabCount: pageRes.tabCount,
                      frameCount: pageRes.frameCount,
                      tweaks: pageRes.tweaks
                          .filter((t) => !allowedTweaks || allowedTweaks.has(t.id))
                          .map((t) => ({
                              id: t.id,
                              name: t.name,
                              enabled: t.enabled,
                              tabCount: t.tabCount,
                              frameCount: t.frameCount,
                              worlds: t.worlds,
                              recentMs: t.recentMs,
                              recentCalls: t.recentCalls,
                              totalMs: t.totalMs,
                              totalCalls: t.totalCalls,
                              peakMs: t.peakMs,
                              byKind: t.byKind,
                              mounts: t.mounts,
                              domNodes: t.domNodes,
                              styles: t.styles,
                              styleBytes: t.styleBytes,
                              watchers: t.watchers,
                              patches: t.patches,
                              timeouts: t.timeouts,
                              intervals: t.intervals,
                              rafs: t.rafs,
                              observers: t.observers,
                              activeHandles: t.activeHandles,
                              ...(has("state")
                                  ? {
                                        tabs: t.tabs.slice(0, 10).map((tb) => ({
                                            tabId: tb.tabId,
                                            title: tb.title,
                                            url: tb.url,
                                            recentMs: tb.recentMs,
                                            totalMs: tb.totalMs,
                                            peakMs: tb.peakMs,
                                            domNodes: tb.domNodes,
                                            activeHandles: tb.activeHandles,
                                        })),
                                    }
                                  : {}),
                          })),
                  };
        perfSection = {
            backgroundPerf: perf.snapshot(),
            storageAndMemory: storageOut,
            pageActivity: pageOut,
        };
    }
    const left = [
        ...DIAG_SECTIONS.filter((x) => !has(x.id)).map((x) => x.label),
        ...(scripts.length < allScripts.length ? [`${allScripts.length - scripts.length} of ${allScripts.length} scripts`] : []),
    ];

    const out: string[] = [];
    out.push(`# TangiTweak diagnostic report`);
    out.push("");
    out.push(`Generated ${iso(now)}. Request headers like cookies/authorization are redacted; bodies are capped at ${BODY_CAP} chars. Review before sharing — scripts, settings and URLs are included as-is.`);
    if (left.length) {
        out.push("");
        out.push(`Left out by the sender: ${left.join(", ")}.`);
    }
    out.push("");
    out.push(`## Problem description (fill in)`);
    out.push("");
    out.push(`- What I did / which URL:`);
    out.push(`- What I expected:`);
    out.push(`- What happened instead:`);
    out.push(`- Strategy that works / doesn't:`);
    out.push("");
    out.push(`## Notes for the investigator`);
    out.push("");
    out.push(
        [
            "TangiTweak is a browser extension that runs user TypeScript scripts (`tweak.onRequest({ url, strategy }, fn)`, `tweak.onResponseBody({ url, strategy }, fn)`, …) to intercept requests.",
            "Interception strategies: `page` (page fetch/XHR patch), `debugger` (chrome.debugger), `extension` (MV2 blocking webRequest), `helper` (local helper proxy).",
            "Log lines start with what they are about: `tab=812 frame=0 doc=… tweak=\"Dark mode\" bundle=… op=reload#4 req=… url=…` (no `tab=`: background/global). `Log by tab` / `Log by tweak` count them: grep `tab=812` or `tweak=\"Dark mode\"` to follow one. Numbers come last as `key=value`. `[extension]` lines trace the extension strategy (onBeforeRequest → script decision → redirect/complete/FAILED/IGNORED).",
            "If a URL never appears in the Log view/debug log, the extension never saw that request. Debug-level lines are only produced when `logLevel: debug`.",
        ].join("\n")
    );
    out.push("");
    if (env) {
        out.push(`## Environment`);
        out.push("");
        out.push(fence("json", JSON.stringify({ ...env, ui: extra.ui }, null, 2)));
        out.push("");
    }
    if (has("extensions")) {
        out.push(`## Other installed extensions`);
        out.push("");
        if (Array.isArray(extra.extensions)) {
            out.push(fence("json", JSON.stringify(extra.extensions, null, 2)));
        } else {
            out.push(`_not collected: ${extra.extensions || "management permission not granted"}_`);
        }
        out.push("");
    }
    if (has("state")) {
        out.push(`## Engine state`);
        out.push("");
        const usFailure = userScriptsSyncFailure();
        out.push(fence("json", JSON.stringify({ ...extra.state, networkRecording: isRecording(), ...(usFailure ? { userScriptsSyncFailure: usFailure } : {}), openTabs: tabs }, null, 2)));
        out.push("");
    }
    if (perfSection) {
        out.push(`## Memory & performance`);
        out.push("");
        out.push(fence("json", JSON.stringify(perfSection, null, 2)));
        out.push("");
    }
    if (has("problems")) {
        out.push(...problemsSection(extra.problems));
        out.push("");
    }
    if (has("settings")) {
        out.push(`## settings.json`);
        out.push("");
        out.push(fence("json", settings));
        out.push("");
    }
    if (has("stores")) {
        out.push(`## Stores (${stores.length})`);
        out.push("");
        if (!stores.length) {
            out.push(`_none_`);
        } else {
            const items = stores.map((st) => {
                const raw = JSON.stringify(st.data, null, 2);
                return {
                    script: scriptFileName(st.scriptName),
                    store: st.name,
                    scope: st.scope,
                    ...(st.tabUrl ? { tabUrl: st.tabUrl } : st.tabTitle ? { tab: st.tabTitle } : {}),
                    persist: st.scope !== "global" ? false : st.persist ?? true,
                    rev: st.rev,
                    data: raw.length <= BODY_CAP ? st.data : raw.slice(0, BODY_CAP) + `…[cut at ${BODY_CAP} chars]`,
                };
            });
            out.push(fence("json", JSON.stringify(items, null, 2)));
        }
        out.push("");
    }
    if (scripts.length || !picked) {
        out.push(`## Scripts (${scripts.length}${picked ? ` of ${allScripts.length}` : ""})`);
        for (const s of scripts) {
            out.push("");
            out.push(`### ${s.meta.name}.ts — ${s.enabled ? "enabled" : "disabled"}`);
            out.push("");
            out.push(
                fence(
                    "json",
                    JSON.stringify({ id: s.id, active: s.meta.active, routes: (s.meta.routes || []).map((r) => ({ handler: routeLabel(r), ...r, kind: undefined, index: undefined })), error: s.error, params: params[s.id] || {}, updatedAt: iso(s.updatedAt) }, null, 2)
                )
            );
            out.push("");
            out.push(fence("ts", s.code));
        }
        out.push("");
    }
    // name only the tweaks whose code is in the report; the others stay ids
    const named = namer(new Map(scripts.map((s) => [s.id, s.meta.name])));
    if (has("log") || has("debug")) {
        out.push(...logSlices([...(has("log") ? logs.map((l) => ({ at: l.at, level: l.level, tags: named(logLineTags(l)) })) : []), ...(has("debug") ? debug.map((d) => ({ at: d.at, level: d.level || "debug", tags: named(d.tags) })) : [])]));
    }
    if (has("log")) {
        out.push(`## Log (${logs.length} lines)`);
        out.push("");
        out.push(fence("text", logs.map((l) => lineText(l.at, l.level, named(logLineTags(l)), l.message)).join("\n") || "(empty)"));
        out.push("");
    }
    if (has("debug")) {
        out.push(`## Debug log (${debug.length} entries)`);
        out.push("");
        out.push(fence("text", debug.map((d) => debugLine(named, d)).join("\n") || "(empty)"));
        out.push("");
    }
    if (has("saved")) {
        out.push(`## Saved log (${saved.length} lines from before the extension last restarted or the browser crashed)`);
        out.push("");
        out.push(fence("text", saved.map((l) => savedLine(named, l)).join("\n") || "(empty)"));
        out.push("");
    }
    if (has("network")) {
        out.push(`## Network (${net.length} requests${isRecording() ? "" : " — recording is OFF, only script-touched requests are kept: open the Editor's Network view, reproduce, then collect again for full detail"})`);
        out.push("");
        out.push(fence("json", net.length ? net.map((e) => JSON.stringify(e)).join("\n") : "(empty)"));
        out.push("");
    }
    return out.join("\n");
}

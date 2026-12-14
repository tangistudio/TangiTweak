/**
 * Chrome MV3: onPage code runs in a `chrome.userScripts`
 * USER_SCRIPT world — the only place an MV3 extension may run code from a
 * string. Each script with isolated onPage handlers is registered once
 * (`tt-iso-<scriptId>`, every frame, `document_start`): a one-line prelude
 * naming the script and its isolated routes, then the packaged runtime
 * (`isolated.js`, src/hook/isolated.ts) — inlined as code, not listed as a
 * `file`: Chrome injects an extension file once per document however many
 * registrations name it, so only one script's runtime would start. In a frame its routes match, the
 * runtime opens the L6 port (`tt-user-script`) and asks the owner for the
 * code (`iso.load`, overlayLinks.ts), so the source never sits in the
 * registration and a save reaches open pages as `iso.update`.
 *
 * Registered rather than `execute`d on the bridge's request: it works from
 * Chrome 120 (`execute` needs 135), injects at `document_start` without a
 * round trip through the service worker, and survives its restarts.
 *
 * The API needs the optional `userScripts` permission and the user's
 * "Allow User Scripts" switch (Developer mode before Chrome 138); without
 * them `chrome.userScripts` is missing or throws. Per-script worlds
 * (`worldId`) need Chrome 133 — before that every script shares the
 * default USER_SCRIPT world (each still in its own function scope), and
 * `configureWorld({ worldId })` would silently reconfigure the default
 * world, so the id is only passed where `getWorldConfigurations` exists.
 *
 * onSite code runs in the page's own world, so it comes the same way:
 * each script with onSite handlers is registered in the MAIN world
 * (`tt-main-<scriptId>`, every frame, `document_start`) as its units — the
 * script, the library scripts and package modules it imports, each a
 * function the hook picks up (shared/siteCode.ts). Here the code itself
 * is the registration (the MAIN world has no messaging to ask for it). A
 * save updates it for the documents that load next; an open page's hook
 * asks through its bridge for the units it lacks, and they are `execute`d
 * in that document ({@link runSiteUnits}, Chrome 135+), where the hook
 * runs them as a hot update.
 */
import type { SiteBundle } from "./engine/bundleMode";
import { routePatterns, type RouteMeta } from "../shared/route";
import { matchPatternsFor } from "../shared/matcher";
import type { UserScriptsStatus } from "../shared/userScriptsStatus";
import { logger } from "../shared/debugLog";
import { beginBusy } from "./engine/busy";
import { contentHash } from "../shared/folderSync";
import { siteScriptSig } from "../shared/siteCode";

export const USER_SCRIPT_PORT = "tt-user-script";
const ID_PREFIX = "tt-iso-";
const SITE_PREFIX = "tt-main-";
/** the runtime compiles the script with `new Function`; the page's CSP doesn't apply */
export const ISO_WORLD_CSP = "script-src 'self' 'unsafe-eval'; object-src 'self'";
const STATUS_TTL_MS = 2000;
const SITE_EXEC_CONCURRENCY = 4;
const SITE_EXEC_SLOT_MS = 3000;

/** a script with isolated onPage handlers */
export interface IsoScript {
    id: string;
    /** its onPage routes (the runtime only connects where one matches) */
    routes: RouteMeta[];
}

/** a script with onSite handlers: its units (shared/siteCode.ts scriptUnit / packageUnit), its own first */
export interface SiteScript {
    id: string;
    units: string[];
    /**
     * A short identity of each unit, in `units`' order (its {@link siteKey}s):
     * what `siteScriptSig` (shared/siteCode.ts) compares instead of the code. Without it the
     * units' code is hashed.
     */
    keys?: string[];
    /** its onSite routes (the registration injects only on their hosts) */
    routes: RouteMeta[];
    /** its development code's identity and package modules, for optimized code (engine/bundleMode.ts) */
    bundle?: SiteBundle;
}

let status: { value: UserScriptsStatus; at: number } | null = null;
let checking: Promise<UserScriptsStatus> | null = null;
const listeners: ((s: UserScriptsStatus) => void)[] = [];
let wanted: { iso: IsoScript[]; site: SiteScript[] } = { iso: [], site: [] };
/** the onSite scripts last asked for, whose units stay in memory: sized by Settings → Storage & memory */
export const wantedSite = (): readonly SiteScript[] => wanted.site;
let syncing: Promise<void> = Promise.resolve();
/** the sync waiting its turn: it reads `wanted` when it starts, so calls made meanwhile join it */
let queuedSync: Promise<void> | null = null;
/** in-memory mirror of what we registered/configured in this SW lifetime to avoid full getScripts()/configureWorld() IPC on every toggle */
const configuredWorlds = new Set<string>();
/** a registration of ours: its {@link regHash}, the world of an isolated one, and since when it's no longer wanted (see {@link IDLE_MS}) */
type Reg = { hash: string; worldId?: string; idleSince?: number };
/** our registrations by id (`tt-iso-…`, `tt-main-…`); null: ask Chrome */
let synced: Map<string, Reg> | null = null;
/**
 * How long a script no longer wanted (switched off, deleted) stays registered:
 * each register/update/unregister makes Chrome re-send every registered script
 * to every renderer, so switching it back on meanwhile costs no call, and the
 * switch-offs of a busy minute go in one. Its code still injects into new
 * frames, inert: the page's hook compiles only the onSite units its status
 * names, and the isolated runtime stops when the worker has no run for it.
 */
const IDLE_MS = 60_000;
/** the sync that removes the idle registrations */
let sweep: ReturnType<typeof setTimeout> | undefined;

/** the running sync's current step (its busy label), the slower steps so far, and how long it waited for the one before */
let syncStep = "";
let syncSteps: string[] = [];
/** numbers each sync for its log lines (op=userScripts#N) */
let syncSeq = 0;
const syncLog = () => logger("userScripts", { op: `userScripts#${syncSeq}` });
let syncQueuedMs = 0;

async function step<T>(name: string, work: () => Promise<T>): Promise<T> {
    syncStep = name;
    const t0 = Date.now();
    try {
        return await work();
    } finally {
        const ms = Date.now() - t0;
        if (ms >= 10) syncSteps.push(`${name} ${ms}`);
    }
}

/** ` (queued 2100, register 9520, isolated 3712 KB (648 on every page), onSite 9177 KB (3517 on every page))`; the next line starts over */
function stepNote(size: Record<"USER_SCRIPT" | "MAIN", { bytes: number; every: number }>): string {
    const kb = (n: number) => Math.round(n / 1024);
    const of = (name: string, s: { bytes: number; every: number }) => `${name} ${kb(s.bytes)} KB (${kb(s.every)} on every page)`;
    const parts = [...(syncQueuedMs >= 10 ? [`queued ${syncQueuedMs}`] : []), ...syncSteps, of("isolated", size.USER_SCRIPT), of("onSite", size.MAIN)];
    syncQueuedMs = 0;
    syncSteps = [];
    return ` (${parts.join(", ")})`;
}

function clearSyncCache(): void {
    configuredWorlds.clear();
    synced = null;
}

const api = (): any => {
    try {
        return (globalThis as any).chrome?.userScripts;
    } catch {
        // Chrome before 138 throws on access while Developer mode is off
        return undefined;
    }
};

/** can isolated code run? Re-checked at most every 2 s; a change notifies `onUserScriptsStatus` listeners */
export function userScriptsStatus(fresh = false): Promise<UserScriptsStatus> {
    if (!fresh && status && Date.now() - status.at < STATUS_TTL_MS) return Promise.resolve(status.value);
    if (checking) return checking;
    checking = (async (): Promise<UserScriptsStatus> => {
        let value: UserScriptsStatus;
        try {
            const granted = await chrome.permissions.contains({ permissions: ["userScripts"] as any });
            if (!granted) value = "no-permission";
            else {
                const us = api();
                // pass an impossible id filter so Chrome checks API availability without serializing all registered scripts
                value = us ? await us.getScripts({ ids: ["__tt_probe__"] }).then(() => "ok" as const, () => "off" as const) : "off";
            }
        } catch {
            value = "off";
        }
        const changed = status?.value !== value;
        const first = !status;
        status = { value, at: Date.now() };
        if (value !== "ok") clearSyncCache();
        if (changed && !first) for (const fn of listeners) fn(value);
        return value;
    })().finally(() => (checking = null));
    return checking;
}

/** the last known status (no check) */
export function lastUserScriptsStatus(): UserScriptsStatus | undefined {
    return status?.value;
}

/** run `fn` when the status changes (the user granted the permission, flipped the switch) */
export function onUserScriptsStatus(fn: (s: UserScriptsStatus) => void): void {
    listeners.push(fn);
}

const preludeFor = (s: IsoScript): string => `(globalThis.__ttIsoQ ||= []).push(${JSON.stringify({ s: s.id, routes: s.routes })});`;

/** the start of a registration's last, comment-only js entry that names its code's hash */
const SIG_PREFIX = "// tt-sig:";
const sigEntry = (sig: string) => ({ code: SIG_PREFIX + sig });
let runtimeHash: { source: string; hash: string } | null = null;
/** the hash of the isolated runtime's source, computed once per source */
const runtimeSig = (source: string): string => (runtimeHash?.source === source ? runtimeHash : (runtimeHash = { source, hash: contentHash(source) })).hash;

/**
 * A registration's code and where it injects (Chrome keeps `matches` in a
 * sorted set). Ours end with a {@link sigEntry} naming their code's hash, so
 * neither a sync nor reading Chrome's list after a restart hashes the code
 * (12 MB took ~100 ms a sync). One without it (registered by an older version)
 * hashes its code and so differs, and is updated once.
 */
const regHash = (r: { js?: { code?: string }[]; matches?: string[]; allFrames?: boolean }): string => {
    const js = r.js || [];
    const last = js[js.length - 1]?.code;
    const code = last?.startsWith(SIG_PREFIX) ? last : contentHash(js.map((j) => j.code ?? "").join("\0"));
    return `${code}\0${[...(r.matches || [])].sort().join(",")}${r.allFrames === false ? "\0top" : ""}`;
};

/** the hosts `routes` can run on, as match patterns: a registration injects (and is parsed) in every frame it matches */
const matchesFor = (routes: RouteMeta[], any?: string): string[] => matchPatternsFor(routes.flatMap((r) => routePatterns(r.url)), any);

/**
 * Whether a script's code goes into iframes: only when one of its onSite or
 * onPage routes says `frames: "all"`. Otherwise Chrome doesn't inject (and
 * parse) it in every ad, payment or captcha frame of the page.
 */
export const injectsInIframes = (routes: RouteMeta[]): boolean => routes.some((r) => r.kind === "onDocument" && r.frames === "all");

let runtime: Promise<string> | null = null;
/** the packaged runtime's source (read once) */
function runtimeSource(): Promise<string> {
    runtime ??= fetch(chrome.runtime.getURL("isolated.js")).then((r) => {
        if (!r.ok) throw new Error(`isolated.js: HTTP ${r.status}`);
        return r.text();
    });
    runtime.catch(() => (runtime = null));
    return runtime;
}

/**
 * Register exactly `scripts` (and configure their worlds) and `site`
 * (none: the last `site`);
 * does nothing while user scripts are off — `syncUserScripts()` again (no
 * argument) once they're on. Calls run one at a time; the ones made while a
 * sync waits its turn join it (toggling off, on, off during a slow register
 * is one more sync, not three).
 */
export function syncUserScripts(scripts?: IsoScript[], site?: SiteScript[]): Promise<void> {
    if (scripts) wanted = { iso: scripts, site: site ?? wanted.site };
    if (queuedSync) return queuedSync;
    clearTimeout(retryTimer);
    const queuedAt = Date.now();
    let started = false;
    const end = beginBusy(() => `userScripts:sync (${started ? syncStep : "queued"})`);
    syncing = queuedSync = syncing
        .then(() => {
            queuedSync = null;
            started = true;
            syncStep = "start";
            syncSeq++;
            syncSteps = [];
            syncQueuedMs = Date.now() - queuedAt;
            return doSync(wanted);
        })
        .then(
            () => {
                if (syncFailure) syncLog().info("user scripts: registered again after the failed sync");
                syncFailure = null;
                retryMs = 0;
            },
            (e: any) => {
                // what's registered isn't what's wanted: try again (the latest wanted) until it is, not only at the next change
                retryMs = Math.min(Math.max(retryMs * 2, 1000), 60_000);
                syncFailure = { step: syncStep, error: String(e?.message || e), at: Date.now(), retryAt: Date.now() + retryMs };
                syncLog().warn(`syncing user scripts failed at ${syncStep} — trying again in ${Math.round(retryMs / 1000)} s`, { error: e });
                clearTimeout(retryTimer);
                retryTimer = setTimeout(() => void syncUserScripts(), retryMs);
            }
        )
        .finally(end);
    return syncing;
}

let retryMs = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let syncFailure: { step: string; error: string; at: number; retryAt: number } | null = null;

/** the last sync's failure while it's being retried (null: what's registered is what's wanted, or a sync is on its way) */
export function userScriptsSyncFailure(): { step: string; error: string; at: number; retryAt: number } | null {
    return syncFailure;
}

/**
 * The default world ("") always: Chrome runs at most 10 user-script worlds in
 * one document and injects the scripts past them into the default world
 * (Chromium issue 331680187), where without messaging the runtime never
 * connects.
 */
async function ensureWorlds(us: any, perWorld: boolean, ids: string[]): Promise<void> {
    if (!ids.length) return;
    const missing = ["", ...(perWorld ? ids : [])].filter((id) => !configuredWorlds.has(id));
    await Promise.all(
        missing.map(async (id) => {
            await us.configureWorld({ ...(id ? { worldId: id } : {}), csp: ISO_WORLD_CSP, messaging: true });
            configuredWorlds.add(id);
        })
    );
}

async function doSync(next: typeof wanted, allowRetry = true): Promise<void> {
    const t0 = Date.now();
    const st = await step("status", () => userScriptsStatus(true));
    if (st !== "ok") return syncLog().debug(`user scripts: sync skipped, status ${st}`);
    const us = api();
    if (!us) return syncLog().debug("user scripts: sync skipped, chrome.userScripts is missing");
    const perWorld = typeof us.getWorldConfigurations === "function";
    const source = await step("runtime", runtimeSource);
    const fromCache = synced !== null;
    try {
        let have: Map<string, Reg>;
        let stale: string[] = [];
        if (fromCache) have = new Map(synced!);
        else {
            const registered = (await step("getScripts", () => us.getScripts())) as any[];
            // registrations under the ids of the extension's former name (Wiretrick) would run stale code
            stale = registered.filter((r) => /^wt-(iso|main)-/.test(r.id)).map((r) => r.id);
            have = new Map(registered.filter((r) => r.id.startsWith(ID_PREFIX) || r.id.startsWith(SITE_PREFIX)).map((r) => [r.id, { hash: regHash(r), worldId: r.worldId }]));
        }
        const regs: any[] = [
            ...next.iso.map((s) => {
                const prelude = preludeFor(s);
                return {
                    id: ID_PREFIX + s.id,
                    // <all_urls> (with file://) for an any-host route; the runtime still checks the frame's URL against the routes
                    matches: matchesFor(s.routes),
                    allFrames: injectsInIframes(s.routes),
                    runAt: "document_start",
                    world: "USER_SCRIPT",
                    ...(perWorld ? { worldId: s.id } : {}),
                    js: [{ code: `${prelude}\n${source}` }, sigEntry(`${contentHash(prelude)}+${runtimeSig(source)}`)],
                };
            }),
            // onSite code: for the documents that load from now on
            ...next.site.map((s) => ({
                id: SITE_PREFIX + s.id,
                matches: matchesFor(s.routes, "*://*/*"),
                allFrames: injectsInIframes(s.routes),
                runAt: "document_start",
                world: "MAIN",
                js: [...s.units.map((code) => ({ code })), sigEntry(siteScriptSig(s))],
            })),
        ];
        const add: any[] = [];
        const change: any[] = [];
        const nextSynced = new Map<string, Reg>();
        const size = { USER_SCRIPT: { bytes: 0, every: 0 }, MAIN: { bytes: 0, every: 0 } };
        for (const reg of regs) {
            const n = reg.js.reduce((sum: number, j: { code: string }) => sum + j.code.length, 0);
            size[reg.world as "MAIN"].bytes += n;
            if (reg.matches[0] === "<all_urls>" || reg.matches[0] === "*://*/*") size[reg.world as "MAIN"].every += n;
            const hash = regHash(reg);
            nextSynced.set(reg.id, { hash, worldId: reg.worldId });
            const old = have.get(reg.id);
            have.delete(reg.id);
            if (!old) add.push(reg);
            else if (old.hash !== hash || (reg.worldId !== undefined && old.worldId !== reg.worldId)) change.push(reg);
        }
        // `have`: no longer wanted. Kept while this worker knows since when (Chrome's list may be from long ago), all removed once the last went idle IDLE_MS ago
        const now = Date.now();
        const lastIdle = Math.max(0, ...[...have.values()].map((r) => r.idleSince ?? now));
        const idle = fromCache && have.size > 0 && now - lastIdle < IDLE_MS;
        if (idle) for (const [id, r] of have) nextSynced.set(id, { ...r, idleSince: r.idleSince ?? now });
        const gone = idle ? [] : [...have.keys()];
        const goneIso = gone.filter((id) => id.startsWith(ID_PREFIX));
        // worlds first: a registration may inject right away
        await step("worlds", () => ensureWorlds(us, perWorld, next.iso.map((s) => s.id)));
        // one call per kind, isolated and onSite together: each makes Chrome re-send every registered script to every renderer and rewrite its stored copy
        if (stale.length || gone.length) await step("unregister", () => us.unregister({ ids: [...stale, ...gone] }));
        if (perWorld && typeof us.resetWorldConfiguration === "function" && goneIso.length) {
            await step("resetWorld", async () => {
                for (const id of goneIso) {
                    const worldId = id.slice(ID_PREFIX.length);
                    configuredWorlds.delete(worldId);
                    await us.resetWorldConfiguration(worldId).catch(() => {});
                }
            });
        }
        if (change.length) await step("update", () => us.update(change));
        if (add.length) await step("register", () => us.register(add));
        synced = nextSynced;
        clearTimeout(sweep);
        sweep = idle ? setTimeout(() => void syncUserScripts(), lastIdle + IDLE_MS - now) : undefined;
        syncLog().debug(
            `user scripts: ${next.iso.length} isolated, ${next.site.length} onSite registered (${add.length} new, ${change.length} changed, ${gone.length} removed${idle ? `, ${have.size} idle, removed in ${Math.ceil((lastIdle + IDLE_MS - now) / 1000)} s` : ""})${perWorld ? "" : ", shared world"}${fromCache ? " [cached]" : ""} — ${Date.now() - t0} ms${stepNote(size)}`
        );
    } catch (e) {
        clearSyncCache();
        if (fromCache && allowRetry) {
            syncLog().debug(`user scripts: sync failed at ${syncStep}, retrying from Chrome's list`, { error: e as Error });
            return doSync(next, false);
        }
        throw e;
    }
}

/**
 * Runs `units` (onSite code, shared/siteCode.ts) in one document's own world:
 * its hook asked for code it lacks. Needs `userScripts.execute` (Chrome 135+);
 * without it nothing runs and the page needs a reload. Rejects when the
 * document is gone or can't be scripted.
 *
 * Not queued behind anything: `execute` settles only once the document ran
 * the code, which a page with an open dialog or a paused debugger does late.
 * The hook asks again while it waits: the same code for a document whose
 * run is still under way isn't run again.
 */
let siteExecActive = 0;
const siteExecWaiters: (() => void)[] = [];

async function withSiteExecSlot<T>(fn: () => Promise<T>, priority = false): Promise<T> {
    if (siteExecActive >= SITE_EXEC_CONCURRENCY) {
        await new Promise<void>((r) => (priority ? siteExecWaiters.unshift(r) : siteExecWaiters.push(r)));
    }
    siteExecActive++;
    let released = false;
    const release = () => {
        if (released) return;
        released = true;
        siteExecActive--;
        siteExecWaiters.shift()?.();
    };
    // a tab paused in DevTools or blocked on an alert dialog must not wedge other tabs' slots
    const timer = setTimeout(release, SITE_EXEC_SLOT_MS);
    try {
        return await fn();
    } finally {
        clearTimeout(timer);
        release();
    }
}

export async function runSiteUnits(target: { tabId: number; frameId: number; documentId?: string; url?: string }, units: string[], priority = false): Promise<void> {
    if (!units.length) return;
    const us = api();
    if (typeof us?.execute !== "function") return;
    const { tabId, frameId, documentId } = target;
    const docKey = documentId ? `${tabId}:d:${documentId}` : `${tabId}:f:${frameId}`;
    let active = running.get(docKey);
    const freshUnits: string[] = [];
    const addedHashes: string[] = [];
    for (const u of units) {
        const h = contentHash(u);
        if (active?.has(h)) continue;
        if (!active) {
            active = new Set();
            running.set(docKey, active);
        }
        active.add(h);
        addedHashes.push(h);
        freshUnits.push(u);
    }
    if (!freshUnits.length) return;
    const t0 = Date.now();
    let tExec = t0;
    try {
        await withSiteExecSlot(() => {
            tExec = Date.now();
            return us.execute({
                target: documentId ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [frameId] },
                world: "MAIN",
                injectImmediately: true,
                js: freshUnits.map((code) => ({ code })),
            });
        }, priority);
    } finally {
        const set = running.get(docKey);
        if (set) {
            for (const h of addedHashes) set.delete(h);
            if (set.size === 0) running.delete(docKey);
        }
        const dt = Date.now() - t0;
        if (dt >= 300)
            logger("userScripts", { tabId, frameId, documentId, url: target.url?.split("?")[0] }).debug(`onSite execute — ${dt} ms (wait ${tExec - t0} ms)`, { units: freshUnits.length });
    }
}
/**
 * Runs registered isolated onPage runtimes (`wanted.iso`) in a tab that was
 * already open when TangiTweak started or reloaded. Needs `userScripts.execute`
 * (Chrome 135+); each runtime checks its own routes before connecting.
 */
export async function runIsoScriptsInTab(tabId: number): Promise<void> {
    await syncing;
    if (!wanted.iso.length) return;
    if ((await userScriptsStatus()) !== "ok") return;
    const us = api();
    if (typeof us?.execute !== "function") return;
    const perWorld = typeof us.getWorldConfigurations === "function";
    const source = await runtimeSource();
    for (const s of wanted.iso) {
        try {
            await ensureWorlds(us, perWorld, [s.id]);
            await us.execute({
                target: injectsInIframes(s.routes) ? { tabId, allFrames: true } : { tabId, frameIds: [0] },
                world: "USER_SCRIPT",
                ...(perWorld ? { worldId: s.id } : {}),
                injectImmediately: true,
                js: [{ code: `${preludeFor(s)}\n${source}` }],
            });
        } catch (e: any) {
            logger("userScripts", { tabId, tweakId: s.id }).debug("isolated bootstrap failed", { error: e });
        }
    }
}

/** Bootstrap just the missing runtime in an already open document. Its launcher is idempotent. */
export async function startIsoInFrame(s: string, target: chrome.scripting.InjectionTarget): Promise<boolean> {
    await syncing;
    const script = wanted.iso.find((x) => x.id === s);
    if (!script) return true; // disabled again while waiting
    const us = api();
    if (!us?.execute || (await userScriptsStatus()) !== "ok") return false;
    const perWorld = typeof us.getWorldConfigurations === "function";
    await ensureWorlds(us, perWorld, [s]);
    await us.execute({ target, world: "USER_SCRIPT", ...(perWorld ? { worldId: s } : {}), injectImmediately: true, js: [{ code: `${preludeFor(script)}\n${await runtimeSource()}` }] });
    return true;
}

/** user-script worlds can draw toast panes in the page (Chrome 135+: `execute`) */
export function canRunPanes(): boolean {
    return typeof api()?.execute === "function";
}

/**
 * Runs pane.js (src/overlay/paneWorld.ts) in one document, in script `s`'s
 * user-script world: a toast pane drawn in the page ("Debugger-friendly
 * overlays"). `boot` tells it its nonce and the tag of its host element.
 */
export async function runPaneWorld(target: { tabId: number; frameId: number; documentId?: string }, s: string, boot: { nonce: string; token: string }): Promise<void> {
    if ((await userScriptsStatus()) !== "ok") throw new Error("user scripts are off");
    const us = api();
    if (typeof us?.execute !== "function") throw new Error("this browser can't run code in a page on demand");
    const perWorld = typeof us.getWorldConfigurations === "function";
    // the same world settings as the script's isolated code (syncUserScripts): eval, and a port back here
    await ensureWorlds(us, perWorld, [s]);
    const { tabId, frameId, documentId } = target;
    await us.execute({
        target: documentId ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [frameId] },
        world: "USER_SCRIPT",
        ...(perWorld ? { worldId: s } : {}),
        injectImmediately: true,
        js: [{ code: `globalThis.__ttPaneBoot=${JSON.stringify(boot)};` }, { file: "pane.js" }],
    });
}

/** onSite unit hashes currently running per document/frame (`docKey` → set of unit hashes) */
const running = new Map<string, Set<string>>();

/** tests: forget the cached status and registrations */
export function resetUserScripts(): void {
    status = null;
    checking = null;
    listeners.length = 0;
    wanted = { iso: [], site: [] };
    running.clear();
    siteExecActive = 0;
    siteExecWaiters.length = 0;
    syncing = Promise.resolve();
    queuedSync = null;
    clearTimeout(sweep);
    sweep = undefined;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    retryMs = 0;
    syncFailure = null;
    clearSyncCache();
    runtime = null;
}

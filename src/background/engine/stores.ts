/**
 * The background's `tweak.globalStore` owner and the link to it: scripts
 * compile in the sandbox, whose hub talks to the owner over the L1 link
 * (sandboxLink.ts: sandbox ⇄ offscreen document or iframe ⇄ here). The link
 * also serves the sandbox's `tweak.fetch`.
 */
import { Endpoint, type Json, type StorePersist, type WireRequest, type WireResponse } from "../../shared/wire";
import { sandboxLink, serveSandbox } from "../sandboxLink";
import { isTabScope, jsonBytes, tabScopeId } from "../../shared/storeOps";
import { DEFAULT_STORE_CAP, STORE_CAP_KEY, isStoreCap } from "../../shared/settingsJson";
import { StoreOwner } from "./storeOwner";
import { localGet } from "./dataFiles";
import * as snapshots from "./snapshots";
import { getScriptStoreWarnings, log, retainScriptStoreWarnings, setScriptStoreWarnings } from "./logs";
import { watchStoreSizes } from "./storeWarnings";
import { scriptStorageAll, scriptStorageKeys, scriptStorageSet, scriptStorageDelete, getScript, listScripts } from "./scriptStore";
import { backgroundFetch } from "./ttFetch";
import { ensureDataFiles } from "./dataFiles";
import { bundleOf, dataReader } from "../../shared/tweakBundle";
import { connectAllows, connectOf } from "../../shared/packageMetadata";
import { pages, pagesReady } from "./pages";
import { showToast } from "./toastCenter";
import { perf } from "../perfMonitor";

const ownerLog = (s: string, msg: string, level: "info" | "warn" | "error") => log(msg, { level, scriptId: s });

/** Settings storeCap (MB; invalid or absent: the default) */
function setStoreCap(mb: unknown): void {
    storeOwner.setMaxBytes((isStoreCap(mb) ? mb : DEFAULT_STORE_CAP) * 1024 * 1024);
}
/** stores load after it, so a write on waking is checked against the user's cap */
let storeCapRead: Promise<void> | undefined;
const readStoreCap = (): Promise<void> => (storeCapRead ??= localGet(STORE_CAP_KEY).then((d) => setStoreCap(d[STORE_CAP_KEY])));

export const storeOwner = new StoreOwner({
    // lambdas: scriptStore is part of an import cycle
    storageAll: (s) => scriptStorageAll(s),
    storageKeys: (s) => scriptStorageKeys(s),
    storageSet: (s, k, v) => scriptStorageSet(s, k, v, true),
    storageDelete: (s, k) => scriptStorageDelete(s, k),
    ...(typeof indexedDB !== "undefined" && (globalThis as any).chrome?.storage?.session
        ? {
              sessionGet: snapshots.get,
              sessionGetMany: snapshots.getMany,
              sessionSetMany: snapshots.setMany,
              sessionLogGet: snapshots.getPrefixed,
              sessionRemove: snapshots.remove,
          }
        : {}),
    log: ownerLog,
    onSessionWrite: (s, w) => void nameOf(s).then((name) => perf.sessionWrite(name, w)),
    pageAlive: (p) => pages.isAlive(p),
    ready: () => Promise.all([pagesReady, readStoreCap()]),
});
void readStoreCap();
globalThis.chrome?.storage?.local?.onChanged?.addListener((c) => {
    if (c[STORE_CAP_KEY]) setStoreCap(c[STORE_CAP_KEY].newValue);
});
// a page ended: its tweak.pageStore copies go; a tab closed: its tweak.tabStore copies go
pages.onEnd((key) => storeOwner.dropPage(key));
pages.onTabEnd((tabKey) => storeOwner.dropPage(tabKey));
watchStoreSizes({
    largeStores: (s, min) => storeOwner.largeStores(s, min),
    onChange: (fn) => storeOwner.onChange(fn),
    current: async () => (await getScriptStoreWarnings()).keys(),
    set: (s, w) => void setScriptStoreWarnings(s, w),
    log: (s, msg) => ownerLog(s, msg, "warn"),
    cap: () => storeOwner.maxBytes,
});

export interface InspectedStoreEntry {
    /** unique row key: `${scriptId}\0${name}` or `${scriptId}\0${name}\0${page}` */
    id: string;
    scriptId: string;
    scriptName: string;
    name: string;
    scope: "global" | "tab" | "page";
    page?: string;
    tabId?: number;
    tabTitle?: string;
    tabUrl?: string;
    rev: number;
    persist?: StorePersist;
    hasTemplate: boolean;
    bytes: number;
    data: Json;
}

async function queryTabsSafe(): Promise<Map<number, { title?: string; url?: string }>> {
    const out = new Map<number, { title?: string; url?: string }>();
    try {
        const tabs: chrome.tabs.Tab[] = await new Promise((resolve) => {
            if (!chrome?.tabs?.query) return resolve([]);
            chrome.tabs.query({}, (t) => (void chrome.runtime?.lastError, resolve(t || [])));
        });
        for (const t of tabs) if (t.id !== undefined) out.set(t.id, { title: t.title, url: t.url });
    } catch {}
    return out;
}

/** list every script's globalStore and active pageStore entries for the Stores panel and Diagnostics */
export async function listAllStores(providedScripts?: readonly { id: string; meta: { name: string } }[]): Promise<InspectedStoreEntry[]> {
    const scripts = providedScripts ?? (await listScripts());
    const [inspected, tabMap] = await Promise.all([storeOwner.inspect(scripts.map((s) => s.id)), queryTabsSafe()]);
    const rows: InspectedStoreEntry[] = [];
    const rank = { global: 0, tab: 1, page: 2 } as const;
    for (const s of scripts) {
        const entries = inspected[s.id] ?? [];
        entries.sort((a, b) => rank[a.scope] - rank[b.scope] || a.name.localeCompare(b.name) || (a.page ?? "").localeCompare(b.page ?? ""));
        for (const e of entries) {
            const tabId = e.page ? (isTabScope(e.page) ? tabScopeId(e.page) : pages.tabOf(e.page)) : undefined;
            const tab = tabId !== undefined && tabId >= 0 ? tabMap.get(tabId) : undefined;
            const isPreview = e.page?.startsWith("v") || e.page?.startsWith("tab:v");
            rows.push({
                id: e.page ? `${s.id}\u0000${e.name}\u0000${e.page}` : `${s.id}\u0000${e.name}`,
                scriptId: s.id,
                scriptName: s.meta.name,
                name: e.name,
                scope: e.scope,
                ...(e.page ? { page: e.page } : {}),
                ...(tabId !== undefined && tabId >= 0 ? { tabId } : {}),
                ...(isPreview ? { tabTitle: "Overlay Preview" } : tab?.title ? { tabTitle: tab.title } : {}),
                ...(tab?.url ? { tabUrl: tab.url } : {}),
                rev: e.rev,
                persist: e.persist,
                hasTemplate: e.hasTemplate,
                bytes: jsonBytes(e.data),
                data: e.data,
            });
        }
    }
    return rows;
}

/** a script's name for log lines (its id if it's gone) */
async function nameOf(scriptId: string): Promise<string> {
    return (await getScript(scriptId).catch(() => undefined))?.meta.name ?? scriptId;
}

/** Checks a background `tweak.fetch` before it goes out (schedules.ts: limits for `tweak.every` runs). */
type FetchGate = (scriptId: string, url: string) => Promise<void>;
let fetchGate: FetchGate | null = null;

/** Sets the check every background `tweak.fetch` passes first. */
export function setBackgroundFetchGate(fn: FetchGate | null): void {
    fetchGate = fn;
}

/** Runs the background fetch check before a script's background fetch. */
export function gateBackgroundFetch(scriptId: string, url: string): Promise<void> {
    return fetchGate ? fetchGate(scriptId, url) : Promise.resolve();
}

/**
 * The hosts a script's package.json lets it reach (`"tangitweak.connect"`),
 * or undefined when the script isn't in a package (a local Editor script).
 */
export async function connectOfScript(scriptId: string): Promise<string[] | undefined> {
    const script = await getScript(scriptId);
    if (!script) return [];
    const bundle = bundleOf(script.meta.name, dataReader(await ensureDataFiles()));
    return bundle ? connectOf(bundle.pkg) : undefined;
}

/** `tweak.fetch(..., { from: "background" })` for a script */
export async function fetchFor(scriptId: string, request: WireRequest, bypass: boolean): Promise<WireResponse> {
    await gateBackgroundFetch(scriptId, request.url);
    return backgroundFetch(request, { bypass, scriptId, scriptName: await nameOf(scriptId) });
}

/**
 * onPage code's `tweak.fetch`: only to the hosts its package.json's
 * `"tangitweak.connect"` lists (and their subdomains). onPage code runs in
 * the page's renderer, which a compromised page could take over, so the
 * background must not fetch anywhere it's asked from there.
 */
export async function pageFetchFor(scriptId: string, request: WireRequest, bypass: boolean): Promise<WireResponse> {
    const script = await getScript(scriptId);
    if (!script) throw new Error("tweak.fetch: this tweak is gone");
    const connect = connectOf(bundleOf(script.meta.name, dataReader(await ensureDataFiles()))?.pkg);
    if (!connectAllows(connect, request.url)) {
        let host = request.url;
        try {
            host = new URL(request.url).hostname;
        } catch {}
        throw new Error(`tweak.fetch in onPage code reaches only the hosts in package.json's "tangitweak.connect" (and their subdomains) — add "${host}" to it`);
    }
    return backgroundFetch(request, { bypass, scriptId, scriptName: script.meta.name });
}

/** Before scripts compile (reload): drop the stores of deleted scripts. The sandbox primes its own hub (store.init). */
export async function prepareStores(scriptIds: string[]): Promise<void> {
    storeOwner.retain(scriptIds);
    void retainScriptStoreWarnings(scriptIds);
}

// ---- the L1 link to the sandbox ----

/** a random id per background start: the sandbox re-syncs its stores when it changes */
export const SW_EPOCH = Math.random().toString(36).slice(2, 10);

const l1 = new Endpoint((msg) => sandboxLink().wire(msg));
storeOwner.attach(l1, { all: true });
l1.handle("fetch", (a, s) => {
    if (!s) throw new Error("fetch: no script");
    return fetchFor(s, a.request, !!a.bypass);
});
l1.handle("toast", (a, s) => {
    if (!s) throw new Error("toast: no script");
    return showToast({ s }, a?.spec);
});
serveSandbox({ wire: (msg) => l1.receive(msg) });

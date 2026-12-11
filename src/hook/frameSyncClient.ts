/**
 * Client-side controller for MAIN-world `hook.ts` ↔ background bundle
 * and `onSite` unit reconciliation.
 *
 * Keeps sequence ordering (`bundleSeq` / `appliedSeq`), confirmed unit keys
 * (`haveSiteKeys`), per-rev in-flight `siteUnits` dedupe, and the allow-list
 * of MAIN-world script IDs in one self-contained state machine.
 */
export interface BundleResponse {
    resp: any;
    url: string;
    seq: number;
}

export interface FrameSyncClientDeps {
    bridgeId: string;
    mainSource: string;
    isDead: () => boolean;
    getHref: () => string;
    safeSend: (msg: any, onResp?: (resp: any) => void) => void;
    guard: (fn: () => void) => void;
    postToPage: (msg: any) => void;
    onBundleApplied: (resp: any, hot: boolean) => void;
}

export interface FrameSyncClient {
    askBundle: (pushUnits?: boolean) => Promise<BundleResponse>;
    primeEarlyBundle: (injectHook: () => void) => void;
    handleStatusRequest: () => void;
    recordHaveUnits: (keys: unknown[]) => void;
    requestMissingUnits: (keys: unknown[]) => void;
    applyBundleUpdate: (onAfter?: () => void) => void;
    handlePageShow: () => void;
    handleVisible: () => void;
    hasPageScript: (id: string) => boolean;
    getBundleRev: () => string | undefined;
}

export function createFrameSyncClient(deps: FrameSyncClientDeps): FrameSyncClient {
    const { bridgeId, mainSource, isDead, getHref, safeSend, guard, postToPage, onBundleApplied } = deps;

    let bundleSeq = 0;
    let appliedSeq = 0;
    let statusRev: string | undefined;
    let statusUrl: string | undefined;
    let bundleRev: string | undefined;
    let unitAsks = 0;
    let pageScriptIds = new Set<string>();
    const knownBundleKeys = new Set<string>();
    const haveSiteKeys = new Set<string>();
    const siteUnitsInFlight = new Set<string>();
    let earlyBundle: Promise<BundleResponse> | null = null;

    function askBundle(pushUnits = false): Promise<BundleResponse> {
        const seq = ++bundleSeq;
        const url = getHref();
        const have = haveSiteKeys.size ? [...haveSiteKeys] : undefined;
        return new Promise((resolve) =>
            safeSend(
                { type: "getHookBundle", url, ...(pushUnits ? { pushUnits: true } : {}), ...(have ? { have } : {}) },
                (resp) => resolve({ resp, url, seq })
            )
        );
    }

    function noteBundle(resp: any, hot: boolean): void {
        if (!resp) return;
        bundleRev = resp.rev;
        pageScriptIds = new Set(((resp.domHandlers || []) as { scriptId: string }[]).map((h) => h.scriptId));
        onBundleApplied(resp, hot);
    }

    function postStatus(resp: any, hot: boolean, url: string = getHref()): void {
        const active = !!(resp && (resp.count > 0 || (resp.domHandlers || []).length));
        statusRev = resp?.rev;
        statusUrl = url;
        siteUnitsInFlight.clear();
        unitAsks = Math.min(unitAsks + 4, 8);
        const domHandlers = (resp && resp.domHandlers) || [];
        const libs = (resp && resp.libs) || [];
        if (knownBundleKeys.size > 5000) knownBundleKeys.clear();
        for (const h of domHandlers) if (typeof h?.fk === "string") knownBundleKeys.add(h.fk);
        for (const l of libs) if (typeof l?.fk === "string") knownBundleKeys.add(l.fk);
        postToPage({
            source: mainSource,
            kind: "status",
            bridgeId,
            active,
            routes: (resp && resp.routes) || [],
            textTypes: resp?.textTypes,
            domHandlers,
            libs,
            ...(typeof resp?.siteOff === "string" ? { siteOff: resp.siteOff } : {}),
            ...(resp?.siteNoExecute ? { siteNoExecute: true } : {}),
            ...(hot ? { hot: true } : {}),
        });
    }

    function applyResponse(resp: any, hot: boolean, url: string, seq: number, post = true): boolean {
        if (!resp || seq < appliedSeq) return false;
        appliedSeq = seq;
        noteBundle(resp, hot);
        if (post) postStatus(resp, hot, url);
        return true;
    }

    return {
        askBundle,

        primeEarlyBundle(injectHook: () => void) {
            const early = (earlyBundle = askBundle(false));
            injectHook();
            void early.then(({ resp, url, seq }) =>
                guard(() => {
                    if (earlyBundle !== early || isDead()) return;
                    earlyBundle = null;
                    applyResponse(resp, false, url, seq, true);
                })
            );
            // isolated handlers must not depend on the page hook asking for its status
            setTimeout(() => {
                if (isDead() || bundleRev !== undefined) return;
                const seq = ++bundleSeq;
                safeSend({ type: "getHookBundle", url: getHref() }, (resp: any) => {
                    applyResponse(resp, false, getHref(), seq, false);
                });
            }, 1500);
        },

        handleStatusRequest() {
            const bundle = earlyBundle ?? askBundle();
            earlyBundle = null;
            void bundle.then(({ resp, url, seq }) =>
                guard(() => {
                    applyResponse(resp, false, url, seq, true);
                })
            );
        },

        recordHaveUnits(keys: unknown[]) {
            for (const k of keys) {
                if (typeof k === "string" && knownBundleKeys.has(k) && haveSiteKeys.size < 5000) {
                    haveSiteKeys.add(k);
                }
            }
        },

        requestMissingUnits(keys: unknown[]) {
            if (unitAsks < 1) return;
            const reqSeq = bundleSeq;
            const reqRev = statusRev;
            const reqUrl = statusUrl || getHref();
            const wantedKeys = keys
                .filter((k: unknown): k is string => typeof k === "string" && k.length < 1000)
                .slice(0, 2000)
                .filter((k: string) => !siteUnitsInFlight.has(`${reqRev ?? ""}\0${k}`));
            if (!wantedKeys.length) return;
            unitAsks--;
            const flightTokens = wantedKeys.map((k: string) => `${reqRev ?? ""}\0${k}`);
            for (const tok of flightTokens) siteUnitsInFlight.add(tok);
            safeSend(
                { type: "siteUnits", url: reqUrl, rev: reqRev, keys: wantedKeys },
                (resp: any) => {
                    for (const tok of flightTokens) siteUnitsInFlight.delete(tok);
                    if (resp?.status === "refresh" && resp.bundle && reqSeq === bundleSeq && resp.bundle.rev !== statusRev) {
                        appliedSeq = ++bundleSeq;
                        noteBundle(resp.bundle, true);
                        postStatus(resp.bundle, true, reqUrl);
                    } else if (resp?.status === "reload" && reqSeq === bundleSeq) {
                        postToPage({ source: mainSource, kind: "units!", reason: "reload" });
                    }
                }
            );
        },

        applyBundleUpdate(onAfter?: () => void) {
            void askBundle(true).then(({ resp, url, seq }) =>
                guard(() => {
                    if (!applyResponse(resp, true, url, seq, true)) return;
                    onAfter?.();
                })
            );
        },

        handlePageShow() {
            const had = bundleRev;
            void askBundle(true).then(({ resp, url, seq }) =>
                guard(() => {
                    if (!resp || seq < appliedSeq) return;
                    appliedSeq = seq;
                    const changed = resp.rev !== had;
                    noteBundle(resp, changed);
                    if (changed) postStatus(resp, true, url);
                })
            );
        },

        handleVisible() {
            if (unitAsks < 4) unitAsks = 4;
            try {
                postToPage({ source: mainSource, kind: "visible" });
            } catch {}
        },

        hasPageScript(id: string) {
            return pageScriptIds.has(id);
        },

        getBundleRev() {
            return bundleRev;
        },
    };
}

/**
 * declarativeNetRequest for the fake browser: which of the extension's
 * session and dynamic rules apply to a request, and what they do, as Chrome
 * decides it.
 *
 * - conditions: `regexFilter` / `urlFilter` (case-insensitive unless
 *   `isUrlFilterCaseSensitive`), resource types (`main_frame` only when
 *   listed), methods, tab ids, request and initiator domains
 * - one deciding rule: the highest priority; at equal priority allow, then
 *   allowAllRequests, block, upgradeScheme, redirect
 * - `modifyHeaders` rules with a higher priority than the deciding allow,
 *   highest first: the first to set or remove a header owns it, appends add
 * - redirects: `url`, `extensionPath`, `regexSubstitution` (`\0`–`\9`),
 *   `transform`
 *
 * Not modeled: allowAllRequests carrying over to a frame's subresources,
 * `domainType`, response-header conditions.
 */

export type ResourceType = "main_frame" | "sub_frame" | "stylesheet" | "script" | "image" | "font" | "object" | "xmlhttprequest" | "ping" | "csp_report" | "media" | "websocket" | "other";

export interface DnrRequest {
    url: string;
    method: string;
    type: ResourceType;
    /** -1: not in a tab (the extension's own requests) */
    tabId: number;
    /** the page that made it (its origin), if any */
    initiator?: string;
}

export interface HeaderOp {
    header: string;
    operation: "set" | "remove" | "append";
    value?: string;
}

export interface DnrDecision {
    block?: boolean;
    redirect?: string;
    upgrade?: boolean;
    /** the rule that decided (block, redirect, allow…) */
    rule?: any;
    requestHeaders: HeaderOp[];
    responseHeaders: HeaderOp[];
    /** every rule that took part: the deciding one and the header rules */
    matched: any[];
}

const ORDER = ["allow", "allowAllRequests", "block", "upgradeScheme", "redirect"];

const regexes = new Map<string, RegExp>();
function regexOf(source: string, flags: string): RegExp {
    const key = flags + "/" + source;
    let re = regexes.get(key);
    if (!re) regexes.set(key, (re = new RegExp(source, flags)));
    return re;
}

/** `||example.com^/path*` and friends, as a regex */
function urlFilterRegex(filter: string, caseSensitive: boolean): RegExp {
    let f = filter;
    let start = "";
    let end = "";
    if (f.startsWith("||")) {
        start = "^[a-z][a-z0-9+.-]*:\\/\\/(?:[^\\/?#]*\\.)?";
        f = f.slice(2);
    } else if (f.startsWith("|")) {
        start = "^";
        f = f.slice(1);
    }
    if (f.endsWith("|")) {
        end = "$";
        f = f.slice(0, -1);
    }
    const body = f
        .split("")
        .map((c) => (c === "*" ? ".*" : c === "^" ? "(?:[^a-zA-Z0-9_\\-.%]|$)" : c.replace(/[.+?${}()|[\]\\/]/g, "\\$&")))
        .join("");
    return regexOf(start + body + end, caseSensitive ? "" : "i");
}

const hostOf = (url: string | undefined): string => {
    try {
        return url ? new URL(url).hostname : "";
    } catch {
        return "";
    }
};
const inDomains = (host: string, domains: string[]) => domains.some((d) => host === d || host.endsWith("." + d));

/** does `rule` apply to `req`? its regex match (for a substitution) when it does */
export function ruleMatches(rule: any, req: DnrRequest): RegExpExecArray | true | null {
    const c = rule.condition ?? {};
    let m: RegExpExecArray | null = null;
    const caseSensitive = c.isUrlFilterCaseSensitive === true;
    if (c.regexFilter) {
        m = regexOf(c.regexFilter, caseSensitive ? "" : "i").exec(req.url);
        if (!m) return null;
    } else if (c.urlFilter && !urlFilterRegex(c.urlFilter, caseSensitive).test(req.url)) return null;
    if (c.resourceTypes ? !c.resourceTypes.includes(req.type) : c.excludedResourceTypes ? c.excludedResourceTypes.includes(req.type) : req.type === "main_frame") return null;
    const method = req.method.toLowerCase();
    if (c.requestMethods && !c.requestMethods.includes(method)) return null;
    if (c.excludedRequestMethods?.includes(method)) return null;
    if (c.tabIds && !c.tabIds.includes(req.tabId)) return null;
    if (c.excludedTabIds?.includes(req.tabId)) return null;
    const host = hostOf(req.url);
    if (c.requestDomains && !inDomains(host, c.requestDomains)) return null;
    if (c.excludedRequestDomains && inDomains(host, c.excludedRequestDomains)) return null;
    const from = hostOf(req.initiator);
    if (c.initiatorDomains && !inDomains(from, c.initiatorDomains)) return null;
    if (c.excludedInitiatorDomains && from && inDomains(from, c.excludedInitiatorDomains)) return null;
    return m ?? true;
}

/** where a redirect rule sends `url` (undefined: nowhere valid) */
function redirectTarget(rule: any, url: string, m: RegExpExecArray | true, extensionOrigin: string): string | undefined {
    const r = rule.action.redirect ?? {};
    if (r.url) return r.url;
    if (r.extensionPath) return extensionOrigin + r.extensionPath;
    if (r.regexSubstitution && m !== true) return r.regexSubstitution.replace(/\\(\d)/g, (_: string, d: string) => m[Number(d)] ?? "");
    if (r.transform) {
        const t = r.transform;
        const u = new URL(url);
        if (t.scheme) u.protocol = t.scheme + ":";
        if (t.host !== undefined) u.hostname = t.host;
        if (t.port !== undefined) u.port = t.port;
        if (t.path !== undefined) u.pathname = t.path;
        if (t.query !== undefined) u.search = t.query;
        if (t.fragment !== undefined) u.hash = t.fragment;
        const q = t.queryTransform;
        if (q) {
            for (const k of q.removeParams ?? []) u.searchParams.delete(k);
            for (const p of q.addOrReplaceParams ?? []) if (!p.replaceOnly || u.searchParams.has(p.key)) u.searchParams.set(p.key, p.value);
        }
        return u.href;
    }
    return undefined;
}

/** what the rules do to `req` */
export function decide(rules: any[], req: DnrRequest, extensionOrigin: string): DnrDecision {
    const out: DnrDecision = { requestHeaders: [], responseHeaders: [], matched: [] };
    const hits: { rule: any; m: RegExpExecArray | true }[] = [];
    for (const rule of rules) {
        const m = ruleMatches(rule, req);
        if (m) hits.push({ rule, m });
    }
    const prio = (r: any) => r.priority ?? 1;
    let best: { rule: any; m: RegExpExecArray | true } | undefined;
    for (const h of hits) {
        if (h.rule.action?.type === "modifyHeaders") continue;
        if (h.rule.action?.type === "upgradeScheme" && !req.url.startsWith("http:")) continue;
        if (h.rule.action?.type === "redirect" && redirectTarget(h.rule, req.url, h.m, extensionOrigin) === undefined) continue;
        if (!best || prio(h.rule) > prio(best.rule) || (prio(h.rule) === prio(best.rule) && ORDER.indexOf(h.rule.action.type) < ORDER.indexOf(best.rule.action.type))) best = h;
    }
    if (best) {
        out.rule = best.rule;
        out.matched.push(best.rule);
        const type = best.rule.action.type;
        if (type === "block") return (out.block = true), out;
        if (type === "redirect") return (out.redirect = redirectTarget(best.rule, req.url, best.m, extensionOrigin)), out;
        if (type === "upgradeScheme") return (out.redirect = req.url.replace(/^http:/, "https:")), (out.upgrade = true), out;
    }
    // header rules above the deciding allow, highest first
    const floor = best ? prio(best.rule) : -Infinity;
    const headerRules = hits.filter((h) => h.rule.action?.type === "modifyHeaders" && prio(h.rule) > floor).sort((a, b) => prio(b.rule) - prio(a.rule));
    for (const kind of ["requestHeaders", "responseHeaders"] as const) {
        const owned = new Set<string>();
        for (const { rule } of headerRules) {
            let used = false;
            for (const op of (rule.action[kind] ?? []) as HeaderOp[]) {
                const h = op.header.toLowerCase();
                if (owned.has(h) && op.operation !== "append") continue;
                if (op.operation !== "append") owned.add(h);
                out[kind].push(op);
                used = true;
            }
            if (used && !out.matched.includes(rule)) out.matched.push(rule);
        }
    }
    return out;
}

/** `headers` (lowercase names) after `ops` */
export function applyHeaderOps(headers: Record<string, string>, ops: HeaderOp[]): Record<string, string> {
    const out = { ...headers };
    const seen = new Set<string>();
    for (const op of ops) {
        const h = op.header.toLowerCase();
        if (op.operation === "remove") delete out[h];
        else if (op.operation === "set") out[h] = op.value ?? "";
        else out[h] = seen.has(h) || out[h] ? `${out[h]}, ${op.value ?? ""}` : (op.value ?? "");
        seen.add(h);
    }
    return out;
}

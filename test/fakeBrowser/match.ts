/**
 * Chrome match patterns (`*://*.example.com/path*`, `<all_urls>`), as content
 * scripts and user scripts use them.
 */

const cache = new Map<string, (url: URL) => boolean>();

function compile(pattern: string): (url: URL) => boolean {
    if (pattern === "<all_urls>") return (u) => ["http:", "https:", "file:", "ws:", "wss:", "ftp:"].includes(u.protocol);
    const m = /^(\*|[a-z][a-z0-9+.-]*):\/\/(\*|\*\.[^/*]+|[^/*]*)(\/.*)$/.exec(pattern);
    if (!m) return () => false;
    const [, scheme, host, path] = m;
    const glob = (s: string) => new RegExp("^" + s.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");
    const pathRe = glob(path);
    return (u) => {
        const proto = u.protocol.slice(0, -1);
        if (scheme === "*" ? proto !== "http" && proto !== "https" : proto !== scheme) return false;
        if (host !== "*") {
            if (host.startsWith("*.")) {
                const base = host.slice(2);
                if (u.hostname !== base && !u.hostname.endsWith("." + base)) return false;
            } else if (u.hostname !== host) return false;
        }
        // the port isn't part of a pattern: any port matches
        return pathRe.test(u.pathname + u.search);
    };
}

/** does `url` match the match pattern? */
export function matchesPattern(pattern: string, url: string): boolean {
    let test = cache.get(pattern);
    if (!test) cache.set(pattern, (test = compile(pattern)));
    try {
        return test(new URL(url));
    } catch {
        return false;
    }
}

/** content script / user script matching: `matches` minus `excludeMatches` */
export function matchesScript(s: { matches?: string[]; excludeMatches?: string[] }, url: string): boolean {
    return (s.matches ?? []).some((p) => matchesPattern(p, url)) && !(s.excludeMatches ?? []).some((p) => matchesPattern(p, url));
}

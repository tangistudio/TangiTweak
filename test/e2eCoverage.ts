/**
 * E2E coverage (E2E_COVERAGE=<dir>): which of the extension's functions ran
 * in Chrome during a suite. Chrome's best-effort coverage reports every
 * function V8 has run in a target (page, service worker, offscreen
 * document…), so nothing has to be on before the scripts load: a page is
 * read just before it closes, everything still open when the suite ends.
 * scripts/coverageReport.mjs maps the functions to src/ and compares them
 * with what the Vitest suite runs: the code only the browser runs today is
 * what the integration tests need first.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import puppeteer from "puppeteer-core";

interface FnCoverage {
    functionName: string;
    ranges: { startOffset: number; endOffset: number; count: number }[];
}
interface ScriptCoverage {
    url: string;
    functions: FnCoverage[];
}

/** runs `fn`, giving up after `ms` (errors and hangs are ignored: coverage is best effort) */
const within = (ms: number, fn: () => Promise<void>): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([fn().catch(() => {}), new Promise<void>((r) => (timer = setTimeout(r, ms)))]).finally(() => clearTimeout(timer));
};

/** `dist file → function start offset → name` of the functions that ran */
type Ran = Map<string, Map<number, string>>;

export function startCoverage(opts: { ctx: any; extId: string; devtoolsPort: string; suite: string }): { finish(): Promise<void> } | null {
    const dir = process.env.E2E_COVERAGE;
    if (!dir) return null;
    const prefix = `chrome-extension://${opts.extId}/`;
    const ran: Ran = new Map();
    const add = (scripts: ScriptCoverage[]): void => {
        for (const s of scripts) {
            if (!s.url.startsWith(prefix) || !s.url.endsWith(".js") || s.url.includes("/lib/")) continue;
            const file = s.url.slice(prefix.length);
            let fns = ran.get(file);
            if (!fns) ran.set(file, (fns = new Map()));
            // ranges[0] is the function itself; the rest are its blocks
            for (const f of s.functions) if (f.ranges[0]?.count > 0) fns.set(f.ranges[0].startOffset, f.functionName);
        }
    };
    const snapPage = async (page: any): Promise<void> => {
        await within(3000, async () => {
            const cdp = await opts.ctx.newCDPSession(page);
            add((await cdp.send("Profiler.getBestEffortCoverage")).result);
            await cdp.detach().catch(() => {});
        });
    };
    // read each page just before it closes (its coverage goes with it)
    const watch = (page: any): void => {
        const close = page.close.bind(page);
        page.close = async (...args: any[]) => {
            await snapPage(page);
            return close(...args);
        };
    };
    for (const p of opts.ctx.pages()) watch(p);
    opts.ctx.on("page", watch);
    // the service worker, the offscreen document and overlay frames (iframes in
    // web pages) don't close through the test: read them every few seconds, so
    // a worker the suite stops (or Chrome reaps) leaves what it ran
    const browser = puppeteer.connect({ browserURL: `http://127.0.0.1:${opts.devtoolsPort}`, defaultViewport: null }).catch(() => null);
    const snapTargets = async (all: boolean): Promise<void> => {
        const b = await browser;
        if (!b) return;
        for (const t of b.targets()) {
            if (!t.url().startsWith(prefix)) continue;
            // extension pages (the Editor) are read when they close; at the end, everything
            if (!all && t.type() === "page") continue;
            // a target that's going away (a stopped worker, an extension reload) may never answer
            await within(3000, async () => {
                const cdp = await t.createCDPSession();
                add((await cdp.send("Profiler.getBestEffortCoverage")).result as ScriptCoverage[]);
                await cdp.detach().catch(() => {});
            });
        }
    };
    let polling = Promise.resolve();
    const poll = setInterval(() => {
        polling = polling.then(() => snapTargets(false));
    }, 3000);
    return {
        async finish() {
            clearInterval(poll);
            await polling;
            await snapTargets(true);
            await within(3000, async () => void (await (await browser)?.disconnect()));
            mkdirSync(dir, { recursive: true });
            const out = Object.fromEntries([...ran].map(([file, fns]) => [file, [...fns].map(([start, name]) => [start, name])]));
            writeFileSync(path.join(dir, `${opts.suite}-${process.pid}.json`), JSON.stringify(out));
        },
    };
}

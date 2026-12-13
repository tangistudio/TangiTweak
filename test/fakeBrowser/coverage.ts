/**
 * Fake browser coverage (FAKE_BROWSER_COVERAGE=<dir>): which of the
 * extension's functions ran, by dist-chrome bundle and offset, in the same
 * shape as the Chrome suites' (test/e2eCoverage.ts), so
 * scripts/coverageReport.mjs maps both to src/.
 *
 * Each script the fake browser compiles is matched to the bundle it holds
 * (a page script is wrapped by happy-dom, a user script has a prelude: the
 * bundle's text is found inside it). V8's best-effort coverage doesn't
 * reset the counters Vitest's own coverage reads; it's read before a tab
 * closes, before the worker stops and when the browser closes.
 */
import inspector from "node:inspector";
import fs from "node:fs";
import path from "node:path";

const dir = process.env.FAKE_BROWSER_COVERAGE;
export const coverageOn = !!dir;

let dist = "";
let bundles: { name: string; text: string }[] | null = null;
/** script filename (as V8 reports its url) → the bundle in it */
const scripts = new Map<string, { bundle: string; offset: number; length: number }>();
/** bundle → function start offset → name, of the functions that ran */
const ran = new Map<string, Map<number, string>>();
let session: inspector.Session | null = null;
let seq = 0;

export function coverageDist(d: string): void {
    if (dir && !dist) dist = d;
}

/** a script the fake browser compiled: which bundle it runs, if any */
export function noteScript(filename: string, code: string): void {
    if (!dir || !dist || scripts.has(filename)) return;
    bundles ??= fs
        .readdirSync(dist)
        .filter((f) => f.endsWith(".js"))
        .map((name) => ({ name, text: fs.readFileSync(path.join(dist, name), "utf8") }))
        // the biggest first: a page script holds one bundle, not a part of another
        .sort((a, b) => b.text.length - a.text.length);
    for (const b of bundles) {
        if (b.text.length > code.length) continue;
        const offset = code.indexOf(b.text);
        if (offset >= 0) return void scripts.set(filename, { bundle: b.name, offset, length: b.text.length });
    }
}

/** adds what has run so far (scripts of closed pages are gone once collected: read before closing) */
export async function coverageSnapshot(): Promise<void> {
    if (!dir || !scripts.size) return;
    if (!session) {
        session = new inspector.Session();
        session.connect();
    }
    const s = session;
    const result = await new Promise<any[]>((resolve) => s.post("Profiler.getBestEffortCoverage", (err, r: any) => resolve(err ? [] : r.result)));
    for (const sc of result) {
        const m = scripts.get(sc.url);
        if (!m) continue;
        let fns = ran.get(m.bundle);
        if (!fns) ran.set(m.bundle, (fns = new Map()));
        for (const f of sc.functions) {
            const r = f.ranges[0];
            if (!r || r.count === 0) continue;
            const at = r.startOffset - m.offset;
            if (at >= 0 && at < m.length) fns.set(at, f.functionName);
        }
    }
}

/** writes what ran (one file per browser) */
export function coverageWrite(): void {
    if (!dir || !ran.size) return;
    fs.mkdirSync(dir, { recursive: true });
    const out = Object.fromEntries([...ran].map(([b, fns]) => [b, [...fns]]));
    fs.writeFileSync(path.join(dir, `fake-${process.pid}-${++seq}.json`), JSON.stringify(out));
    ran.clear();
}

#!/usr/bin/env node
/**
 * What only Chrome runs: the extension's functions that ran in the browser
 * e2e suites (test/e2eCoverage.ts) but neither in the unit tests nor in the
 * fake browser (test/fakeBrowser/coverage.ts), by src/ file. That's where
 * the integration tests need to go next.
 *
 *   node scripts/coverageReport.mjs            build with source maps, run the
 *                                              e2e suites (--full) and Vitest
 *                                              with coverage, then report
 *   node scripts/coverageReport.mjs --report   report from the last run's data
 *   --e2e=<suites>                             only these e2e suites (comma-separated)
 *
 * Writes coverage/e2e-only.md (and .json); prints the summary. A suite that
 * failed (or crashed part way) leaves its coverage short: the report still
 * comes out, marked incomplete, and the command exits 1.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TraceMap, originalPositionFor } from "@jridgewell/trace-mapping";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const out = path.join(root, "coverage");
const e2eDir = path.join(out, "e2e");
const fakeDir = path.join(out, "fake");
const args = process.argv.slice(2);
const opt = (name) => args.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];

/** the last run's failed suites, kept so `--report` says it too */
const runFile = path.join(out, "run.json");
if (!args.includes("--report")) {
    // nothing from an earlier run may pass for this one's
    for (const d of [e2eDir, fakeDir, path.join(out, "unit")]) rmSync(d, { recursive: true, force: true });
    rmSync(runFile, { force: true });
    mkdirSync(out, { recursive: true });
    const env = { ...process.env, TT_SOURCEMAP: "1", E2E_COVERAGE: e2eDir };
    const failed = [];
    const run = (what, cmd, argv, extra = {}) => {
        const r = spawnSync(cmd, argv, { cwd: root, stdio: "inherit", env: { ...env, ...extra } });
        if (r.status !== 0) failed.push(`${what} ${r.error ? `didn't run (${r.error.message})` : r.signal ? `was killed (${r.signal})` : `failed (exit ${r.status})`}`);
    };
    console.log("e2e suites with coverage…");
    // --full: every block runs in Chrome too, so "ran in Chrome" is complete
    run("the e2e suites", process.execPath, ["scripts/e2e.mjs", "--full", ...(opt("e2e") ? opt("e2e").split(",") : [])]);
    console.log("Vitest with coverage (unit tests, and the fake browser's bundles)…");
    run("Vitest", process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--coverage", "--coverage.provider=v8", "--coverage.reporter=json", "--coverage.include=src/**", `--coverage.reportsDirectory=${path.join(out, "unit")}`], {
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --no-experimental-webstorage`.trim(),
        FAKE_BROWSER_COVERAGE: fakeDir,
        // the e2e run's source-mapped build is the one to measure
        FAKE_BROWSER_NO_BUILD: "1",
    });
    writeFileSync(runFile, JSON.stringify({ failed }, null, 2));
}

const failures = existsSync(runFile) ? JSON.parse(readFileSync(runFile, "utf8")).failed ?? [] : [];

// ---- Vitest unit tests: the lines their functions start on, per src/ file, that ran ----
const unitFile = path.join(out, "unit/coverage-final.json");
if (!existsSync(unitFile)) {
    console.error(`no Vitest coverage at ${unitFile}${failures.length ? `: ${failures.join("; ")}` : ""}`);
    process.exit(1);
}
const unitRan = new Map();
const unitAll = new Map();
for (const [abs, fc] of Object.entries(JSON.parse(readFileSync(unitFile, "utf8")))) {
    const rel = path.relative(root, abs);
    const ran = new Set();
    const all = new Set();
    for (const [k, fn] of Object.entries(fc.fnMap)) {
        for (const line of [fn.decl?.start?.line, fn.loc?.start?.line]) {
            if (!line) continue;
            all.add(line);
            if (fc.f[k] > 0) ran.add(line);
        }
    }
    // Vitest's function map leaves out many arrow functions: a line whose statements ran counts too
    for (const [k, st] of Object.entries(fc.statementMap ?? {})) {
        const line = st.start?.line;
        if (!line) continue;
        all.add(line);
        if (fc.s[k] > 0) ran.add(line);
    }
    unitRan.set(rel, ran);
    unitAll.set(rel, all);
}

// ---- Chrome and the fake browser: each function that ran, mapped to its src/ file and line ----
const dist = path.join(root, "dist-chrome");
const maps = new Map();
const lineStarts = new Map();
const mapOf = (file) => {
    if (!maps.has(file)) {
        const js = readFileSync(path.join(dist, file), "utf8");
        const starts = [0];
        for (let i = js.indexOf("\n"); i >= 0; i = js.indexOf("\n", i + 1)) starts.push(i + 1);
        lineStarts.set(file, starts);
        const mapFile = path.join(dist, file + ".map");
        maps.set(file, existsSync(mapFile) ? new TraceMap(readFileSync(mapFile, "utf8")) : null);
    }
    return maps.get(file);
};
const positionOf = (file, offset) => {
    const starts = lineStarts.get(file);
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= offset) lo = mid;
        else hi = mid - 1;
    }
    return { line: lo + 1, column: offset - starts[lo] };
};

/** src file → Map(line → name) of what ran, from a folder of `{ bundle: [[offset, name]] }` files */
function ranIn(dir, what) {
    const ran = new Map();
    const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
    if (!files.length) throw new Error(`no ${what} coverage in ${dir}`);
    let unmapped = 0;
    for (const f of files) {
        for (const [bundle, fns] of Object.entries(JSON.parse(readFileSync(path.join(dir, f), "utf8")))) {
            if (!existsSync(path.join(dist, bundle))) continue;
            const map = mapOf(bundle);
            if (!map) {
                unmapped += fns.length;
                continue;
            }
            for (const [offset, name] of fns) {
                const pos = originalPositionFor(map, positionOf(bundle, offset));
                if (!pos.source || pos.line == null) continue;
                const src = path.relative(root, path.resolve(path.dirname(path.join(dist, bundle)), pos.source));
                if (!src.startsWith("src/")) continue;
                let lines = ran.get(src);
                if (!lines) ran.set(src, (lines = new Map()));
                if (!lines.has(pos.line)) lines.set(pos.line, name || "(anonymous)");
            }
        }
    }
    if (unmapped) console.log(`(${what}: ${unmapped} functions in bundles without a source map were skipped: build with TT_SOURCEMAP=1)`);
    return ran;
}
const e2eRan = ranIn(e2eDir, "e2e");
const fakeRan = ranIn(fakeDir, "fake browser");
if (!e2eRan.size) throw new Error("no e2e coverage mapped to src/: dist-chrome has no source maps for the recorded run (rerun without --report)");

// ---- report ----
const rows = [];
const total = { chrome: 0, unitOnly: 0, fake: 0, only: 0 };
for (const [src, lines] of e2eRan) {
    const unit = unitRan.get(src) ?? new Set();
    const fake = fakeRan.get(src) ?? new Map();
    const notUnit = [...lines].filter(([line]) => !unit.has(line));
    const only = notUnit.filter(([line]) => !fake.has(line));
    total.chrome += lines.size;
    total.unitOnly += notUnit.length;
    total.fake += notUnit.length - only.length;
    total.only += only.length;
    if (notUnit.length)
        rows.push({
            src,
            chrome: lines.size,
            notUnit: notUnit.length,
            fake: notUnit.length - only.length,
            only: only.length,
            untested: !unitAll.has(src) || !unit.size,
            fns: only.sort((a, b) => a[0] - b[0]).map(([line, name]) => `${name}:${line}`),
        });
}
rows.sort((a, b) => b.only - a.only || b.notUnit - a.notUnit);
const pct = (n) => `${Math.round((n / Math.max(1, total.chrome)) * 100)}%`;
const md = [
    `# Code only Chrome runs`,
    ``,
    ...(failures.length ? [`> **Incomplete:** ${failures.join("; ")}. Code those tests would have run may be missing, or counted as running only in Chrome.`, ``] : []),
    `${total.chrome} functions ran in the browser e2e suites. ${total.unitOnly} of them (${pct(total.unitOnly)}) never run in the unit tests; the fake browser runs ${total.fake} of those, so ${total.only} (${pct(total.only)}) run only in Chrome.`,
    `"no unit coverage": the unit tests run none of that file's functions.`,
    ``,
    `| file | only in Chrome | not in unit tests | fake browser runs | ran in Chrome | |`,
    `|---|---:|---:|---:|---:|---|`,
    ...rows.filter((r) => r.only || r.fake).map((r) => `| ${r.src} | ${r.only} | ${r.notUnit} | ${r.fake} | ${r.chrome} | ${r.untested ? "no unit coverage" : ""} |`),
    ``,
    `## Functions only Chrome runs`,
    ``,
    ...rows.filter((r) => r.only).flatMap((r) => [`### ${r.src}`, "", r.fns.join(", "), ""]),
].join("\n");
writeFileSync(path.join(out, "e2e-only.md"), md);
writeFileSync(path.join(out, "e2e-only.json"), JSON.stringify(rows, null, 2));
console.log(md.split("\n## Functions")[0]);
if (failures.length) {
    console.error(`\ncoverage is incomplete: ${failures.join("; ")}`);
    process.exit(1);
}

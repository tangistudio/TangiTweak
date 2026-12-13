#!/usr/bin/env node
/**
 * What only the browser e2e suites run: the extension's functions that ran in
 * Chrome (test/e2eCoverage.ts) but not in the Vitest suite, by src/ file.
 * That's where the integration tests need to go first.
 *
 *   node scripts/coverageReport.mjs            build with source maps, run the
 *                                              e2e suites and Vitest with
 *                                              coverage, then report
 *   node scripts/coverageReport.mjs --report   report from the last run's data
 *   --e2e=<suites>                             only these e2e suites (comma-separated)
 *
 * Writes coverage/e2e-only.md (and .json); prints the summary.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TraceMap, originalPositionFor } from "@jridgewell/trace-mapping";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const out = path.join(root, "coverage");
const e2eDir = path.join(out, "e2e");
const args = process.argv.slice(2);
const opt = (name) => args.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];

if (!args.includes("--report")) {
    rmSync(e2eDir, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    const env = { ...process.env, TT_SOURCEMAP: "1", E2E_COVERAGE: e2eDir };
    const run = (cmd, argv, extra = {}) => spawnSync(cmd, argv, { cwd: root, stdio: "inherit", env: { ...env, ...extra } });
    console.log("e2e suites with coverage…");
    run(process.execPath, ["scripts/e2e.mjs", ...(opt("e2e") ? opt("e2e").split(",") : [])]);
    console.log("Vitest with coverage…");
    run(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--coverage", "--coverage.provider=v8", "--coverage.reporter=json", "--coverage.include=src/**", `--coverage.reportsDirectory=${path.join(out, "unit")}`], {
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --no-experimental-webstorage`.trim(),
    });
}

// ---- Vitest: the lines its functions start on, per src/ file, that ran ----
const unitFile = path.join(out, "unit/coverage-final.json");
if (!existsSync(unitFile)) throw new Error(`no Vitest coverage at ${unitFile}`);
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
    unitRan.set(rel, ran);
    unitAll.set(rel, all);
}

// ---- e2e: map each function that ran to its src/ file and line ----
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

const e2eRan = new Map(); // src file → Map(line → name)
const files = existsSync(e2eDir) ? readdirSync(e2eDir).filter((f) => f.endsWith(".json")) : [];
if (!files.length) throw new Error(`no e2e coverage in ${e2eDir}`);
let unmapped = 0;
for (const f of files) {
    for (const [bundle, fns] of Object.entries(JSON.parse(readFileSync(path.join(e2eDir, f), "utf8")))) {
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
            let lines = e2eRan.get(src);
            if (!lines) e2eRan.set(src, (lines = new Map()));
            if (!lines.has(pos.line)) lines.set(pos.line, name || "(anonymous)");
        }
    }
}

// ---- report ----
const rows = [];
let e2eTotal = 0;
let onlyTotal = 0;
for (const [src, lines] of e2eRan) {
    const ran = unitRan.get(src) ?? new Set();
    const only = [...lines].filter(([line]) => !ran.has(line));
    e2eTotal += lines.size;
    onlyTotal += only.length;
    if (only.length) rows.push({ src, e2e: lines.size, only: only.length, untested: !unitAll.has(src) || !ran.size, fns: only.sort((a, b) => a[0] - b[0]).map(([line, name]) => `${name}:${line}`) });
}
rows.sort((a, b) => b.only - a.only);
const md = [
    `# Code only the browser e2e suites run`,
    ``,
    `${e2eTotal} functions ran in Chrome; ${onlyTotal} of them (${Math.round((onlyTotal / Math.max(1, e2eTotal)) * 100)}%) never run in the Vitest suite, in ${rows.length} files.`,
    `"no unit coverage": the Vitest suite runs none of that file's functions.`,
    ``,
    `| file | e2e-only functions | of those that ran in Chrome | |`,
    `|---|---:|---:|---|`,
    ...rows.map((r) => `| ${r.src} | ${r.only} | ${r.e2e} | ${r.untested ? "no unit coverage" : ""} |`),
    ``,
    `## Functions`,
    ``,
    ...rows.flatMap((r) => [`### ${r.src}`, "", r.fns.join(", "), ""]),
].join("\n");
writeFileSync(path.join(out, "e2e-only.md"), md);
writeFileSync(path.join(out, "e2e-only.json"), JSON.stringify(rows, null, 2));
console.log(md.split("\n## Functions")[0]);
if (unmapped) console.log(`\n(${unmapped} functions in bundles without a source map were skipped: build with TT_SOURCEMAP=1)`);

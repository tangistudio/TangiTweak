#!/usr/bin/env node
/**
 * Runs the browser e2e suites in parallel: each suite is its own process with
 * its own Chrome profile and a free port for its test server, so they don't
 * share state. Builds once first.
 *
 *   node scripts/e2e.mjs                 the default suites (Chrome)
 *   node scripts/e2e.mjs site topLayer   only these (names below, or file names)
 *   node scripts/e2e.mjs --all           also the opt-in ones (Firefox smoke, the
 *                                        helper's process strategy, samples)
 *   --jobs=N        suites at once (E2E_JOBS; default: half the cores, at most 6)
 *   --no-build      use the current dist-* as they are
 *   --full          also the checks the fake browser runs in Vitest
 *                   (test/fakeBrowser.*.test.ts): the same blocks in Chrome
 *   --release       what a pre-release run adds: --full, and Chrome's real
 *                   30 s worker idle stop instead of stopping the worker at once
 *
 * Each suite's output goes to a log in the temp folder; the end prints the
 * failed checks and a line per suite (checks passed, time).
 */
import { spawn } from "node:child_process";
import { mkdtempSync, createWriteStream, existsSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** name → file and why it's opt-in (if it is); the longest first, so they don't finish last */
const SUITES = {
    mv3Sync: { file: "test/mv3Sync.e2e.ts" },
    mv3: { file: "test/mv3.e2e.ts" },
    definitionNav: { file: "test/definition-nav.e2e.ts" },
    mv3Slow: { file: "test/mv3Slow.e2e.ts" },
    mv3Editor: { file: "test/mv3Editor.e2e.ts" },
    popupAlerts: { file: "test/popupAlerts.e2e.ts" },
    smoke: { file: "test/smoke.e2e.ts", env: { E2E_BROWSERS: "chrome" } },
    mv3Places: { file: "test/mv3Places.e2e.ts" },
    toastPane: { file: "test/toastPane.e2e.ts" },
    mv3Rules: { file: "test/mv3Rules.e2e.ts" },
    reload: { file: "test/reload.e2e.ts" },
    site: { file: "test/site.e2e.ts" },
    topLayer: { file: "test/topLayer.e2e.ts" },
    toastActions: { file: "test/toastActions.e2e.ts" },
    shimResilience: { file: "test/shim-resilience.e2e.ts" },
    smokeFirefox: { file: "test/smoke.e2e.ts", env: { E2E_BROWSERS: "firefox" }, optIn: "needs Firefox" },
    process: { file: "test/process.e2e.ts", optIn: "needs the helper (npm run build:helper)" },
    samples: { file: "test/samples.e2e.ts", optIn: "needs internet" },
};

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name) => args.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
const named = args.filter((a) => !a.startsWith("--")).map((a) => Object.keys(SUITES).find((k) => k === a || SUITES[k].file.includes(a)) ?? a);
const unknown = named.filter((n) => !SUITES[n]);
if (unknown.length) {
    console.error(`unknown suite(s): ${unknown.join(", ")}\nknown: ${Object.keys(SUITES).join(", ")}`);
    process.exit(2);
}
const picked = named.length ? named : Object.keys(SUITES).filter((k) => flag("all") || !SUITES[k].optIn);
const jobs = Number(opt("jobs") || process.env.E2E_JOBS) || Math.max(1, Math.min(6, Math.floor(cpus().length / 2)));

const run = (cmd, argv, opts = {}) =>
    new Promise((resolve) => {
        const p = spawn(cmd, argv, { cwd: root, stdio: opts.stdio ?? "inherit", env: { ...process.env, ...opts.env } });
        p.on("close", (code) => resolve(code ?? 1));
        if (opts.onData) {
            p.stdout.on("data", opts.onData);
            p.stderr.on("data", opts.onData);
        }
    });

if (!flag("no-build")) {
    console.log("building…");
    // the build's warnings only matter when it fails
    let log = "";
    const code = await run(process.execPath, ["scripts/build.mjs"], { stdio: ["ignore", "pipe", "pipe"], onData: (d) => (log += d) });
    if (code !== 0) {
        console.error(log);
        console.error("build failed");
        process.exit(1);
    }
}
if (picked.includes("process") && !existsSync(path.join(root, "helper/target/release"))) console.warn("process: the helper isn't built (npm run build:helper); it will fail");

const logs = mkdtempSync(path.join(tmpdir(), "tt-e2e-"));
const tsx = path.join(root, "node_modules/.bin/tsx");
const results = [];
const queue = [...picked];
const t0 = Date.now();
console.log(`${picked.length} suites, ${jobs} at a time; logs in ${logs}`);

async function worker() {
    for (let name = queue.shift(); name; name = queue.shift()) {
        const s = SUITES[name];
        const log = path.join(logs, `${name}.log`);
        const out = createWriteStream(log);
        let pass = 0;
        const fails = [];
        let buf = "";
        const started = Date.now();
        const code = await run(tsx, [s.file], {
            stdio: ["ignore", "pipe", "pipe"],
            env: { E2E_TIMES: "1", ...(flag("release") || flag("full") ? { E2E_FULL: "1" } : {}), ...(flag("release") ? { E2E_REAL_IDLE: "1" } : {}), ...s.env },
            onData: (d) => {
                out.write(d);
                buf += d;
                for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
                    const line = buf.slice(0, i);
                    buf = buf.slice(i + 1);
                    if (line.startsWith("PASS")) pass++;
                    else if (line.startsWith("FAIL")) fails.push(line);
                }
            },
        });
        out.end();
        const secs = (Date.now() - started) / 1000;
        results.push({ name, code, pass, fails, secs, log });
        console.log(`${code === 0 && !fails.length ? "ok  " : "FAIL"}  ${name.padEnd(15)} ${String(pass).padStart(4)} passed${fails.length ? `, ${fails.length} failed` : ""}  ${secs.toFixed(0)} s`);
    }
}
await Promise.all(Array.from({ length: Math.min(jobs, picked.length) }, worker));

const failed = results.filter((r) => r.code !== 0 || r.fails.length);
for (const r of failed) {
    console.log(`\n── ${r.name} (${r.log})`);
    for (const f of r.fails) console.log("  " + f.slice(0, 400));
    if (!r.fails.length) console.log(`  exited with ${r.code} (see the log)`);
}
const total = results.reduce((n, r) => n + r.pass, 0);
console.log(`\n${total} checks passed in ${results.length} suites${failed.length ? `, ${failed.length} suite(s) failed` : ""} — ${((Date.now() - t0) / 1000).toFixed(0)} s wall, ${results.reduce((n, r) => n + r.secs, 0).toFixed(0)} s of suite time`);
process.exit(failed.length ? 1 : 0);

/**
 * The fake browser runs the built extension: build dist-chrome first when
 * src/, the build script, manifest.json or the icons changed since the last build. Test files run in
 * parallel, so one builds while the others wait on a lock.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(new URL("../..", import.meta.url).pathname);
const STAMP = path.join(ROOT, "dist-chrome", "manifest.json");
const LOCK = path.join(ROOT, "node_modules", ".fake-browser-build.lock");

function newest(dir: string): number {
    let t = 0;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        t = Math.max(t, e.isDirectory() ? newest(p) : statSync(p).mtimeMs);
    }
    return t;
}

/** what the build reads: src/, the build script, the manifest and the icons */
const inputs = (): number => Math.max(newest(path.join(ROOT, "src")), newest(path.join(ROOT, "icons")), ...["scripts/build.mjs", "manifest.json"].map((f) => statSync(path.join(ROOT, f)).mtimeMs));

const stale = () => !existsSync(STAMP) || statSync(STAMP).mtimeMs < inputs();

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function ensureBuilt(): void {
    if (process.env.FAKE_BROWSER_NO_BUILD || !stale()) return;
    for (const t0 = Date.now(); ; ) {
        try {
            mkdirSync(LOCK);
            break;
        } catch {
            // another test file is building
            if (Date.now() - t0 > 120_000) rmSync(LOCK, { recursive: true, force: true });
            sleep(200);
        }
    }
    try {
        if (stale()) execFileSync(process.execPath, ["scripts/build.mjs"], { cwd: ROOT, stdio: "ignore" });
    } finally {
        rmSync(LOCK, { recursive: true, force: true });
    }
}

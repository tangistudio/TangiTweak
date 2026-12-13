/**
 * What every Chrome e2e suite starts with: a free port for its test server
 * (suites and other checkouts run side by side), waiting for the browser by
 * its DevTools port file instead of a fixed sleep, and the PASS/FAIL lines
 * (with E2E_TIMES=1, each check's time since the previous one: where a run
 * spends its time).
 */
import http from "node:http";
import path from "node:path";
import { readFileSync } from "node:fs";

/** E2E_PORT when set (one suite run by hand at a known port), else a free one */
export async function freePort(): Promise<number> {
    const fixed = Number(process.env.E2E_PORT);
    if (fixed) return fixed;
    return new Promise((resolve, reject) => {
        const s = http.createServer().listen(0, "127.0.0.1", () => {
            const p = (s.address() as { port: number }).port;
            s.close(() => resolve(p));
        });
        s.on("error", reject);
    });
}

/** resolves once Chrome, started with `--remote-debugging-port=0`, wrote its port file into `profile` */
export async function chromeReady(profile: string, timeoutMs = 30000): Promise<void> {
    for (const end = Date.now() + timeoutMs; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
        try {
            if (readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").includes("\n")) return;
        } catch {}
    }
    throw new Error(`Chrome didn't start within ${timeoutMs / 1000} s (no DevToolsActivePort in ${profile})`);
}

/** the suite's `check` and its failure count */
export function makeCheck(): { check: (name: string, ok: boolean, extra?: string) => void; failed: () => number } {
    let failed = 0;
    const t0 = Date.now();
    let last = t0;
    return {
        check(name, ok, extra = "") {
            if (!ok) failed++;
            const now = Date.now();
            const times = process.env.E2E_TIMES ? `[${((now - t0) / 1000).toFixed(1)}s +${((now - last) / 1000).toFixed(1)}s] ` : "";
            last = now;
            console.log(`${ok ? "PASS" : "FAIL"}  ${times}${name}${extra ? " — " + extra : ""}`);
        },
        failed: () => failed,
    };
}

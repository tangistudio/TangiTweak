/**
 * Running the browser e2e suites' check blocks (test/overlayE2e.ts …)
 * unchanged in the fake browser: a fresh browser per block with the suites'
 * test server routes, the Playwright-shaped `ctx` and `mgr`, and a `check`
 * that records. Each test file runs a few blocks; Vitest runs the files in
 * parallel.
 */
import { afterEach, beforeAll, expect, it } from "vitest";
import { FakeBrowser } from "./browser";
import { ensureBuilt } from "./ensureBuilt";
import { nodeRoutes } from "./nodeRoutes";
import { playwrightShaped, type FakeContext, type FakePage } from "./playwright";
import { e2eRoutes } from "../e2eRoutes";

// the suites' origin (the port is only a name here: nothing listens)
const PORT = 47123;
export const ORIGIN = `http://127.0.0.1:${PORT}`;

export interface Block {
    b: FakeBrowser;
    ctx: FakeContext;
    mgr: FakePage;
    extId: string;
    check: (name: string, ok: boolean, extra?: string) => void;
}

/** registers the hooks a block file needs (build first, close each browser) */
export function blockFile(): void {
    beforeAll(() => ensureBuilt(), 180_000);
    afterEach(async () => {
        await current?.close();
        current = undefined;
    });
}

let current: FakeBrowser | undefined;

/** a check block as one test: `run` in a fresh browser; every check must pass, with no errors in the extension */
export function block(name: string, run: (s: Block) => Promise<void>, opts: { userScripts?: "on" | "no-permission"; timeout?: number } = {}): void {
    it(
        name,
        async () => {
            const b = (current = await FakeBrowser.launch({ web: nodeRoutes(e2eRoutes(PORT)), userScripts: opts.userScripts ?? "on" }));
            const { ctx, mgr, extId } = await playwrightShaped(b);
            const results: { name: string; ok: boolean; extra?: string }[] = [];
            await run({ b, ctx, mgr, extId, check: (name, ok, extra) => void results.push({ name, ok, extra }) });
            // FAKE_BROWSER_CHECKS=1: every check the block made
            if (process.env.FAKE_BROWSER_CHECKS) for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.extra ? ` — ${r.extra.slice(0, 160)}` : ""}`);
            expect(results.filter((r) => !r.ok).map((r) => `${r.name} — ${(r.extra ?? "").slice(0, 300)}`)).toEqual([]);
            expect(results.length).toBeGreaterThan(0);
            expect(b.errors.map((e) => `${e.where}: ${String((e.error as any)?.stack ?? e.error).slice(0, 300)}`)).toEqual([]);
        },
        opts.timeout ?? 60_000
    );
}

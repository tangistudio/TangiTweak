/**
 * MV3 long handler e2e: a handler may take as long as it likes (waiting for
 * the user, say): no layer's watchdog — hook 15 s, service worker and
 * offscreen 20 s — cuts it off while the call is still running. Its own suite
 * so its 30 s run alongside the others (scripts/e2e.mjs).
 *
 * TT_SLOW_MS=330000 probes Chrome's 5-minute limit.
 *
 * Usage: npm run build && npx tsx test/mv3Slow.e2e.ts
 */
import { saveTweak, settle } from "./e2eTweak";
import { openEditor, pageSend, runMv3 } from "./mv3Harness";

const slowMs = Number(process.env.TT_SLOW_MS) || 30000;

await runMv3(
    async ({ ctx, extId, ORIGIN, check }) => {
        const mgr = await openEditor(ctx, extId);
        const send = pageSend(mgr);
        await saveTweak(send, "s_slow", "Slow handler", `import { tweak } from "tangitweak"; tweak.onRequest({ url: "${ORIGIN}/slow-data", strategy: "page" }, async () => {
    await new Promise((r) => setTimeout(r, ${slowMs}));
    return { replaceResponse: { body: "SLOW-REPLACED" } };
});`);
        await settle(send);
        const page = await ctx.newPage();
        await page.goto(`${ORIGIN}/data`);
        const t0 = Date.now();
        const got = await page.evaluate((origin: string) => fetch(`${origin}/slow-data`).then((r: any) => r.text()), ORIGIN).catch((e: any) => String(e));
        check(`a ${slowMs / 1000}-second page handler still applies its result (MV3)`, got === "SLOW-REPLACED", `${got.slice(0, 80)} after ${Math.round((Date.now() - t0) / 1000)} s`);
    },
    { watchdogMs: 120000 + slowMs }
);

/**
 * Standalone Chromium e2e: a toast's action buttons look like buttons (a border
 * and a tinted fill that darkens on hover), in light and dark. Saves both to
 * toast-actions.png in the temp folder.
 *
 * Usage: PATH="$(mise where node@24.22.0)/bin:$PATH" npx tsx test/toastActions.e2e.ts
 */
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { resolveBrowser } from "./browserSetup";

const entry = `
import { createToastLayer } from "./src/hook/toastLayer";
const root = document.getElementById("root");
const layer = createToastLayer({ root: () => root, send() {} });
layer.show({ id: "a", key: "s:a", kind: "warning", title: "Trial ends soon", message: "Your plan renews on Friday.",
  duration: "sticky", where: "active", ttl: 60000, attention: "tab", source: "Billing", look: {}, position: "top-left",
  userCorner: false, signals: {}, createdAt: Date.now(), actions: [{ id: "r", label: "Review..." }, { id: "e", label: "Extend 7 days" }] });
`;
const out = await build({ stdin: { contents: entry, resolveDir: process.cwd(), loader: "ts" }, bundle: true, write: false, format: "iife" });
const js = out.outputFiles[0].text;

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
    console.log(`${ok ? "✓" : "✗"} ${name}${ok ? "" : `  ${detail}`}`);
    if (!ok) failed++;
};

const browser = await chromium.launch({ executablePath: await resolveBrowser(), headless: true });
try {
    const shots: Buffer[] = [];
    for (const scheme of ["light", "dark"] as const) {
        const page = await browser.newPage({ colorScheme: scheme, viewport: { width: 420, height: 200 } });
        await page.setContent(`<body style="margin:0;background:${scheme === "dark" ? "#0d1117" : "#f6f8fa"}"><div id="root"></div></body>`);
        await page.addScriptTag({ content: js });
        // the shadow root is closed: the layer keeps it on the slot
        const style = () =>
            page.evaluate(() => {
                const b = (document.querySelector(".slot") as any).__tt.querySelector("[part=action]") as HTMLElement;
                const r = b.getBoundingClientRect();
                const s = getComputedStyle(b);
                return { bg: s.backgroundColor, border: s.borderTopWidth, radius: s.borderTopLeftRadius, padX: s.paddingLeft, x: r.left + r.width / 2, y: r.top + r.height / 2 };
            });
        await page.waitForTimeout(300);
        const rest = await style();
        const clear = (c: string) => c === "rgba(0, 0, 0, 0)" || c === "transparent";
        check(`${scheme}: an action has a border, a fill and rounded corners`, parseFloat(rest.border) >= 1 && !clear(rest.bg) && parseFloat(rest.radius) > 0 && parseFloat(rest.padX) >= 8, JSON.stringify(rest));
        await page.mouse.move(rest.x, rest.y);
        await page.waitForTimeout(200);
        const hover = await style();
        check(`${scheme}: hovering an action changes its fill`, hover.bg !== rest.bg, `${rest.bg} → ${hover.bg}`);
        await page.mouse.move(0, 0);
        await page.waitForTimeout(200);
        shots.push(await page.screenshot());
        await page.close();
    }
    const page = await browser.newPage({ viewport: { width: 860, height: 200 } });
    await page.setContent(`<body style="margin:0;display:flex">${shots.map((b) => `<img src="data:image/png;base64,${b.toString("base64")}">`).join("")}</body>`);
    const file = path.join(tmpdir(), "toast-actions.png");
    await page.screenshot({ path: file });
    console.log(`saved ${file}`);
} finally {
    await browser.close();
}

if (failed > 0) {
    console.error(`\n${failed} checks failed`);
    process.exit(1);
}
console.log("\nall checks passed");

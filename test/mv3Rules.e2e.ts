/**
 * MV3 rules, folders and packages e2e: the rules strategy (declarativeNetRequest),
 * folders and data files in the Editor, and installed packages
 * (test/rulesE2e.ts, foldersE2e.ts, packagesE2e.ts).
 *
 * Usage: npm run build && npx tsx test/mv3Rules.e2e.ts (or scripts/e2e.mjs)
 */
import { openEditor, runMv3 } from "./mv3Harness";
import { checkRulesStrategy } from "./rulesE2e";
import { checkFoldersAndDataFiles } from "./foldersE2e";
import { checkPackages } from "./packagesE2e";

await runMv3(async ({ ctx, extId, ORIGIN, check }) => {
    const mgr = await openEditor(ctx, extId);
    await checkRulesStrategy(ctx, mgr, ORIGIN, check, " (MV3)");
    await checkFoldersAndDataFiles(ctx, mgr, ORIGIN, check, " (MV3)");
    await checkPackages(ctx, mgr, ORIGIN, check, { label: " (MV3)" });
});

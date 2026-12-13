/**
 * MV3 places e2e: onOverlay, onPage and onSite code in a real Chrome — the
 * overlay frames, hot reload, page/iso/site stores, handles between places,
 * early requests, shortcuts (in-page, overlay, cross-origin iframes) and the
 * overlay preview (test/overlayE2e.ts).
 *
 * By default only the blocks that need Chrome itself run here (overlays
 * clicked by position, the Editor's preview); the rest run in Vitest in the
 * fake browser (test/fakeBrowser.*.test.ts). E2E_FULL=1 (scripts/e2e.mjs
 * --full, --release) runs every block in Chrome too.
 *
 * Usage: npm run build && npx tsx test/mv3Places.e2e.ts (or scripts/e2e.mjs)
 */
import { grantUserScripts, openEditor, runMv3, userScriptsFaults } from "./mv3Harness";
import {
    checkCrossOriginShortcuts,
    checkEarlyRequests,
    checkHotReload,
    checkIsoStores,
    checkOverlayPreview,
    checkOverlays,
    checkOverlayShortcuts,
    checkPageShortcuts,
    checkPageStores,
    checkPlaces,
    checkSiteHandles,
    checkSiteHotReload,
    checkSiteStores,
} from "./overlayE2e";

await runMv3(async ({ ctx, extId, ORIGIN, check }) => {
    const mgr = await openEditor(ctx, extId);
    const label = " (MV3)";
    // grants user scripts through the Editor once its first scripts need them
    await checkOverlays(ctx, mgr, ORIGIN, check, { label, isolated: false, userScripts: { grant: () => grantUserScripts(ctx, mgr, extId) } });
    if (process.env.E2E_FULL) {
        await checkHotReload(ctx, mgr, ORIGIN, check, { label });
        await checkSiteHotReload(ctx, mgr, ORIGIN, check, { label, ...userScriptsFaults(ctx, extId) });
        await checkPageStores(ctx, mgr, ORIGIN, check, { label });
        await checkIsoStores(ctx, mgr, ORIGIN, check, { label });
        await checkSiteHandles(ctx, mgr, ORIGIN, check, { label });
        await checkSiteStores(ctx, mgr, ORIGIN, check, { label });
        await checkPlaces(ctx, mgr, ORIGIN, check, { label });
        await checkEarlyRequests(ctx, mgr, ORIGIN, check, { label });
        await checkOverlayShortcuts(ctx, mgr, ORIGIN, check, { label });
        await checkPageShortcuts(ctx, mgr, ORIGIN, check, { label, separateWorlds: true });
        await checkCrossOriginShortcuts(ctx, mgr, ORIGIN, check, { label });
    }
    await checkOverlayPreview(ctx, mgr, ORIGIN, check, { label });
});

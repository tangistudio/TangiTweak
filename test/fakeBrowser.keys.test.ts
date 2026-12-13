/** The MV3 suite's shortcut check blocks in the fake browser (test/fakeBrowser/checkBlocks.ts). */
import { describe } from "vitest";
import { ORIGIN, block, blockFile } from "./fakeBrowser/checkBlocks";
import { checkCrossOriginShortcuts, checkOverlayShortcuts, checkPageShortcuts } from "./overlayE2e";

blockFile();

describe("fake browser: shortcuts (e2e blocks)", () => {
    block("overlay shortcuts", ({ ctx, mgr, check }) => checkOverlayShortcuts(ctx, mgr, ORIGIN, check));
    block("page shortcuts", ({ ctx, mgr, check }) => checkPageShortcuts(ctx, mgr, ORIGIN, check, { separateWorlds: true }));
    block("cross-origin shortcuts", ({ ctx, mgr, check }) => checkCrossOriginShortcuts(ctx, mgr, ORIGIN, check));
});

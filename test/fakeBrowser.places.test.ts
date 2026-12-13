/**
 * The MV3 suite's places and early-request check blocks in the fake browser
 * (test/fakeBrowser/checkBlocks.ts). Not here: checkOverlays and
 * checkOverlayPreview click by position (happy-dom has no layout).
 */
import { describe } from "vitest";
import { ORIGIN, block, blockFile } from "./fakeBrowser/checkBlocks";
import { checkEarlyRequests, checkPlaces } from "./overlayE2e";

blockFile();

describe("fake browser: places (e2e blocks)", () => {
    block("places", ({ ctx, mgr, check }) => checkPlaces(ctx, mgr, ORIGIN, check));
    block("early requests", ({ ctx, mgr, check }) => checkEarlyRequests(ctx, mgr, ORIGIN, check));
});

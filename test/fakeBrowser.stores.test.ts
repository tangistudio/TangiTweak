/** The MV3 suite's store and onSite handle check blocks in the fake browser (test/fakeBrowser/checkBlocks.ts). */
import { describe } from "vitest";
import { ORIGIN, block, blockFile } from "./fakeBrowser/checkBlocks";
import { checkIsoStores, checkPageStores, checkSiteHandles, checkSiteStores } from "./overlayE2e";

blockFile();

describe("fake browser: stores and handles (e2e blocks)", () => {
    block("page stores", ({ ctx, mgr, check }) => checkPageStores(ctx, mgr, ORIGIN, check));
    block("isolated stores", ({ ctx, mgr, check }) => checkIsoStores(ctx, mgr, ORIGIN, check));
    block("site stores", ({ ctx, mgr, check }) => checkSiteStores(ctx, mgr, ORIGIN, check));
    block("onSite handles", ({ ctx, mgr, check }) => checkSiteHandles(ctx, mgr, ORIGIN, check));
});

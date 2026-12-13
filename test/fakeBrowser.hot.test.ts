/** The MV3 suite's hot-reload check blocks in the fake browser (test/fakeBrowser/checkBlocks.ts). */
import { describe } from "vitest";
import { ORIGIN, block, blockFile } from "./fakeBrowser/checkBlocks";
import { checkHotReload, checkSiteHotReload } from "./overlayE2e";
import { userScriptsFaults } from "./mv3Harness";

blockFile();

describe("fake browser: hot reload (e2e blocks)", () => {
    block("hot reload", ({ ctx, mgr, check }) => checkHotReload(ctx, mgr, ORIGIN, check));
    block("onSite hot apply", ({ ctx, mgr, extId, check }) => checkSiteHotReload(ctx, mgr, ORIGIN, check, userScriptsFaults(ctx, extId)));
});

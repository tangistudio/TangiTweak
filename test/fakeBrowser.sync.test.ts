/**
 * The MV3 sync suite's check blocks in the fake browser
 * (test/fakeBrowser/checkBlocks.ts): folder sync over the fake's in-memory
 * origin-private file system (test/fakeBrowser/fileSystem.ts), and open tabs
 * across an extension reload. Not here: the Editor loading many scripts.
 */
import { describe } from "vitest";
import { ORIGIN, block, blockFile } from "./fakeBrowser/checkBlocks";
import { checkFolderSync } from "./folderSyncE2e";
import { checkExtensionReloadBootstrap } from "./overlayE2e";

blockFile();

describe("fake browser: folder sync and reloads (e2e blocks)", () => {
    block("folder sync", ({ ctx, mgr, check }) => checkFolderSync(ctx, mgr, ORIGIN, check));
    block("extension reload: open tabs bootstrap", ({ ctx, extId, check }) => checkExtensionReloadBootstrap(ctx, extId, ORIGIN, check));
});

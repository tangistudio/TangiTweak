/**
 * The MV3 suite's packages check block in the fake browser
 * (test/fakeBrowser/checkBlocks.ts): a tweak package installed from its
 * link through the install page, run, updated after review and rolled
 * back. The Editor's side (its Install dialog, New Tweak…, Export
 * Package…) runs in Chrome only.
 */
import { describe } from "vitest";
import { ORIGIN, block, blockFile } from "./fakeBrowser/checkBlocks";
import { checkPackages } from "./packagesE2e";

blockFile();

describe("fake browser: packages (e2e block)", () => {
    block("packages: install, update, roll back", ({ ctx, mgr, check }) => checkPackages(ctx, mgr, ORIGIN, check));
});

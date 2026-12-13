/**
 * The MV3 suite's rules-strategy check block in the fake browser
 * (test/fakeBrowser/checkBlocks.ts): its declarativeNetRequest session rules
 * applied by the fake's DNR (test/fakeBrowser/dnr.ts). The Editor's part
 * (the ⚠, Problems, Monaco) runs in Chrome only; Chrome also runs the
 * network part, the real check of Chrome's own rule semantics.
 */
import { describe } from "vitest";
import { ORIGIN, block, blockFile } from "./fakeBrowser/checkBlocks";
import { checkRulesStrategy } from "./rulesE2e";

blockFile();

describe("fake browser: rules strategy (e2e block)", () => {
    block("rules strategy", ({ ctx, mgr, check }) => checkRulesStrategy(ctx, mgr, ORIGIN, check));
});

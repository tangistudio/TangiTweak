// Package modules minified for optimized onSite code (shared/minifyModule.ts).
import { describe, expect, it } from "vitest";
import { minifyModule } from "../src/shared/minifyModule";

const run = (body: string) => {
    const module: any = { exports: {} };
    new Function("require", "module", "exports", "process", "global", "__ttStyle", body).call(module.exports, () => ({ base: 21 }), module, module.exports, {}, {}, () => {});
    return module.exports;
};
const js = "var util = require('./util.js');\nfunction twice(value) {\n  return util.base * 2;\n}\nmodule.exports = { twice: twice, self: this === module.exports };";

describe("minifyModule", () => {
    it("keeps a CommonJS module's exports, its parameters by name and `this`", async () => {
        const min = await minifyModule(js);
        expect(min.length).toBeLessThan(js.length);
        const dev = run(js);
        const opt = run(min);
        expect(opt.twice()).toBe(dev.twice());
        expect(opt.self).toBe(true);
        // `function twice` keeps its name (stack traces, `.name`)
        expect(opt.twice.name).toBe("twice");
    });

    it("throws on a module it can't parse", async () => {
        await expect(minifyModule("module.exports = {")).rejects.toThrow();
    });
});


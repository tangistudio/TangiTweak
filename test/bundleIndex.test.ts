import { describe, it, expect, vi } from "vitest";
import { createBundleIndex, NEEDS_REWRITE } from "../src/shared/tweakBundle";
import { defaultMeta, finishMeta } from "../src/shared/metaParser";

describe("createBundleIndex", () => {
    it("reads each bundle package.json once across multiple scripts and bare imports", () => {
        const files = new Map<string, string>([
            [
                "jira/package.json",
                JSON.stringify({
                    name: "Jira Helper",
                    description: "Improves Jira",
                    dependencies: { tangitweak: ">=0.40.0", dayjs: "^1.11.0", lodash: "^4.17.21" },
                }),
            ],
            [
                "atlas/package.json",
                JSON.stringify({
                    name: "Atlas",
                    main: "src/app.tsx",
                    dependencies: { tangitweak: ">=0.40.0" },
                }),
            ],
        ]);
        const read = vi.fn((path: string) => files.get(path.toLowerCase()));
        const scripts = ["jira/index", "jira/lib/format", "jira/lib/api", "atlas/src/app.tsx", "atlas/src/helper", "loose"];

        const idx = createBundleIndex(scripts, read);

        expect(idx.roleOf("jira/index").role).toBe("entry");
        expect(idx.roleOf("jira/lib/format")).toMatchObject({ role: "module", entry: "jira/index" });
        expect(idx.roleOf("jira/lib/api")).toMatchObject({ role: "module", entry: "jira/index" });
        expect(idx.roleOf("atlas/src/app.tsx").role).toBe("entry");
        expect(idx.roleOf("atlas/src/helper")).toMatchObject({ role: "module", entry: "atlas/src/app.tsx" });
        const loose = idx.roleOf("loose");
        expect(loose.role).toBe("rewrite");
        if (loose.role === "rewrite") expect(loose.reason).toContain(NEEDS_REWRITE);

        expect(idx.bareImport("jira/index", "dayjs")).toMatchObject({ pkgPath: "jira/package.json" });
        expect(idx.bareImport("jira/lib/api", "lodash")).toMatchObject({ pkgPath: "jira/package.json" });
        expect(idx.membersOf("jira/")).toEqual(["jira/index", "jira/lib/format", "jira/lib/api"]);
        expect(idx.membersOf("atlas/")).toEqual(["atlas/src/app.tsx", "atlas/src/helper"]);

        const jiraPkgReads = read.mock.calls.filter(([p]) => p.toLowerCase() === "jira/package.json").length;
        expect(jiraPkgReads).toBe(1);
    });

    it("gates compiled entries, modules, and loose scripts consistently", () => {
        const dataFiles = [
            { path: "t/package.json", text: JSON.stringify({ name: "T", dependencies: { tangitweak: ">=0.40.0" } }) },
        ];
        const idx = createBundleIndex(["t/index", "t/helper", "orphan"], dataFiles);
        const sample = (name: string) => ({
            meta: finishMeta({ ...defaultMeta(name), routes: [{ kind: "onDocument" as const, index: 0, url: ["*://*/*"], exclude: [] }] }),
            paramDefs: { flag: { type: "boolean" } },
            error: null,
        });

        const entry = idx.gateCompiled("t/index", sample("t/index"), "0.50.0");
        expect(entry.meta.routes).toHaveLength(1);
        expect(entry.error).toBeNull();

        const mod = idx.gateCompiled("t/helper", sample("t/helper"), "0.50.0");
        expect(mod.meta.routes).toEqual([]);
        expect(mod.error).toBeNull();

        const orphan = idx.gateCompiled("orphan", sample("orphan"), "0.50.0");
        expect(orphan.meta.routes).toEqual([]);
        expect(orphan.error).toContain(NEEDS_REWRITE);
    });
});

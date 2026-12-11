import { describe, it, expect } from "vitest";
import { codeOnlyCached } from "../src/shared/codeScan";
import { extractToastUsage, parseScriptSource } from "../src/shared/scriptSource";
import { toastEveryProblems } from "../src/shared/compile";

describe("scriptSource", () => {
    it("caches identical source parses and handles both TSX and legacy TS casts", () => {
        const tsx = `export const View = () => <div className="ok">hi</div>;`;
        const first = parseScriptSource(tsx);
        const second = parseScriptSource(tsx);
        expect(first).not.toBeNull();
        expect(second).toBe(first);

        const cast = `export const x = <number>1;`;
        const parsedCast = parseScriptSource(cast);
        expect(parsedCast).not.toBeNull();
        expect(parsedCast?.sourceType).toBe("module");

        expect(parseScriptSource(`export const broken = (`)).toBeNull();
    });

    it("caches codeOnly scans", () => {
        const src = `// import x from "fake"\nimport a from "./real";`;
        const a = codeOnlyCached(src);
        const b = codeOnlyCached(src);
        expect(b).toBe(a);
        expect(a).not.toContain("fake");
        expect(a).toContain("import");
    });

    it("extracts toastStyle lines and nested toast({ pane }) calls via AST without tripping on comments or nested braces", () => {
        const code = [
            `// tweak.toast({ pane: "commented" });`,
            `const s = 'tweak.toast({ pane: "inString" })';`,
            `tweak.toastStyle({ accent: "#111" });`,
            `tweak.toast({ data: { nested: { x: 1 } }, pane: "missingPane" });`,
            `tweak.toastStyle({ accent: "#222" });`,
            `tweak.toast({ pane: \`validPane\` });`,
        ].join("\n");

        const usage = extractToastUsage(code);
        expect(usage.styleLines).toEqual([3, 5]);
        expect(usage.paneRefs).toEqual([
            { pane: "missingPane", line: 4 },
            { pane: "validPane", line: 6 },
        ]);

        const warnings = toastEveryProblems(code, {
            toast: { repeated: ["accent"], panes: ["validPane"] },
        });
        expect(warnings).toEqual([
            `line 5 (warning): tweak.toastStyle: accent is set more than once; the last call wins`,
            `line 4 (warning): tweak.toast: no tweak.toastPane named "missingPane" in this script; the toast shows as a default one`,
        ]);
    });
});

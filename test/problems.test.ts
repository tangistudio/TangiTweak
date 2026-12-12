import { describe, expect, it } from "vitest";
import { collectProblems, filterProblems, problemCounts, ProblemsBadge, SETTINGS_GROUP, settingsLink, type ProblemMarker, type ProblemScript } from "../src/ui/problems";

const script = (id: string, over: Partial<ProblemScript> = {}): ProblemScript => ({ id, label: `${id}.ts`, error: null, ...over });
const none = new Map<string, ProblemMarker[]>();

describe("collectProblems", () => {
    it("an onSite handler's store/handle warning points at the name's first use in that handler", () => {
        const code = [
            "import { tweak } from 'tangitweak'; const cfg = tweak.pageStore({ a: 1 });", //
            'tweak.onPage("*", () => cfg.a);',
            'tweak.onSite("*", () => {',
            "    const x = 1;",
            "    return cfg.a + x;",
            "});",
        ].join("\n");
        const w = "onSite #1: uses `cfg` — …";
        const [g] = collectProblems([script("a", { code, routeWarnings: [w] })], none);
        expect(g.problems.map((p) => [p.severity, p.line, p.column, p.endColumn])).toEqual([["warning", 5, 12, 15]]);
    });
    it("a store size warning points at that store's name where it's declared", () => {
        const code = ["import { tweak } from 'tangitweak';", "const seen = tweak.pageStore('seen', {});", 'const all = tweak.globalStore("seen", { ids: [] });'].join("\n");
        const w = 'tweak.globalStore "seen" is 300 KB. Every change saves and syncs the whole store, so big stores slow down (limit 1 MB). Keep only recent items, or split it into smaller stores.';
        const [g] = collectProblems([script("a", { code, storeWarnings: [w] })], none);
        expect(g.problems.map((p) => [p.severity, p.kind, p.line, p.column, p.endColumn])).toEqual([["warning", "store", 3, 32, 36]]);
    });
    it("an import that can't load points at its URL and isn't listed twice with its live marker", () => {
        const code = `// x\nimport { sleep } from 'https://unpkg.com/asyncbox';\n`;
        const msg = `cannot import "https://unpkg.com/asyncbox": URL imports aren't supported — add the package to "dependencies" in package.json and import it by name`;
        const live = new Map([["a", [{ severity: "error" as const, message: msg, line: 2, column: 24 }]]]);
        const [g] = collectProblems([script("a", { code, error: `Error: ${msg} (line 1)` })], live);
        expect(g.problems).toHaveLength(1);
        expect(g.problems[0]).toMatchObject({ kind: "compile", line: 2, column: 24, endColumn: 24 + "https://unpkg.com/asyncbox".length });
    });
    it("an overlap hint is an info problem at its handler, after warnings and left out of the counts", () => {
        const code = 'tweak.onRequest("*://shop.test/*", () => {});\ntweak.onRequest("*://x.test/*", () => {});';
        const hint = 'hint: onRequest #2 "*://x.test/*" overlaps "base" onRequest #1 (layer "base"); "a" runs after it (layer "site")';
        const groups = collectProblems([script("a", { code, routeWarnings: [hint, "onRequest #1: something"] })], none);
        expect(groups[0].problems.map((p) => [p.severity, p.line])).toEqual([
            ["warning", 1],
            ["info", 2],
        ]);
        expect(groups[0].problems[1].message.startsWith("onRequest #2")).toBe(true);
        expect(problemCounts(groups)).toEqual({ errors: 0, warnings: 1, hints: 1 });
    });
    it("no problems → no groups", () => {
        expect(collectProblems([script("a"), script("b", { typeErrors: [], ruleErrors: [], routeWarnings: [], runtimeError: null })], none)).toEqual([]);
        expect(collectProblems([], none, [])).toEqual([]);
    });

    it("data files: JSON errors grouped by path, after the scripts", () => {
        const groups = collectProblems([script("a", { typeErrors: ["line 1: x"] })], none, undefined, [
            { id: "d1", label: "mock/a.json", markers: [] },
            { id: "d2", label: "mock/b.json", markers: [{ severity: "error", message: "Expected comma", line: 3, column: 5 }] },
        ]);
        expect(groups.map((g) => [g.id, g.label, g.file])).toEqual([["a", "a.ts", "ts"], ["d2", "mock/b.json", "json"]]);
        expect(groups[1].problems).toEqual([{ severity: "error", kind: "json", message: "Expected comma", line: 3, column: 5 }]);
    });

    it("compile error drops engine stack frames", () => {
        const [g] = collectProblems([script("a", { error: "SyntaxError: Unexpected token\n    at x (chrome-extension://abc/background.js:1:2)\n    at a.ts:3:1" })], none);
        expect(g.problems).toEqual([{ severity: "error", kind: "compile", message: "SyntaxError: Unexpected token\n    at a.ts:3:1", line: 3, column: 1 }]);
    });

    it("rules errors: one problem each", () => {
        const [g] = collectProblems([script("a", { ruleErrors: ["onRequest #1: bad", "onRequest #2: worse"] })], none);
        expect(g.problems.map((p) => [p.kind, p.severity, p.message])).toEqual([
            ["rules", "error", "onRequest #1: bad"],
            ["rules", "error", "onRequest #2: worse"],
        ]);
    });

    it("runtime error: count/time prefix, dismissible", () => {
        const [g] = collectProblems([script("a", { runtimeError: { message: "TypeError: boom", at: Date.now(), count: 3 } })], none);
        expect(g.problems).toHaveLength(1);
        expect(g.problems[0]).toMatchObject({ kind: "runtime", severity: "error", dismissible: true });
        expect(g.problems[0].message).toMatch(/^Runtime error \(3×, last at .+\): TypeError: boom$/);
        const [one] = collectProblems([script("a", { runtimeError: { message: "x", at: Date.now(), count: 1 } })], none);
        expect(one.problems[0].message).toMatch(/^Runtime error \(at .+\): x$/);
    });

    it("stored type errors (no editor model): line parsed", () => {
        const [g] = collectProblems([script("a", { typeErrors: ["line 7: Type 'string' is not assignable to type 'number'.", "odd"] })], none);
        expect(g.problems).toEqual([
            { severity: "error", kind: "ts", message: "odd", line: 1 },
            { severity: "error", kind: "ts", message: "Type 'string' is not assignable to type 'number'.", line: 7 },
        ]);
    });

    it("live markers override the stored type errors of a script with a model", () => {
        const live = new Map<string, ProblemMarker[]>([
            ["a", [{ severity: "warning", message: "unused", line: 2, column: 5 }]],
            ["b", []],
        ]);
        const groups = collectProblems([script("a", { typeErrors: ["line 9: stale"] }), script("b", { typeErrors: ["line 1: fixed already"] }), script("c", { typeErrors: ["line 4: saved"] })], live);
        expect(groups.map((g) => g.id)).toEqual(["a", "c"]);
        expect(groups[0].problems).toEqual([{ severity: "warning", kind: "ts", message: "unused", line: 2, column: 5 }]);
        expect(groups[1].problems[0]).toMatchObject({ line: 4, message: "saved" });
    });

    it("route warnings are warnings", () => {
        const [g] = collectProblems([script("a", { routeWarnings: ['onResponseBody: strategy "rules" can\'t do this'] })], none);
        expect(g.problems).toEqual([{ severity: "warning", kind: "route", message: 'onResponseBody: strategy "rules" can\'t do this', line: 1 }]);
    });

    it("every problem points at a line: frame, handler registration, syntax position, else line 1", () => {
        const routes = [
            { kind: "onRequest", index: 0, line: 4 },
            { kind: "onRequest", index: 1, line: 9 },
            { kind: "onResponseBody", index: 0, line: 12 },
        ];
        const [g] = collectProblems(
            [
                script("a", {
                    routes,
                    ruleErrors: ["onRequest #2: rules are fixed"],
                    routeWarnings: ["onResponseBody #1: never runs", "onDocument #1: unknown handler"],
                    runtimeError: { message: "[a] TypeError: x\n    at handler (a:17:3)", at: Date.now(), count: 1 },
                }),
            ],
            none
        );
        const at = (kind: string, text: string) => g.problems.find((p) => p.kind === kind && p.message.includes(text));
        expect(at("rules", "rules are fixed")).toMatchObject({ line: 9 });
        expect(at("route", "never runs")).toMatchObject({ line: 12 });
        expect(at("route", "unknown handler")).toMatchObject({ line: 1 });
        expect(at("runtime", "TypeError")).toMatchObject({ line: 17, column: 3 });
        // raw eval frames (stored compile errors) are past the 3 wrapper lines
        const raw = "Error: top\n    at hook (<anonymous>:2504:6)\n    at eval (tangitweak-script:///b:7:9)\n    at new Function (<anonymous>)";
        expect(collectProblems([script("b", { error: raw })], none)[0].problems[0]).toMatchObject({ kind: "compile", line: 4, column: 9 });
        // the script's own frame, not an imported library's (and the message shows source positions)
        const viaLib = "Error: top\n    at f (tangitweak-script:///lib/u.ts:9:2)\n    at eval (tangitweak-script:///main.ts:5:3)";
        const p = collectProblems([script("m", { name: "main.ts", error: viaLib })], none)[0].problems[0];
        expect(p).toMatchObject({ line: 2, column: 3 });
        expect(p.message).toBe("Error: top\n    at f (lib/u.ts:6:2)\n    at main.ts:2:3");
        const fmt = "[main.ts] onPage: Error: x\n    at f (lib/u.ts:6:2)\n    at main.ts:2:3";
        expect(collectProblems([script("n", { name: "main.ts", runtimeError: { message: fmt, at: 0, count: 1 } })], none)[0].problems[0]).toMatchObject({ line: 2, column: 3 });
        expect(collectProblems([script("c", { error: "SyntaxError: Unexpected token (line 6)" })], none)[0].problems[0]).toMatchObject({ line: 6 });
        // no position at all: the first live error, else line 1
        const live = new Map<string, ProblemMarker[]>([["d", [{ severity: "error", message: "';' expected.", line: 5, column: 2 }]]]);
        expect(collectProblems([script("d", { error: "SyntaxError: odd" })], live)[0].problems.find((p) => p.kind === "compile")).toMatchObject({ line: 5 });
        expect(collectProblems([script("e", { error: "SyntaxError: odd" })], none)[0].problems[0]).toMatchObject({ line: 1 });
    });

    it("with the source: ranges on the URL pattern, the registration, the thrown-at token", () => {
        const pat = "https://a.test/:p+/:name";
        const code = ["// x", "import { tweak } from 'tangitweak'; tweak.onRequest({", `    url: ${JSON.stringify(pat)},`, '    strategy: "rules",', "}, () => ({ block: true }));", "", '  tweak.onResponseBody({ url: "*://b.test/*", strategy: "helper" }, (c, b) => b);', "const v = boom();"].join("\n");
        const routes = [
            { kind: "onRequest", index: 0, line: 2, url: [pat] },
            { kind: "onResponseBody", index: 0, line: 7, url: ["*://b.test/*"] },
        ];
        const [g] = collectProblems(
            [
                script("a", {
                    code,
                    routes,
                    ruleErrors: [`onRequest #1: url pattern "${pat}" is too complex for a rule`],
                    routeWarnings: ["onResponseBody #1: never runs"],
                    runtimeError: { message: "[a] TypeError: x\n    at a:8:11", at: Date.now(), count: 1 },
                }),
            ],
            none
        );
        const of = (kind: string) => g.problems.find((p) => p.kind === kind)!;
        expect(of("rules")).toMatchObject({ line: 3, column: 11, endLine: 3, endColumn: 11 + pat.length });
        expect(of("route")).toMatchObject({ line: 7, column: 3, endColumn: code.split("\n")[6].length + 1 });
        expect(of("runtime")).toMatchObject({ line: 8, column: 11, endColumn: 15 });
        // stale meta (no stored lines): the Nth tt.<kind>( call in the source
        const [stale] = collectProblems([script("b", { code, routes: routes.map(({ line, ...r }) => r), routeWarnings: ["onResponseBody #1: never runs"] })], none);
        expect(stale.problems[0]).toMatchObject({ line: 7, column: 3 });
        // a pattern held in a constant above the registration
        const code2 = [`const P = ${JSON.stringify(pat)};`, "import { tweak } from 'tangitweak'; tweak.onRequest({ url: P, strategy: \"rules\" }, () => ({ block: true }));"].join("\n");
        const [c] = collectProblems([script("c", { code: code2, routes: [{ kind: "onRequest", index: 0, line: 2, url: [pat] }], ruleErrors: [`onRequest #1: url pattern "${pat}" is too complex`] })], none);
        expect(c.problems[0]).toMatchObject({ line: 1, column: 12, endColumn: 12 + pat.length });
    });

    it("places a library's handler (\"onPage #1 (lib)\") at the script's call of the library", () => {
        const code = [`import { install } from "./lib";`, `import { tweak } from "tangitweak"; tweak.onPage("*", () => {});`, `install();`].join("\n");
        const routes = [
            { kind: "onDocument", api: "onPage", index: 0, line: 2, url: ["*"] },
            { kind: "onDocument", api: "onPage", index: 1, n: 0, lib: "lib", line: 3, url: ["*"] },
        ];
        const at = (w: string) => collectProblems([script("a", { code, routes, routeWarnings: [w] })], none)[0].problems[0];
        expect(at("onPage #1 (lib): x")).toMatchObject({ line: 3 });
        expect(at("onPage #1: x")).toMatchObject({ line: 2 });
        // no stored line: not the script's own Nth call
        expect(collectProblems([script("a", { code, routes: [{ ...routes[1], line: undefined }], routeWarnings: ["onPage #1 (lib): x"] })], none)[0].problems[0].line).not.toBe(2);
    });

    it("sorts errors before warnings, then by line/column", () => {
        const live = new Map<string, ProblemMarker[]>([
            [
                "a",
                [
                    { severity: "warning", message: "w1", line: 1, column: 1 },
                    { severity: "error", message: "e9", line: 9, column: 1 },
                    { severity: "error", message: "e3b", line: 3, column: 8 },
                    { severity: "error", message: "e3a", line: 3, column: 2 },
                ],
            ],
        ]);
        const [g] = collectProblems([script("a", { routeWarnings: ["r"], ruleErrors: ["onRequest #1: x"] })], live);
        expect(g.problems.map((p) => p.message)).toEqual(["onRequest #1: x", "e3a", "e3b", "e9", "r", "w1"]);
    });

    it("keeps explorer order; settings.json first", () => {
        const groups = collectProblems([script("z", { error: "bad" }), script("a", { error: "bad" })], none, [{ severity: "error", message: "unknown key", line: 4, column: 3 }]);
        expect(groups.map((g) => [g.id, g.label, g.file])).toEqual([
            [SETTINGS_GROUP.id, "settings.json", "settings"],
            ["z", "z.ts", "ts"],
            ["a", "a.ts", "ts"],
        ]);
        expect(groups[0].problems).toEqual([{ severity: "error", kind: "settings", message: "unknown key", line: 4, column: 3 }]);
    });

    it("a compile-broken script's stored type errors are ignored; its live markers aren't", () => {
        expect(collectProblems([script("a", { error: "bad", typeErrors: ["line 1: x"] })], none)[0].problems.map((p) => p.kind)).toEqual(["compile"]);
        const live = new Map([["a", [{ severity: "error" as const, message: "';' expected.", line: 2, column: 4 }]]]);
        expect(collectProblems([script("a", { error: "bad" })], live)[0].problems.map((p) => p.kind)).toEqual(["compile", "ts"]);
    });
});

describe("problemCounts / filterProblems", () => {
    const groups = collectProblems(
        [script("alpha", { error: "Boom", routeWarnings: ["helper down"] }), script("beta", { ruleErrors: ["onRequest #1: nope"], routeWarnings: ["x", "y"] })],
        none
    );

    it("counts errors and warnings across groups", () => {
        expect(problemCounts(groups)).toEqual({ errors: 2, warnings: 3, hints: 0 });
        expect(problemCounts([])).toEqual({ errors: 0, warnings: 0, hints: 0 });
    });

    it("filters by message or file name, case-insensitively", () => {
        expect(filterProblems(groups, "")).toBe(groups);
        expect(filterProblems(groups, "HELPER").map((g) => [g.id, g.problems.length])).toEqual([["alpha", 1]]);
        expect(filterProblems(groups, "beta.TS").map((g) => [g.id, g.problems.length])).toEqual([["beta", 3]]);
        expect(filterProblems(groups, "zzz")).toEqual([]);
    });
});

describe("ProblemsBadge", () => {
    it("mirrors the current counts; reset() doesn't clear them", () => {
        const b = new ProblemsBadge();
        expect(b.empty).toBe(true);
        b.set({ errors: 2, warnings: 1 });
        expect(b.counts).toEqual([["error", 2], ["warn", 1]]);
        expect(b.title).toBe("2 errors, 1 warning in Problems");
        b.reset();
        expect(b.empty).toBe(false);
        b.set({ errors: 0, warnings: 3 });
        expect(b.title).toBe("3 warnings in Problems");
        b.set({ errors: 0, warnings: 0 });
        expect(b.empty).toBe(true);
    });
});

describe("settingsLink", () => {
    it("finds the settings section a message points at", () => {
        const msg = `strategy "helper" — the local helper isn't connected (Settings → Local helper); these handlers don't run until it is`;
        const link = settingsLink(msg)!;
        expect(link).toMatchObject({ text: "Settings → Local helper", section: "settings-sec-helper" });
        expect(msg.slice(link.at, link.at + link.text.length)).toBe(link.text);
    });
    it("is null when there is no settings reference", () => {
        expect(settingsLink("Unexpected token")).toBeNull();
    });
});

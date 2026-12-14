// The onSite / onPage / onOverlay typings (tt-api.d.ts): handles infer the other
// side's functions both ways. The expectTypeOf block is checked by
// `npm run typecheck`; the negative cases compile snippets here.
import { describe, it, expect, expectTypeOf } from "vitest";
import { readFileSync } from "node:fs";
import ts from "typescript";

// never called: a script's `tweak` comes from `import { tweak } from "tangitweak"`
function typings(tweak: TangiTweak.Tweak) {
    const page = tweak.onPage("*://example.com/*", () => ({
        count: (sel: string) => document.querySelectorAll(sel).length,
        later: async (n: number) => ({ n }),
    }));
    expectTypeOf(page.count).toEqualTypeOf<(sel: string) => Promise<number>>();
    expectTypeOf(page.later).parameters.toEqualTypeOf<[n: number]>();
    expectTypeOf(page.later).returns.resolves.toEqualTypeOf<{ n: number }>();
    // @ts-expect-error a wrong argument type
    void page.count(1);
    // @ts-expect-error no such function
    void page.nope();

    const site = tweak.onSite("*://example.com/*", () => ({ flags: () => ({ a: true }) }));
    expectTypeOf(site.flags).toEqualTypeOf<() => Promise<{ a: boolean }>>();

    const overlay = tweak.onOverlay({ url: "*://example.com/*" }, (ctx) => {
        expectTypeOf(ctx.url).toBeString();
        expectTypeOf(ctx.onNavigate).toEqualTypeOf<(fn: (url: string) => void) => () => void>();
        const off: () => void = ctx.shortcut("Mod+K", async () => {}, { priority: "after-page" });
        off();
        // @ts-expect-error an unknown priority
        ctx.shortcut("Alt+K", () => {}, { priority: "first" });
        return { picked: (tag: string, at: { x: number; y: number }) => tag.length + at.x };
    });
    expectTypeOf(overlay.picked).toEqualTypeOf<(tag: string, at: { x: number; y: number }) => Promise<number>>();

    // handlers returning nothing, a string or an element still compile, and expose nothing
    const none = tweak.onPage("*", () => {});
    expectTypeOf(none).toEqualTypeOf<{}>();
    const str = tweak.onPage("*", () => "hi");
    expectTypeOf(str).toEqualTypeOf<{}>();
    const el = tweak.onPage("*", () => document.body);
    expectTypeOf(el).toEqualTypeOf<{}>();
    // from: "page" fetch options type-check
    void tweak.fetch("/api", { from: "page", bypass: true });
}
void typings;

const DTS = readFileSync(new URL("../src/types/tt-api.d.ts", import.meta.url), "utf8");

function errorsOf(snippet: string): string[] {
    const files: Record<string, string> = { "/tt-api.d.ts": DTS, "/snippet.ts": `export {};\n${snippet}` };
    const options: ts.CompilerOptions = { strict: true, noEmit: true, target: ts.ScriptTarget.ES2020, lib: ["lib.es2020.d.ts", "lib.dom.d.ts"], types: [], skipLibCheck: true };
    const host = ts.createCompilerHost(options);
    const getSourceFile = host.getSourceFile;
    host.getSourceFile = (name, lang, ...rest) => (name in files ? ts.createSourceFile(name, files[name], lang) : getSourceFile.call(host, name, lang, ...rest));
    host.fileExists = ((exists) => (name: string) => name in files || exists(name))(host.fileExists);
    host.readFile = ((read) => (name: string) => files[name] ?? read(name))(host.readFile);
    const program = ts.createProgram(["/tt-api.d.ts", "/snippet.ts"], options, host);
    return ts.getPreEmitDiagnostics(program, program.getSourceFile("/snippet.ts")).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
}

describe('import { tweak } from "tangitweak" typings', () => {
    it("is the scripting API, with unnamed tab/page/site stores and an ID for globalStore", () => {
        expect(
            errorsOf(`
import { tweak } from "tangitweak";
const cfg = tweak.params({ on: { type: "boolean", default: true } });
const g = tweak.globalStore("seen-items", { n: 0 }, { persist: false });
const tab = tweak.tabStore({ open: false });
const page = tweak.pageStore({ hits: 0 });
const flags = tweak.siteStore({ seen: false });
const site = tweak.onSite("*", () => ({ title: () => document.title }));
tweak.onOverlay("*", async () => { const t: string = await site.title(); g.n++; tab.open = !page.hits; flags.seen = cfg.on; });
tweak.onRequest({ url: "*://a.com/*", strategy: "helper" }, () => (tweak.isMV3 ? { block: true } : undefined));
tweak.log(tweak.storage, tweak.fetch);
`)
        ).toEqual([]);
    });

    it("has no metadata or defineParam, and no `tt` global; the unnamed stores take no name", () => {
        expect(errorsOf(`tt.onPage("*", () => {});`)).toHaveLength(1);
        expect(errorsOf(`import { tweak } from "tangitweak";
tweak.metadata({ name: "x" });`)).toHaveLength(1);
        expect(errorsOf(`import { tweak } from "tangitweak";
tweak.defineParam("x", { type: "string" });`)).toHaveLength(1);
        expect(errorsOf(`import { tweak } from "tangitweak";
tweak.pageStore("x", {});`)).toHaveLength(1);
        expect(errorsOf(`import { tweak } from "tangitweak";
const s: { a: number } = tweak.tabStore({ a: "x" });`)).toHaveLength(1);
    });

    it("a store holds JSON: a Date, Map, Set or nested function doesn't type-check; interfaces, optional fields, methods and getters do", () => {
        expect(
            errorsOf(`import { tweak } from "tangitweak";
interface Item { id: number; title?: string; tags: string[] }
const s = tweak.globalStore("s", { items: [] as Item[], sel: undefined as string | undefined, at: "", n: 0, bump() { s.n++; }, get double(): number { return s.n * 2; }, get half() { return this.n / 2; } });
s.items.push({ id: 1, tags: [] });
s.sel = undefined;
const p = tweak.pageStore({ any: null as unknown, raw: {} as any });`)
        ).toEqual([]);
        for (const bad of [`tweak.globalStore("s", { at: new Date() })`, `tweak.tabStore({ m: new Map<string, number>() })`, `tweak.pageStore({ list: [new Set<number>()] })`, `tweak.siteStore({ o: { fn: () => 1 } })`, `tweak.globalStore("s", { when: null as Date | null })`])
            expect(errorsOf(`import { tweak } from "tangitweak";\n${bad};`).join("\n")).toMatch(/not JSON/);
        expect(errorsOf(`import { tweak } from "tangitweak";\nconst s = tweak.globalStore("s", { at: "" });\ns.at = new Date();`)).toHaveLength(1);
    });
});

describe("onSite / onPage / onOverlay typings", () => {
    it("infers argument and result types both ways", () => {
        expect(
            errorsOf(`import { tweak } from "tangitweak"; 
const page = tweak.onPage("*", () => ({ count: (sel: string) => 1 }));
const site = tweak.onSite("*", () => ({ title: () => document.title }));
tweak.onOverlay("*", async () => { const n: number = await page.count("a"); const t: string = await site.title(); return { picked: (t: string) => t }; });
`)
        ).toEqual([]);
    });

    it("a wrong argument, a missing function or a wrong result type fails", () => {
        expect(errorsOf(`import { tweak } from "tangitweak"; const page = tweak.onPage("*", () => ({ count: (sel: string) => 1 }));\nvoid page.count(1);`)).toHaveLength(1);
        expect(errorsOf(`import { tweak } from "tangitweak"; const page = tweak.onPage("*", () => ({ count: (sel: string) => 1 }));\nvoid page.nope();`)).toHaveLength(1);
        expect(errorsOf(`import { tweak } from "tangitweak"; const page = tweak.onPage("*", () => ({ count: (sel: string) => 1 }));\nasync function f() { const s: string = await page.count("a"); }`)).toHaveLength(1);
    });

    it("routes take a pattern or { url, exclude, when }; the removed options don't type-check", () => {
        expect(errorsOf(`import { tweak } from "tangitweak"; tweak.onSite({ url: "*", exclude: "*://a/*", when: "document_start" }, () => {});\ntweak.onPage(["*://a/*", "*://b/*"], () => {});\ntweak.onOverlay({ url: "*", when: "document_idle" }, () => {});`)).toEqual([]);
        expect(errorsOf(`import { tweak } from "tangitweak"; tweak.onPage({ url: "*", js: "page" }, () => {});`)).toHaveLength(1);
        expect(errorsOf(`import { tweak } from "tangitweak"; tweak.onPage({ url: "*", dom: "overlay" }, () => {});`)).toHaveLength(1);
        expect(errorsOf(`import { tweak } from "tangitweak"; tweak.onSite({ url: "*", unsafe: true }, () => {});`)).toHaveLength(1);
        expect(errorsOf(`import { tweak } from "tangitweak"; tweak.onPage({ url: "*", when: "later" }, () => {});`)).toHaveLength(1);
        expect(errorsOf(`import { tweak } from "tangitweak"; tweak.onPage("*", (ctx) => void ctx.evaluate(() => 1));`)).toHaveLength(1);
    });

    it("handlers returning nothing, a string or an Element still compile", () => {
        expect(errorsOf(`import { tweak } from "tangitweak"; tweak.onPage("*", () => {});\ntweak.onSite("*", () => "x");\ntweak.onPage("*", () => document.body);\ntweak.onOverlay("*", async () => {});`)).toEqual([]);
    });

    it("ctx.onNavigate is in every page world; ctx.shortcut isn't in onSite; navigation is typed", () => {
        expect(errorsOf(`import { tweak } from "tangitweak"; tweak.onOverlay("*", (ctx) => { const off: () => void = ctx.onNavigate((u: string) => {}); off(); ctx.shortcut("Alt+K", () => {}); });`)).toEqual([]);
        expect(errorsOf(`import { tweak } from "tangitweak"; tweak.onPage({ url: "*", navigation: "match" }, (ctx) => { ctx.onNavigate(() => {}); }); tweak.onSite({ url: "*", navigation: "every" }, (ctx) => { ctx.onNavigate(() => {}); });`)).toEqual([]);
        expect(errorsOf(`import { tweak } from "tangitweak"; tweak.onPage({ url: "*", navigation: "always" }, () => {});`)).toHaveLength(1);
        expect(errorsOf(`import { tweak } from "tangitweak"; tweak.onSite("*", (ctx) => { ctx.shortcut("Alt+K", () => {}); });`)).toHaveLength(1);
    });
});

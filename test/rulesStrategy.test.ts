import { describe, it, expect, vi, beforeEach } from "vitest";
import { normalizeRoute } from "../src/shared/route";

let rev = 0;
const infos: string[] = [];
vi.mock("../src/background/compileHost", () => ({
    probeRules: vi.fn(async () => ({
        s1: { rules: [{ route: normalizeRoute("onRequest", { url: "*://a.test/*", strategy: "rules" }, 0), specs: [{ pattern: "*://a.test/*", action: { type: "block" }, condition: { regexFilter: "^https?://a\\.test/" } }] }], errors: [] },
    })),
}));
vi.mock("../src/background/engine/stores", () => ({
    storeOwner: { init: async () => ({ s1: { docks: { rev: ++rev, data: {} } } }), tabsOf: async () => [] },
}));
vi.mock("../src/background/engine/logs", () => ({ log: vi.fn(), setScriptRuleErrors: vi.fn(async () => {}) }));
vi.mock("../src/shared/debugLog", async (orig) => ({
    ...(await orig<any>()),
    dlogLevel: (_tag: string, level: string, msg: string) => level === "info" && infos.push(msg),
}));

const { RulesStrategy } = await import("../src/background/engine/strategies/rulesStrategy");

let live: any[] = [];
const update = vi.fn((a: any, cb: () => void) => {
    live = live.filter((r) => !(a.removeRuleIds || []).includes(r.id)).concat(a.addRules || []);
    cb();
});
beforeEach(() => {
    live = [];
    infos.length = 0;
    update.mockClear();
    const session: Record<string, any> = {};
    (globalThis as any).chrome = {
        runtime: {},
        declarativeNetRequest: { getSessionRules: (cb: (r: any[]) => void) => cb(live), updateSessionRules: update },
        storage: { session: { get: async (k: string) => ({ [k]: session[k] }), set: async (v: any) => Object.assign(session, v), remove: async () => {} } },
    };
});

const script = {
    id: "s1",
    enabled: true,
    code: "",
    createdAt: 1,
    updatedAt: 1,
    error: null,
    meta: { name: "bonsai/index.tsx", match: [], active: true, routes: [normalizeRoute("onRequest", { url: "*://a.test/*", strategy: "rules" }, 0)] },
} as any;

describe("RulesStrategy", () => {
    it("a reload that fails (the sandbox didn't answer) is tried again until the rules are in", async () => {
        const { probeRules } = await import("../src/background/compileHost");
        vi.mocked(probeRules).mockResolvedValueOnce(null as any);
        const r = new RulesStrategy();
        await r.reload([script]);
        expect(live).toHaveLength(0);
        await new Promise((res) => setTimeout(res, 1300));
        expect(live).toHaveLength(1);
    });

    it("a store write that doesn't change the rules leaves them alone and logs nothing", async () => {
        const r = new RulesStrategy();
        await r.reload([script]);
        await r.reload([script]); // a new store rev: the probe re-runs
        await r.reload([script]);
        expect(update).toHaveBeenCalledTimes(1);
        expect(infos).toEqual(['1 session rule(s) active for "bonsai/index.tsx"']);
        expect(live).toHaveLength(1);
    });

    it("a store write that changes the rules applies them", async () => {
        const r = new RulesStrategy();
        await r.reload([script]);
        const { probeRules } = await import("../src/background/compileHost");
        vi.mocked(probeRules).mockResolvedValueOnce({});
        await r.reload([script]);
        expect(update).toHaveBeenCalledTimes(2);
        expect(live).toHaveLength(0);
    });

    it("ignores unrelated script edits and unrelated storeChanged notifications", async () => {
        const { probeRules } = await import("../src/background/compileHost");
        const { storeOwner } = await import("../src/background/engine/stores");
        const fixedRev = rev;
        vi.spyOn(storeOwner, "init").mockImplementation(async (ids) => Object.fromEntries(ids.map((id) => [id, { docks: { rev: fixedRev, data: {} } }])));
        vi.mocked(probeRules).mockClear();

        const unrelated = {
            id: "s2",
            enabled: true,
            code: `export const v = 1;`,
            createdAt: 1,
            updatedAt: 1,
            error: null,
            meta: { name: "other.ts", match: [], active: true, routes: [] },
        } as any;

        const r = new RulesStrategy();
        await r.reload([script, unrelated]);
        expect(probeRules).toHaveBeenCalledTimes(1);

        // editing an unrelated script does not invalidate rulesStrategy cache
        await r.reload([script, { ...unrelated, code: `export const v = 2;`, updatedAt: 2 }]);
        expect(probeRules).toHaveBeenCalledTimes(1);

        // storeChanged for an unrelated script does not schedule a re-probe
        vi.useFakeTimers();
        r.storeChanged("s2");
        await vi.advanceTimersByTimeAsync(1000);
        vi.useRealTimers();
        expect(probeRules).toHaveBeenCalledTimes(1);
    });

    it("a store write while probing gets a probe that reads it; one that probe makes itself doesn't loop", async () => {
        const { probeRules } = await import("../src/background/compileHost");
        const { storeOwner } = await import("../src/background/engine/stores");
        // each write is a new rev
        vi.spyOn(storeOwner, "init").mockImplementation(async (ids) => Object.fromEntries(ids.map((id) => [id, { docks: { rev: ++rev, data: {} } }])));
        const r = new RulesStrategy();
        // e.g. Tab A's overlay sets tab.staging while the rules of its new tab are probed
        const writes = vi.fn(() => r.storeChanged("s1"));
        vi.mocked(probeRules).mockClear();
        vi.mocked(probeRules).mockImplementation(async () => (writes(), {}));
        vi.useFakeTimers();
        try {
            await r.reload([script]);
            expect(probeRules).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(1000);
            expect(probeRules).toHaveBeenCalledTimes(2);
            await vi.advanceTimersByTimeAsync(5000);
            expect(probeRules).toHaveBeenCalledTimes(2);
            // later writes re-probe as before
            vi.mocked(probeRules).mockImplementation(async () => ({}));
            r.storeChanged("s1");
            await vi.advanceTimersByTimeAsync(1000);
            expect(probeRules).toHaveBeenCalledTimes(3);
        } finally {
            vi.useRealTimers();
            vi.mocked(probeRules).mockReset();
        }
    });
});

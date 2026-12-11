// @vitest-environment happy-dom
import { describe, it, expect, afterEach, vi } from "vitest";
import * as React from "react";
import * as ReactDOM from "react-dom";
import * as ReactDOMClient from "react-dom/client";
import * as JsxRuntime from "react/jsx-runtime";
import "../src/shared/transpile";
import { endpointPair, type Endpoint, type OverlayInit } from "../src/shared/wire";
import { StoreOwner, type StoreOwnerDeps } from "../src/background/engine/storeOwner";
import { startOverlay, type OverlayEnv, type OverlayRuntime } from "../src/overlay/overlayRuntime";
import { clipPathFor, collectRects, normalizeRects, watchRects, MAX_RECTS, type Rect } from "../src/shared/overlayRects";
import { ensureBuiltins, setBuiltinLoader } from "../src/shared/builtins";
import { DisconnectedError, type RpcCall, type RpcResult } from "../src/shared/rpc";
import { toWireResponse } from "../src/shared/ttFetch";
import { ReplicaHub } from "../src/shared/storeReplica";

const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

function memDeps(): StoreOwnerDeps {
    const storage = new Map<string, Record<string, any>>();
    return {
        storageAll: async (s) => structuredClone(storage.get(s) ?? {}),
        storageSet: async (s, k, v) => {
            const o = storage.get(s) ?? {};
            o[k] = structuredClone(v);
            storage.set(s, o);
        },
        sessionGet: async () => undefined,
        sessionSet: async () => {},
        persistDelayMs: 1,
        sessionDelayMs: 1,
    };
}

interface Harness {
    rt: OverlayRuntime;
    bridge: Endpoint;
    owner: StoreOwner;
    logs: { level: string; msg: string }[];
    pageFetches: { url: string; method: string; credentials?: string; bypass: boolean }[];
    bgFetches: string[];
    calls: RpcCall[];
    rects: Rect[][];
    storage: Map<string, any>;
    /** shortcut.add / shortcut.remove as the bridge got them */
    keys: string[];
}

let running: OverlayRuntime[] = [];
afterEach(() => {
    for (const r of running) r.stop();
    running = [];
    document.body.innerHTML = "";
    document.head.innerHTML = "";
});

/** an overlay frame wired to a fake bridge (the L3 provider) */
async function start(code: string, over: Partial<OverlayInit> = {}, envOver: Partial<OverlayEnv> = {}): Promise<Harness> {
    const [frame, bridge] = endpointPair();
    const owner = new StoreOwner(memDeps());
    const h: Omit<Harness, "rt"> = { bridge, owner, logs: [], pageFetches: [], bgFetches: [], calls: [], rects: [], storage: new Map(), keys: [] };
    // the store ops go to the owner, as the bridge relays them over L2
    owner.attach(bridge, { all: false });
    bridge.handle("pagefetch", async ({ request, bypass }) => {
        h.pageFetches.push({ url: request.url, method: request.method, credentials: request.credentials, bypass });
        return toWireResponse(new Response(JSON.stringify({ from: "page", url: request.url }), { headers: { "content-type": "application/json" } }));
    });
    bridge.handle("fetch", async ({ request }) => {
        h.bgFetches.push(request.url);
        return toWireResponse(new Response("bg"));
    });
    bridge.handle("storage.get", async ({ key }) => ({ value: h.storage.get(key) }));
    bridge.handle("storage.set", async ({ key, value }) => (h.storage.set(key, value), {}));
    bridge.on("log", (a) => h.logs.push(a));
    bridge.on("rpc.call", (c) => h.calls.push(c));
    bridge.on("rects", (a) => h.rects.push(a.rects));
    bridge.on("shortcut.add", (a) => h.keys.push(`add ${a.id} ${a.keys} ${a.priority}`));
    bridge.on("shortcut.remove", (a) => h.keys.push(`remove ${a.id}`));
    const init: OverlayInit = { s: "s1", name: "demo", code, codeHash: "h", routes: [], url: "https://x.com/app/page", params: {}, stores: {}, page: "p1", libs: [], react: false, phase: "document_end", ...over } as OverlayInit;
    const rt = await startOverlay(frame, init, { win: window as any, doc: document, watchRects: false, trustedKey: () => true, ...envOver });
    running.push(rt);
    return { ...h, rt };
}

const answer = (h: Harness, value: any) => h.bridge.push("rpc.result", { cid: h.calls[h.calls.length - 1].cid, ok: true, value });
const callOverlay = (h: Harness, call: Omit<RpcCall, "cid">): Promise<RpcResult> =>
    new Promise((resolve) => {
        const cid = Math.random().toString(36).slice(2);
        h.bridge.on("rpc.result", (r) => r.cid === cid && resolve(r));
        h.bridge.push("rpc.call", { cid, ...call });
    });

describe("overlay runtime", () => {
    it("runs overlay handlers whose route matches, at their `when`; network and onPage registrations stay inert", async () => {
        const h = await start(`import { tweak } from "tangitweak"; 
            tweak.onRequest({ url: "*", strategy: "page" }, () => { throw new Error("network handlers don't run here"); });
            tweak.onPage("*", () => { document.body.dataset.page = "ran"; });
            tweak.onOverlay("*://x.com/*", (ctx) => { document.body.dataset.a = ctx.url; });
            tweak.onOverlay({ url: "*://x.com/*", when: "document_idle" }, () => { document.body.dataset.b = "1"; });
            tweak.onOverlay("*://other.com/*", () => { document.body.dataset.c = "1"; });
        `);
        expect(document.body.dataset.a).toBe("https://x.com/app/page");
        expect(document.body.dataset.b).toBeUndefined();
        expect(document.body.dataset.c).toBeUndefined();
        expect(document.body.dataset.page).toBeUndefined();
        h.bridge.push("when", { phase: "document_idle" });
        await settle();
        expect(document.body.dataset.b).toBe("1");
        expect([...h.rt.ran]).toEqual([0, 1]);
        expect(h.logs.filter((l) => l.level === "error")).toEqual([]);
    });

    it("a save runs its handlers at once, whatever their `when`", async () => {
        const code = `import { tweak } from "tangitweak"; tweak.onOverlay({ url: "*", when: "document_idle" }, () => { document.body.dataset.idle = String(Number(document.body.dataset.idle || 0) + 1); });`;
        const h = await start(code, { phase: "document_start" });
        await settle();
        expect(document.body.dataset.idle).toBeUndefined();
        h.bridge.push("overlay.update", { s: "s1", name: "demo", code: code + "\n// v2", codeHash: "h2", routes: [], url: "https://x.com/app/page", params: {}, stores: {}, page: "p1", libs: [], react: false, phase: "document_start" } as OverlayInit);
        await settle();
        expect(document.body.dataset.idle).toBe("1");
    });

    it("caches unchanged libraries across overlay.update and rolls back atomically when a save throws", async () => {
        const libV1 = { name: "state", src: `let n = 0; exports.ver = "v1"; exports.inits = 1; exports.bump = () => ++n;` };
        const libV2 = { name: "state", src: `let n = 100; exports.ver = "v2"; exports.inits = 1; exports.bump = () => ++n;` };
        const mkEntry = (tag: string, boom = false) =>
            `import { tweak } from "tangitweak"; import { ver, bump } from "./state"; ${boom ? 'throw new Error("bad save");' : ""} tweak.onOverlay("*", () => ({ read: () => "${tag}:" + ver + ":" + bump() }));`;
        const h = await start(mkEntry("e1"), { libs: [libV1] });
        expect((await callOverlay(h, { h: "onOverlay:0", fn: "read", args: [] })).value).toBe("e1:v1:1");

        // Edit entry only: state lib stays cached, counter continues
        const baseUpdate = { s: "s1", name: "demo", routes: [], url: "https://x.com/app/page", params: {}, stores: {}, page: "p1", react: false, phase: "document_end" };
        h.bridge.push("overlay.update", { ...baseUpdate, code: mkEntry("e2"), codeHash: "h2", libs: [libV1] } as OverlayInit);
        await settle();
        expect((await callOverlay(h, { h: "onOverlay:0", fn: "read", args: [] })).value).toBe("e2:v1:2");

        // Failed update where state lib changed AND entry throws: rolls back atomically so previous e2 + libV1 remain intact
        h.bridge.push("overlay.update", { ...baseUpdate, code: mkEntry("e3", true), codeHash: "h3", libs: [libV2] } as OverlayInit);
        await settle();
        expect((await callOverlay(h, { h: "onOverlay:0", fn: "read", args: [] })).value).toBe("e2:v1:3");

        // Next clean update with libV1 still hits the untouched committed cache (counter continues at 4)
        h.bridge.push("overlay.update", { ...baseUpdate, code: mkEntry("e4"), codeHash: "h4", libs: [libV1] } as OverlayInit);
        await settle();
        expect((await callOverlay(h, { h: "onOverlay:0", fn: "read", args: [] })).value).toBe("e4:v1:4");
        h.bridge.push("when", { phase: "document_idle" });
        await settle();
        expect(document.body.dataset.idle).toBe("1");
        delete document.body.dataset.idle;
    });

    it("reports handler errors and compile errors to the script's log", async () => {
        const h = await start(`import { tweak } from "tangitweak"; tweak.onOverlay("*", () => { throw new Error("kaboom"); });`);
        await settle();
        expect(h.logs.some((l) => l.level === "error" && /kaboom/.test(l.msg) && /demo/.test(l.msg))).toBe(true);
        const r = await callOverlay(h, { h: "onOverlay:0", fn: "f", args: [] });
        expect(r.error?.message).toMatch(/not running/);
        const bad = await start(`import { tweak } from "tangitweak"; tweak.onOverlay("*", () => {}`);
        await settle();
        expect(bad.logs.some((l) => l.level === "error" && /compile/.test(l.msg))).toBe(true);
    });

    it("`fetch` and `tweak.fetch` fetch as the page (relative URLs against the page); from: \"background\" goes to the background", async () => {
        const g = await start(`import { tweak } from "tangitweak"; tweak.onOverlay("*", () => ({ go: async () => [await (await fetch("/api/x")).json(), await (await tweak.fetch("https://x.com/y", { method: "POST", body: "b" })).json(), await (await tweak.fetch("https://api.z/q", { from: "background" })).text()] }));`);
        const r = await callOverlay(g, { h: "onOverlay:0", fn: "go", args: [] });
        expect(r.ok).toBe(true);
        expect(r.value).toEqual([{ from: "page", url: "https://x.com/api/x" }, { from: "page", url: "https://x.com/y" }, "bg"]);
        expect(g.pageFetches.map((f) => [f.method, f.url])).toEqual([
            ["GET", "https://x.com/api/x"],
            ["POST", "https://x.com/y"],
        ]);
        expect(g.bgFetches).toEqual(["https://api.z/q"]);
    });

    it("tweak.fetch bypass passes through to the bridge", async () => {
        const g = await start(`import { tweak } from "tangitweak"; tweak.onOverlay("*", () => ({ go: async () => (await tweak.fetch("/raw", { bypass: true })).status }));`);
        expect((await callOverlay(g, { h: "onOverlay:0", fn: "go", args: [] })).value).toBe(200);
        expect(g.pageFetches[0]).toMatchObject({ url: "https://x.com/raw", bypass: true });
    });

    it("stores are replicas of the background's, live both ways", async () => {
        const h = await start(`import { tweak } from "tangitweak"; const st = tweak.globalStore("ui", { on: false, n: 0 });\ntweak.onOverlay("*", () => ({ flip: () => { st.on = !st.on; return st.on; }, read: () => ({ ...st }) }));`);
        await settle();
        expect((await callOverlay(h, { h: "onOverlay:0", fn: "flip", args: [] })).value).toBe(true);
        await settle();
        expect(h.owner.get("s1", "ui")?.data).toEqual({ on: true, n: 0 });
        // another context (the background, another tab) changes it
        const [a, b] = endpointPair();
        h.owner.attach(a, { all: true });
        const other = new ReplicaHub({ ctx: "bg", log: () => {} });
        other.attach(b);
        const st = other.store("s1", "ui", { on: false, n: 0 });
        await settle();
        st.n = 9;
        await settle();
        expect((await callOverlay(h, { h: "onOverlay:0", fn: "read", args: [] })).value).toEqual({ on: true, n: 9 });
    });

    it("its first render sees the snapshot from hello", async () => {
        const h = await start(`import { tweak } from "tangitweak"; const st = tweak.globalStore("ui", { on: false });\ntweak.onOverlay("*", () => { document.body.dataset.on = String(st.on); });`, { stores: { ui: { rev: 3, data: { on: true } } as any } });
        expect(document.body.dataset.on).toBe("true");
        void h;
    });

    it("tweak.storage goes to the script's storage through the bridge", async () => {
        const h = await start(`import { tweak } from "tangitweak"; tweak.onOverlay("*", () => ({ go: async () => { await tweak.storage.set("k", 4); return tweak.storage.get("k"); } }));`);
        expect((await callOverlay(h, { h: "onOverlay:0", fn: "go", args: [] })).value).toBe(4);
        expect(h.storage.get("k")).toBe(4);
    });

    it("ctx.onNavigate fires for in-place navigations, and ctx.url follows", async () => {
        const h = await start(`import { tweak } from "tangitweak"; tweak.onOverlay("*", (ctx) => { const seen = []; const off = ctx.onNavigate((u) => seen.push(u)); return { seen: () => seen, off: () => off() }; });`);
        h.bridge.push("nav", { url: "https://x.com/app/other" });
        await settle();
        expect((await callOverlay(h, { h: "onOverlay:0", fn: "seen", args: [] })).value).toEqual(["https://x.com/app/other"]);
        await callOverlay(h, { h: "onOverlay:0", fn: "off", args: [] });
        h.bridge.push("nav", { url: "https://x.com/app/third" });
        await settle();
        expect((await callOverlay(h, { h: "onOverlay:0", fn: "seen", args: [] })).value).toEqual(["https://x.com/app/other"]);
        // later handlers see the new URL; relative fetches resolve against it
        const g = await start(`import { tweak } from "tangitweak"; tweak.onOverlay({ url: "*", when: "document_idle" }, (ctx) => ({ url: () => ctx.url, f: async () => (await (await fetch("rel")).json()).url }));`);
        g.bridge.push("nav", { url: "https://x.com/b/c" });
        g.bridge.push("when", { phase: "document_idle" });
        await settle();
        expect((await callOverlay(g, { h: "onOverlay:0", fn: "url", args: [] })).value).toBe("https://x.com/b/c");
        expect((await callOverlay(g, { h: "onOverlay:0", fn: "f", args: [] })).value).toBe("https://x.com/b/rel");
    });

    it('navigation: "match" runs the overlay handler while the page URL matches, at its when', async () => {
        const h = await start(
            `import { tweak } from "tangitweak"; tweak.onOverlay({ url: "*://x.com/cart*", navigation: "match", when: "document_idle" }, (ctx) => { const b = document.body.dataset; b.runs = String(Number(b.runs || 0) + 1); ctx.signal.addEventListener("abort", () => (b.ended = "1")); return { url: () => ctx.url }; });`
        );
        const b = document.body.dataset;
        expect(b.runs).toBeUndefined();
        h.bridge.push("nav", { url: "https://x.com/cart" });
        await settle();
        expect(b.runs).toBeUndefined(); // not document_idle yet
        h.bridge.push("when", { phase: "document_idle" });
        await settle();
        expect(b.runs).toBe("1");
        expect((await callOverlay(h, { h: "onOverlay:0", fn: "url", args: [] })).value).toBe("https://x.com/cart");
        h.bridge.push("nav", { url: "https://x.com/cart/2" });
        await settle();
        expect(b.runs).toBe("1");
        h.bridge.push("nav", { url: "https://x.com/app" });
        await settle();
        expect(b.ended).toBe("1");
        h.bridge.push("nav", { url: "https://x.com/cart/3" });
        await settle();
        expect(b.runs).toBe("2");
        expect((await callOverlay(h, { h: "onOverlay:0", fn: "url", args: [] })).value).toBe("https://x.com/cart/3");
    });

    it("calls onPage functions through the bridge (onPage:N), and answers calls into its handles (onOverlay:N)", async () => {
        const h = await start(`import { tweak } from "tangitweak"; const page = tweak.onPage("*", () => ({ count: () => 0 }));\ntweak.onOverlay("*", () => ({ ask: async (sel) => "matches: " + (await page.count(sel)), picked: (t) => "got " + t }));`);
        const asked = callOverlay(h, { h: "onOverlay:0", fn: "ask", args: ["a"] });
        await settle();
        expect(h.calls).toHaveLength(1);
        expect(h.calls[0]).toMatchObject({ h: "onPage:0", fn: "count", args: ["a"] });
        answer(h, 3);
        expect((await asked).value).toBe("matches: 3");
        expect((await callOverlay(h, { h: "onOverlay:0", fn: "picked", args: ["DIV"] })).value).toBe("got DIV");
        expect((await callOverlay(h, { h: "onOverlay:0", fn: "nope", args: [] })).error?.message).toMatch(/no such function/);
    });

    it("calls into a handler that hasn't run yet wait for it", async () => {
        const h = await start(`import { tweak } from "tangitweak"; tweak.onOverlay({ url: "*", when: "document_idle" }, () => ({ ping: () => "pong" }));`);
        const r = callOverlay(h, { h: "onOverlay:0", fn: "ping", args: [] });
        await settle();
        h.bridge.push("when", { phase: "document_idle" });
        expect((await r).value).toBe("pong");
    });

    it("pending calls into onPage code reject with DisconnectedError when the link closes", async () => {
        const h = await start(`import { tweak } from "tangitweak"; const page = tweak.onPage("*", () => ({}));\ntweak.onOverlay("*", () => ({ ask: () => page.count().catch((e) => e.name) }));`);
        const asked = callOverlay(h, { h: "onOverlay:0", fn: "ask", args: [] });
        await settle();
        expect(h.calls).toHaveLength(1);
        // only the overlay's pending calls fail; a client of its own handles is rejected the same way
        const client = h.rt.client;
        const p = client.remote("onPage:0").x().catch((e: any) => e);
        h.bridge.close("the bridge went away");
        expect(await p).toBeInstanceOf(DisconnectedError);
        void asked;
    });

    it("ctx.shortcut registers with the bridge, runs on shortcut.fire and on keys pressed in the frame, and unregisters", async () => {
        const h = await start(`import { tweak } from "tangitweak"; tweak.onOverlay("*", (ctx) => {
            const seen = [];
            const off = ctx.shortcut("Alt+Shift+H", () => seen.push("h"));
            ctx.shortcut("Mod+K", async () => { seen.push("k"); throw new Error("boom"); }, { priority: "after-page" });
            return { seen: () => seen, off: () => off(), bad: (k, p) => { try { ctx.shortcut(k, () => {}, p && { priority: p }); return "ok"; } catch (e) { return e.message; } } };
        });`);
        await settle();
        expect(h.keys).toEqual(["add 1 Alt+Shift+H before-page", "add 2 Mod+K after-page"]);
        h.bridge.push("shortcut.fire", { id: "2" });
        await settle();
        expect((await callOverlay(h, { h: "onOverlay:0", fn: "seen", args: [] })).value).toEqual(["k"]);
        expect(h.logs.some((l) => l.level === "error" && l.msg.includes("ctx.shortcut") && l.msg.includes("boom"))).toBe(true);
        // focus in the frame: it matches its own keys (in its text fields too)
        const e = new KeyboardEvent("keydown", { key: "H", code: "KeyH", altKey: true, shiftKey: true, bubbles: true, cancelable: true });
        document.body.dispatchEvent(e);
        expect(e.defaultPrevented).toBe(true);
        const input = document.body.appendChild(document.createElement("input"));
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "H", code: "KeyH", altKey: true, shiftKey: true, bubbles: true, cancelable: true }));
        input.remove();
        expect((await callOverlay(h, { h: "onOverlay:0", fn: "seen", args: [] })).value).toEqual(["k", "h", "h"]);
        await callOverlay(h, { h: "onOverlay:0", fn: "off", args: [] });
        await settle();
        expect(h.keys[h.keys.length - 1]).toBe("remove 1");
        h.bridge.push("shortcut.fire", { id: "1" });
        document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "H", code: "KeyH", altKey: true, shiftKey: true, bubbles: true, cancelable: true }));
        await settle();
        expect((await callOverlay(h, { h: "onOverlay:0", fn: "seen", args: [] })).value).toEqual(["k", "h", "h"]);
        expect((await callOverlay(h, { h: "onOverlay:0", fn: "bad", args: ["Hyper+K"] })).value).toMatch(/unknown modifier/);
        expect((await callOverlay(h, { h: "onOverlay:0", fn: "bad", args: ["Alt+K", "first"] })).value).toMatch(/priority/);
        // "" (a cleared shortcut param) adds nothing
        expect((await callOverlay(h, { h: "onOverlay:0", fn: "bad", args: [""] })).value).toBe("ok");
        await settle();
        expect(h.keys).toHaveLength(3);
    });

    it('ctx.shortcut: a function returning "pass" leaves a key pressed in the frame to the frame', async () => {
        const h = await start(`import { tweak } from "tangitweak"; tweak.onOverlay("*", (ctx) => {
            let n = 0;
            ctx.shortcut("Alt+P", () => (n++ % 2 ? undefined : "pass"));
        });`);
        await settle();
        const press = () => {
            const e = new KeyboardEvent("keydown", { key: "p", code: "KeyP", altKey: true, bubbles: true, cancelable: true });
            document.body.dispatchEvent(e);
            return e.defaultPrevented;
        };
        expect([press(), press()]).toEqual([false, true]);
    });

    it("overlay.update recompiles in place: handlers run again, claims carry over, the old run's listeners go", async () => {
        const v1 = `import { tweak } from "tangitweak"; tweak.onOverlay("*", (ctx) => {
            ctx.style("b{}");
            const box = ctx.once("box", () => document.body.appendChild(document.createElement("i")));
            box.textContent = "v1";
            ctx.shortcut("Mod+K", () => {});
            return { who: () => "v1" };
        });`;
        const h = await start(v1);
        await settle();
        expect(document.querySelectorAll("i").length).toBe(1);
        const keysBefore = h.keys.length;
        h.bridge.push("overlay.update", { s: "s1", name: "demo", code: v1.replace(/v1/g, "v2"), codeHash: "h2", routes: [], url: "https://x.com/app/page", params: {}, stores: {}, page: "p1", libs: [], react: false, phase: "document_end" } as OverlayInit);
        await settle();
        expect(document.querySelectorAll("i").length).toBe(1);
        expect(document.querySelector("i")!.textContent).toBe("v2");
        expect(document.head.querySelectorAll("style").length).toBe(1);
        expect((await callOverlay(h, { h: "onOverlay:0", fn: "who", args: [] })).value).toBe("v2");
        // the old run's shortcut went; the new run's came
        expect(h.keys.slice(keysBefore).map((k) => k.split(" ")[0])).toEqual(expect.arrayContaining(["remove", "add"]));
        // a broken save keeps the running code
        h.bridge.push("overlay.update", { s: "s1", name: "demo", code: `import { tweak } from "tangitweak"; tweak.onOverlay("*", () => {`, codeHash: "h3", routes: [], url: "https://x.com/app/page", params: {}, stores: {}, page: "p1", libs: [], react: false, phase: "document_end" } as OverlayInit);
        await settle();
        expect((await callOverlay(h, { h: "onOverlay:0", fn: "who", args: [] })).value).toBe("v2");
        expect(document.querySelectorAll("i").length).toBe(1);
        // a save without the handler drops what it claimed
        h.bridge.push("overlay.update", { s: "s1", name: "demo", code: ``, codeHash: "h4", routes: [], url: "https://x.com/app/page", params: {}, stores: {}, page: "p1", libs: [], react: false, phase: "document_end" } as OverlayInit);
        await settle();
        expect(document.head.querySelectorAll("style").length).toBe(0);
    });

    it("reports its visible areas", async () => {
        const h = await start(`import { tweak } from "tangitweak"; tweak.onOverlay("*", () => { document.body.innerHTML = "<button>hi</button>"; });`);
        h.rt.measure();
        await settle();
        expect(h.rects.length).toBeGreaterThan(0);
        expect(Array.isArray(h.rects[0])).toBe(true);
    });

    it("a module's tweak.globalStore and tweak.pageStore are its tweak's (the entry's scriptId)", async () => {
        const libSrc = `import { tweak } from "tangitweak"; export const shared = tweak.globalStore("shared", { count: 1 }, { persist: true }); export const perTab = tweak.pageStore({ tab: "init" });`;
        const h = await start(
            `import { tweak } from "tangitweak"; 
            import { shared, perTab } from "./lib/B";
            tweak.onOverlay("*", () => {
                shared.count = 42;
                perTab.tab = "tab-1";
            });
            `,
            {
                libs: [{ id: "libB", name: "lib/B", src: libSrc }],
            }
        );
        await settle();
        await new Promise((r) => setTimeout(r, 10));
        expect(h.logs).toEqual([]);

        const exported = await h.owner.exportPersisted([
            { id: "s1", name: "demo.tsx" },
            { id: "libB", name: "lib/B.ts" },
        ]);
        expect(exported).toEqual({
            "demo.tsx": {
                shared: { count: 42 },
            },
        });

        const [bgSide, ownerSide] = endpointPair();
        h.owner.attach(ownerSide, { all: true });
        const bgHub = new ReplicaHub({ ctx: "bg" });
        bgHub.prime(await h.owner.init(["s1"], { page: "p1" }));
        bgHub.attach(bgSide);
        const bgShared = bgHub.store("s1", "shared", { count: 0 }, true) as { count: number };
        const bgTab = bgHub.pageStore("s1", "lib/B#0", { tab: "" }, "p1") as { tab: string };
        await settle();
        expect(bgShared.count).toBe(42);
        expect(bgTab.tab).toBe("tab-1");
    });
});

describe("overlay rects", () => {
    it("clips to the viewport, rounds outward, drops empty and contained rects", () => {
        expect(normalizeRects([[10.5, 10.5, 20, 20], [12, 12, 2, 2], [0, 0, 0, 5], [-5, -5, 10, 10], [790, 590, 50, 50]], 800, 600)).toEqual([
            [10, 10, 21, 21],
            [790, 590, 10, 10],
            [0, 0, 5, 5],
        ]);
        expect(normalizeRects([[NaN, 0, 1, 1], [0, 0, Infinity, 1], "x" as any, [1, 2, 3] as any], 800, 600)).toEqual([]);
    });

    it("too many rects become their bounding box", () => {
        const many: Rect[] = Array.from({ length: MAX_RECTS + 1 }, (_, i) => [i * 3, 0, 2, 2]);
        expect(normalizeRects(many, 2000, 600)).toEqual([[0, 0, MAX_RECTS * 3 + 2, 2]]);
    });

    it("clip-path is the union of the rects, nothing when empty", () => {
        expect(clipPathFor([])).toBe("polygon(0 0, 0 0, 0 0)");
        expect(clipPathFor([[1, 2, 3, 4], [10, 10, 5, 5]])).toBe('path("M1 2h3v4h-3zM10 10h5v5h-5z")');
    });

    it("a change is measured right away (what just opened isn't clipped for a debounce), a burst once more at its end", async () => {
        vi.useFakeTimers();
        let n = 0;
        const stop = watchRects(document, window, () => n++);
        try {
            document.body.appendChild(document.createElement("div"));
            await Promise.resolve();
            expect(n).toBe(1);
            document.body.appendChild(document.createElement("div"));
            await Promise.resolve();
            document.body.appendChild(document.createElement("div"));
            await Promise.resolve();
            expect(n).toBe(1);
            await vi.advanceTimersByTimeAsync(30);
            expect(n).toBe(2);
            await vi.advanceTimersByTimeAsync(30);
            expect(n).toBe(2);
        } finally {
            stop();
            vi.useRealTimers();
        }
    });

    it("clips scrolled-out children against overflow-y: auto ancestors while letting position: fixed escape", () => {
        const scroller = document.createElement("div");
        scroller.style.cssText = "overflow-y:auto";
        scroller.getBoundingClientRect = () => ({ left: 100, top: 100, right: 400, bottom: 300, width: 300, height: 200, x: 100, y: 100, toJSON() {} } as DOMRect);

        const clippedChild = document.createElement("button");
        clippedChild.textContent = "below fold";
        clippedChild.getBoundingClientRect = () => ({ left: 110, top: 350, right: 200, bottom: 390, width: 90, height: 40, x: 110, y: 350, toJSON() {} } as DOMRect);

        const partialChild = document.createElement("button");
        partialChild.textContent = "straddles fold";
        partialChild.getBoundingClientRect = () => ({ left: 110, top: 280, right: 200, bottom: 340, width: 90, height: 60, x: 110, y: 280, toJSON() {} } as DOMRect);

        const fixedMenu = document.createElement("div");
        fixedMenu.style.cssText = "position:fixed;background:#fff";
        fixedMenu.getBoundingClientRect = () => ({ left: 200, top: 320, right: 360, bottom: 440, width: 160, height: 120, x: 200, y: 320, toJSON() {} } as DOMRect);

        scroller.append(clippedChild, partialChild, fixedMenu);
        document.body.appendChild(scroller);
        const rects = collectRects(document, window)!;
        expect(rects).toEqual([
            [110, 280, 90, 20],
            [200, 320, 160, 120],
        ]);
    });

    it("watchRects measures immediately on toggle events (HTML popover)", async () => {
        vi.useFakeTimers();
        let n = 0;
        const stop = watchRects(document, window, () => n++);
        try {
            const pop = document.createElement("div");
            document.body.appendChild(pop);
            await vi.advanceTimersByTimeAsync(50);
            const before = n;
            pop.dispatchEvent(new Event("toggle"));
            await Promise.resolve();
            expect(n).toBe(before + 1);
        } finally {
            stop();
            vi.useRealTimers();
        }
    });
});

describe("toast pane runtime", () => {
    async function initReact() {
        setBuiltinLoader(async () => ({ react: React, "react-dom": ReactDOM, "react-dom/client": ReactDOMClient, "react/jsx-runtime": JsxRuntime, "react/jsx-dev-runtime": JsxRuntime }));
        await ensureBuiltins([`import "react";`]);
    }

    it("anchors to pane.rect, engages scroll only past 480px and ignores hidden 0px rect updates", async () => {
        await initReact();
        const sizes: number[] = [];
        const h = await start(
            `import { tweak } from "tangitweak"; tweak.toastPane("card", () => <div className="inner">hello</div>);`,
            { react: true, pane: { name: "card", toast: { id: "t1", data: {}, kind: "info" }, rect: { x: 800, y: 500, width: 320, height: 48, visible: true } } },
        );
        h.bridge.on("pane.size", ({ height }) => sizes.push(height));
        await settle();

        const pane = document.querySelector<HTMLElement>(".tt-pane")!;
        const body = document.querySelector<HTMLElement>(".tt-pane-body")!;
        expect([pane.style.position, pane.style.left, pane.style.top, pane.style.width]).toEqual(["fixed", "800px", "500px", "320px"]);
        expect(pane.style.overflowY).toBe("");

        // simulate > 480px in-flow content and send a moved rect
        body.getBoundingClientRect = () => ({ left: 40, top: 60, right: 360, bottom: 660, width: 320, height: 600, x: 40, y: 60, toJSON() {} } as DOMRect);
        h.bridge.push("pane.rect", { rect: { x: 40, y: 60, width: 320, height: 480, visible: true } });
        await settle();
        expect([pane.style.left, pane.style.top, pane.style.maxHeight, pane.style.overflowY]).toEqual(["40px", "60px", "480px", "auto"]);
        expect(sizes[sizes.length - 1]).toBe(600);

        // folded/hidden rect must not overwrite width to 0px or push a bogus size
        const countBefore = sizes.length;
        h.bridge.push("pane.rect", { rect: { x: 0, y: 0, width: 0, height: 0, visible: false } });
        await settle();
        expect(pane.style.width).toBe("320px");
        expect(sizes.length).toBe(countBefore);

        // repeated pane.rect moves without a height change must not re-send pane.size
        const beforeMoves = sizes.length;
        h.bridge.push("pane.rect", { rect: { x: 80, y: 120, width: 320, height: 480, visible: true } });
        h.bridge.push("pane.rect", { rect: { x: 120, y: 180, width: 320, height: 480, visible: true } });
        await settle();
        expect(sizes.length).toBe(beforeMoves);
    });

    it("ui.onOutsideClick fires on pane.outsideClick and supports unsubscribe", async () => {
        await initReact();
        const code = `
            import { useEffect, useState } from "react";
            import { tweak } from "tangitweak";
            tweak.toastPane("menu", (_t, ui) => {
                const [open, setOpen] = useState(true);
                const [hits, setHits] = useState(0);
                useEffect(() => {
                    if (!open) return;
                    return ui.onOutsideClick(() => { setHits((n) => n + 1); setOpen(false); });
                }, [open]);
                return <div data-open={String(open)} data-hits={String(hits)}>{open ? "MENU-OPEN" : "MENU-CLOSED"}</div>;
            });
        `;
        const h = await start(code, { react: true, pane: { name: "menu", toast: { id: "t1", data: {}, kind: "info" }, rect: { x: 100, y: 100, width: 320, height: 48, visible: true } } });
        await settle();
        expect(document.body.textContent).toContain("MENU-OPEN");

        h.bridge.push("pane.outsideClick", {});
        await settle();
        expect(document.body.textContent).toContain("MENU-CLOSED");
        expect(document.querySelector("[data-hits]")!.getAttribute("data-hits")).toBe("1");

        // unsubscribed after closing: another outside click does not increment hits
        h.bridge.push("pane.outsideClick", {});
        await settle();
        expect(document.querySelector("[data-hits]")!.getAttribute("data-hits")).toBe("1");
    });

    it("in-page shadow pane fires ui.onOutsideClick for page pointerdowns and ignores clicks inside paneRoot", async () => {
        await initReact();
        const host = document.createElement("div");
        const shadow = host.attachShadow({ mode: "closed" });
        document.body.appendChild(host);
        const code = `
            import { useEffect, useState } from "react";
            import { tweak } from "tangitweak";
            tweak.toastPane("shadow", (_t, ui) => {
                const [hits, setHits] = useState(0);
                useEffect(() => ui.onOutsideClick(() => setHits((n) => n + 1)), []);
                return <button id="inside">hits:{hits}</button>;
            });
        `;
        await start(code, { react: true, pane: { name: "shadow", toast: { id: "t1", data: {}, kind: "info" } } }, { paneRoot: shadow });
        await settle();
        const btn = shadow.querySelector<HTMLButtonElement>("#inside")!;
        expect(btn.textContent).toBe("hits:0");

        // click inside the shadow pane: must NOT trigger outside click even if a listener
        // inside the pane calls stopPropagation()
        const stopInside = (e: Event) => e.stopPropagation();
        btn.addEventListener("pointerdown", stopInside);
        btn.dispatchEvent(new Event("pointerdown", { bubbles: true, composed: true }));
        await settle();
        expect(btn.textContent).toBe("hits:0");
        btn.removeEventListener("pointerdown", stopInside);

        // click outside on the host page: MUST trigger outside click
        document.body.dispatchEvent(new Event("pointerdown", { bubbles: true, composed: true }));
        await settle();
        expect(btn.textContent).toBe("hits:1");

        // click outside on a host-page node that calls stopPropagation(): MUST still trigger outside click
        const pageBtn = document.createElement("button");
        pageBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
        document.body.appendChild(pageBtn);
        pageBtn.dispatchEvent(new Event("pointerdown", { bubbles: true, composed: true }));
        await settle();
        expect(btn.textContent).toBe("hits:2");
    });

    it("in-page shadow pane does not fire ui.onOutsideClick when microtasks flush between window and paneRoot capture", async () => {
        await initReact();
        const host = document.createElement("div");
        const shadow = host.attachShadow({ mode: "closed" });
        document.body.appendChild(host);
        // capture listeners registered on window and shadow so we can step native browser dispatch
        // with a microtask flush after each listener (per HTML spec "clean up after running script")
        const winCap: EventListenerOrEventListenerObject[] = [];
        const winBub: EventListenerOrEventListenerObject[] = [];
        const rootCap: EventListenerOrEventListenerObject[] = [];
        const origWinAdd = window.addEventListener.bind(window);
        const origShadowAdd = shadow.addEventListener.bind(shadow);
        const winSpy = vi.spyOn(window, "addEventListener").mockImplementation((type: any, fn: any, opts?: any) => {
            if (type === "pointerdown") (opts === true || opts?.capture ? winCap : winBub).push(fn);
            return origWinAdd(type, fn, opts);
        });
        const shadowSpy = vi.spyOn(shadow, "addEventListener").mockImplementation((type: any, fn: any, opts?: any) => {
            if (type === "pointerdown" && (opts === true || opts?.capture)) rootCap.push(fn);
            return origShadowAdd(type, fn, opts);
        });
        try {
            const code = `
                import { useEffect, useState } from "react";
                import { tweak } from "tangitweak";
                tweak.toastPane("shadow-mt", (_t, ui) => {
                    const [hits, setHits] = useState(0);
                    useEffect(() => ui.onOutsideClick(() => setHits((n) => n + 1)), []);
                    return <button id="inside">hits:{hits}</button>;
                });
            `;
            await start(code, { react: true, pane: { name: "shadow-mt", toast: { id: "t1", data: {}, kind: "info" } } }, { paneRoot: shadow });
            await settle();
            const btn = shadow.querySelector<HTMLButtonElement>("#inside")!;
            expect(btn.textContent).toBe("hits:0");

            const call = (fn: EventListenerOrEventListenerObject, ev: Event) =>
                typeof fn === "function" ? fn(ev) : fn.handleEvent(ev);
            const ev = new Event("pointerdown", { bubbles: true, composed: true });
            // step 1: window capture runs, then microtasks drain (as browsers do between listeners)
            for (const fn of winCap) {
                call(fn, ev);
                await Promise.resolve();
            }
            // step 2: paneRoot capture runs, then microtasks drain
            for (const fn of rootCap) {
                call(fn, ev);
                await Promise.resolve();
            }
            // step 3: window bubble runs
            for (const fn of winBub) {
                call(fn, ev);
                await Promise.resolve();
            }
            await settle();
            expect(btn.textContent).toBe("hits:0");
        } finally {
            winSpy.mockRestore();
            shadowSpy.mockRestore();
        }
    });
});

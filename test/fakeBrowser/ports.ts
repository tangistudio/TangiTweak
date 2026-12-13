/**
 * Message passing for the fake browser:
 * - extension ports (`chrome.runtime.connect` → `Port`), JSON-copied and
 *   delivered on a later task, as Chrome's IPC does
 * - `window.postMessage` as Chrome does it: structured clone, `"/"` as the
 *   sender's origin, transferred `MessagePort`s, and the real sender as `event.source`
 * - `MessageChannel` (happy-dom's is a stub): Node's, closed with the browser
 */
import { MessageChannel as NodeMessageChannel, MessagePort as NodeMessagePort } from "node:worker_threads";
// @ts-ignore: no types for the deep import
import CrossOriginBrowserWindow from "happy-dom/lib/window/CrossOriginBrowserWindow.js";
import { FakeEvent } from "./events";
import { cloneInto, realmOf, realmOfFunction, type Realm } from "./realm";

/** Chrome sends extension messages as JSON: a copy, `undefined` dropped */
export const jsonCopy = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

/** a task later, in order (Chrome delivers each message on its own task) */
export const later = (fn: () => void): void => void setImmediate(fn);

/** what an end of a port belongs to: it goes away with its context */
export interface PortOwner {
    /** runs `fn` with `chrome.runtime.lastError` set to `message` in this context */
    withLastError(message: string | undefined, fn: () => void): void;
    ports: Set<FakePort>;
    /** where its messages are made (its vm context's built-ins) */
    readonly realm: Realm | undefined;
}

/** one end of a `chrome.runtime.Port` */
export class FakePort {
    readonly onMessage = new FakeEvent<(msg: any, port: FakePort) => void>();
    readonly onDisconnect = new FakeEvent<(port: FakePort) => void>();
    /** the ends this one talks to (the opener can reach several listeners) */
    peers: FakePort[] = [];
    connected = true;

    constructor(
        readonly name: string,
        readonly sender: chrome.runtime.MessageSender | undefined,
        readonly owner: PortOwner
    ) {
        owner.ports.add(this);
    }

    postMessage = (msg: unknown): void => {
        if (!this.connected) throw new Error("Attempting to use a disconnected port object");
        const text = JSON.stringify(msg);
        for (const p of this.peers) later(() => p.connected && p.onMessage.dispatch(text === undefined ? undefined : (p.owner.realm ?? globalThis).JSON.parse(text), p));
    };

    disconnect = (): void => {
        if (!this.connected) return;
        this.connected = false;
        this.owner.ports.delete(this);
        for (const p of this.peers) p.peerGone(this, undefined);
        this.peers = [];
    };

    /** the other end went away: with no end left, this one is disconnected too */
    peerGone(peer: FakePort, error: string | undefined): void {
        this.peers = this.peers.filter((p) => p !== peer);
        if (this.peers.length || !this.connected) return;
        this.connected = false;
        this.owner.ports.delete(this);
        later(() => this.owner.withLastError(error, () => this.onDisconnect.dispatch(this)));
    }

    /** the `chrome.runtime.Port` the page sees */
    get api(): chrome.runtime.Port {
        return this as unknown as chrome.runtime.Port;
    }
}

/** connects `opener` to one new end per listening context; none: it disconnects with Chrome's error */
export function link(opener: FakePort, ends: FakePort[]): void {
    if (!ends.length) {
        opener.peerGone(opener, "Could not establish connection. Receiving end does not exist.");
        return;
    }
    opener.peers = [...ends];
    for (const e of ends) e.peers = [opener];
}

// ---- window messaging ----

const channels = new Set<NodeMessagePort>();

/**
 * A page's `MessagePort`: Node's underneath (real structured clone,
 * transferable), with each message made in the realm of the code listening
 * (`onmessage` / `addEventListener` from a page or a world)
 */
export class FakeMessagePort {
    private handler: ((e: any) => void) | null = null;
    private readonly listeners = new Map<unknown, (e: any) => void>();
    constructor(readonly node: NodeMessagePort) {
        channels.add(node);
        // don't keep the test process alive
        node.unref();
    }

    /** the event `fn` gets: data and ports made in `fn`'s realm */
    private eventFor(fn: unknown, e: any): any {
        const realm = realmOfFunction(fn);
        const data = realm ? cloneInto(e.data, realm) : e.data;
        const ports = (e.ports ?? []).map((p: NodeMessagePort) => new FakeMessagePort(p));
        return { type: "message", data, ports, origin: "", lastEventId: "", source: null, target: this, currentTarget: this };
    }

    get onmessage(): ((e: any) => void) | null {
        return this.handler;
    }
    set onmessage(fn: ((e: any) => void) | null) {
        this.handler = fn;
        this.node.onmessage = fn ? (e: any) => fn.call(this, this.eventFor(fn, e)) : null;
        this.node.unref();
    }
    addEventListener(type: string, fn: any): void {
        if (type !== "message" || !fn || this.listeners.has(fn)) return;
        const call = typeof fn === "function" ? fn : (e: any) => fn.handleEvent(e);
        const l = (e: any) => call.call(this, this.eventFor(typeof fn === "function" ? fn : fn.handleEvent, e));
        this.listeners.set(fn, l);
        this.node.addEventListener("message", l as any);
        this.node.unref();
    }
    removeEventListener(type: string, fn: any): void {
        const l = this.listeners.get(fn);
        if (type !== "message" || !l) return;
        this.listeners.delete(fn);
        this.node.removeEventListener("message", l as any);
    }
    postMessage(data: unknown, transfer?: unknown[] | { transfer?: unknown[] }): void {
        const list = (Array.isArray(transfer) ? transfer : (transfer?.transfer ?? [])).map((t) => (t instanceof FakeMessagePort ? t.node : t));
        this.node.postMessage(data, list as any);
    }
    start(): void {
        this.node.start();
    }
    close(): void {
        this.node.close();
    }
}

/** `MessageChannel` for pages (happy-dom's is a stub) */
export class FakeMessageChannel {
    readonly port1: FakeMessagePort;
    readonly port2: FakeMessagePort;
    constructor() {
        const c = new NodeMessageChannel();
        this.port1 = new FakeMessagePort(c.port1);
        this.port2 = new FakeMessagePort(c.port2);
    }
}

export function closeChannels(): void {
    for (const p of channels) p.close();
    channels.clear();
}

// ---- cross-origin windows ----

const views = new WeakMap<object, any>();
/** another origin's window as a page sees it (one per window, as Chrome's WindowProxy): postMessage, closed, and little else */
export function viewOf(target: any): any {
    let v = views.get(target);
    if (!v) views.set(target, (v = new CrossOriginBrowserWindow(target)));
    return v;
}

/** which window a happy-dom cross-origin wrapper stands for (it hides it): our postMessage tells */
const probe: { active: boolean; target: any } = { active: false, target: undefined };
export function targetOf(wrapper: any): any {
    probe.active = true;
    probe.target = undefined;
    try {
        wrapper.postMessage(null, "*");
    } finally {
        probe.active = false;
    }
    return probe.target;
}

/** `targetOrigin` / the origin a page reports: a sandboxed extension page's is "null" */
export type OriginOf = (win: any) => string;

/**
 * Replaces happy-dom's `window.postMessage` (it doesn't clone, transfer ports
 * or know who sent it). `callerOf` names the window whose code is calling.
 */
export function installPostMessage(win: any, callerOf: () => any, originOf: OriginOf): void {
    win.postMessage = function postMessage(message: unknown, targetOrigin: any = "/", transfer?: unknown[]) {
        if (targetOrigin && typeof targetOrigin === "object") {
            transfer = targetOrigin.transfer;
            targetOrigin = targetOrigin.targetOrigin ?? "/";
        }
        if (probe.active) return void (probe.target = win);
        if (win.closed) return;
        const caller = callerOf() ?? win;
        // a sender of another origin is seen through its cross-origin view
        const source = caller === win || originOf(caller) === originOf(win) ? caller : viewOf(caller);
        const want = targetOrigin === "/" ? originOf(caller) : targetOrigin;
        // a mismatched target origin is dropped (Chrome logs it to the console)
        if (want !== "*" && want !== originOf(win)) return;
        const ports = (transfer ?? []).filter((p) => p instanceof FakeMessagePort);
        const data = structuredClone(message, { transfer: (transfer ?? []).filter((t) => !(t instanceof FakeMessagePort)) as Transferable[] });
        if (process.env.FAKE_BROWSER_TRACE) {
            const d: any = data;
            console.log(`[trace window] ${caller === win ? "self" : "other"} → ${String(win.location?.href).slice(0, 60)} ${d?.source ?? ""} ${d?.kind ?? ""}${ports.length ? " +port" : ""}`);
        }
        win.setTimeout(() => {
            if (win.closed) return;
            // made in the page's realm (a world's listener gets its own copy: ./browser.ts world())
            const ev = new win.MessageEvent("message", { data: cloneInto(data, realmOf(win)), origin: originOf(caller), source, ports });
            win.dispatchEvent(ev);
        }, 0);
    };
}

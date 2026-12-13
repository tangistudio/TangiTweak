/**
 * Message passing for the fake browser:
 * - extension ports (`chrome.runtime.connect` → `Port`), JSON-copied and
 *   delivered on a later task, as Chrome's IPC does
 * - `window.postMessage` as Chrome does it: structured clone, `"/"` as the
 *   sender's origin, transferred `MessagePort`s, and the real sender as `event.source`
 * - `MessageChannel` (happy-dom's is a stub): Node's, closed with the browser
 */
import { MessageChannel as NodeMessageChannel, MessagePort as NodeMessagePort } from "node:worker_threads";
import { FakeEvent } from "./events";

/** Chrome sends extension messages as JSON: a copy, `undefined` dropped */
export const jsonCopy = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

/** a task later, in order (Chrome delivers each message on its own task) */
export const later = (fn: () => void): void => void setImmediate(fn);

/** what an end of a port belongs to: it goes away with its context */
export interface PortOwner {
    /** runs `fn` with `chrome.runtime.lastError` set to `message` in this context */
    withLastError(message: string | undefined, fn: () => void): void;
    ports: Set<FakePort>;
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
        for (const p of this.peers) later(() => p.connected && p.onMessage.dispatch(text === undefined ? undefined : JSON.parse(text), p));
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

/** `MessageChannel` for pages: Node's (real structured clone, transferable ports) */
export class FakeMessageChannel {
    readonly port1: NodeMessagePort;
    readonly port2: NodeMessagePort;
    constructor() {
        const c = new NodeMessageChannel();
        this.port1 = c.port1;
        this.port2 = c.port2;
        for (const p of [c.port1, c.port2]) {
            channels.add(p);
            // don't keep the test process alive
            p.unref();
        }
    }
}

export function closeChannels(): void {
    for (const p of channels) p.close();
    channels.clear();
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
        if (win.closed) return;
        const caller = callerOf() ?? win;
        const want = targetOrigin === "/" ? originOf(caller) : targetOrigin;
        // a mismatched target origin is dropped (Chrome logs it to the console)
        if (want !== "*" && want !== originOf(win)) return;
        const ports = (transfer ?? []).filter((p) => p instanceof NodeMessagePort);
        const data = structuredClone(message, { transfer: (transfer ?? []).filter((t) => !(t instanceof NodeMessagePort)) as Transferable[] });
        win.setTimeout(() => {
            if (win.closed) return;
            const ev = new win.MessageEvent("message", { data, origin: originOf(caller), source: caller, ports });
            win.dispatchEvent(ev);
        }, 0);
    };
}

/**
 * The browser e2e suites' test server routes (Node `(req, res)` handlers)
 * as the fake browser's web: requests reach them in-process, no socket. A
 * route that answers synchronously can serve a `<script src>` too.
 */
import { EventEmitter } from "node:events";
import zlib from "node:zlib";
import type { WebHandler, WebReply, WebRequest } from "./browser";

export type NodeRoute = (req: any, res: any) => void;

/** `routes` as a fake browser `web` handler (one http.createServer callback) */
export function nodeRoutes(route: NodeRoute): WebHandler {
    return (r: WebRequest) => {
        const req: any = new EventEmitter();
        req.url = r.url.pathname + r.url.search;
        req.method = r.method;
        req.headers = Object.fromEntries(Object.entries(r.headers).map(([k, v]) => [k.toLowerCase(), v]));
        req.headers.host ??= r.url.host;
        req.socket = { remoteAddress: "127.0.0.1" };
        let reply: WebReply | undefined;
        let resolve: (v: WebReply) => void = () => {};
        const done = new Promise<WebReply>((r) => (resolve = r));
        const headers: Record<string, string> = {};
        const chunks: Buffer[] = [];
        const res: any = {
            statusCode: 200,
            headersSent: false,
            setHeader: (k: string, v: any) => void (headers[k.toLowerCase()] = String(v)),
            getHeader: (k: string) => headers[k.toLowerCase()],
            removeHeader: (k: string) => void delete headers[k.toLowerCase()],
            writeHead(status: number, a?: any, b?: any) {
                res.statusCode = status;
                const h = typeof a === "object" && a ? a : b;
                for (const [k, v] of Object.entries(h ?? {})) headers[k.toLowerCase()] = String(v);
                res.headersSent = true;
                return res;
            },
            write(chunk: any) {
                if (chunk != null) chunks.push(Buffer.from(chunk));
                return true;
            },
            end(chunk?: any) {
                if (chunk != null && typeof chunk !== "function") chunks.push(Buffer.from(chunk));
                let body = Buffer.concat(chunks);
                // the browser decodes what the server compressed
                if (headers["content-encoding"] === "gzip") body = zlib.gunzipSync(body);
                if (headers["content-encoding"] === "br") body = zlib.brotliDecompressSync(body);
                delete headers["content-encoding"];
                reply = { status: res.statusCode, headers, body: new Uint8Array(body) };
                resolve(reply);
            },
            on: () => res,
            once: () => res,
        };
        route(req, res);
        // the request body, after the route listens for it
        if (r.body != null) req.emit("data", Buffer.from(r.body));
        req.emit("end");
        return reply ?? done;
    };
}

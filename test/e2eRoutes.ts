/**
 * The MV3 e2e suites' test server routes (every suite's), served by
 * test/mv3Harness.ts in Chrome and in-process to the fake browser
 * (test/fakeBrowser/nodeRoutes.ts).
 */
import type http from "node:http";
import zlib from "node:zlib";
import { rulesServerRoute } from "./rulesE2e";
import { foldersServerRoute } from "./foldersE2e";
import { overlayServerRoute } from "./overlayE2e";
import { packagesServerRoute } from "./packagesE2e";

export function e2eRoutes(port: number): (req: http.IncomingMessage, res: http.ServerResponse) => void {
    const origin = `http://127.0.0.1:${port}`;
    return (req: http.IncomingMessage, res: http.ServerResponse) => {
        if (rulesServerRoute(req, res, origin)) return;
        if (foldersServerRoute(req, res, origin)) return;
        if (overlayServerRoute(req, res, origin)) return;
        if (packagesServerRoute(req, res, origin)) return;
        if (req.url?.startsWith("/data")) {
            res.writeHead(200, { "content-type": "application/json" });
            return res.end(JSON.stringify({ value: "ORIGINAL" }));
        }
        // a page with one same-origin iframe: how often each frame parses TangiTweak's page code
        if (req.url?.startsWith("/framed-child")) {
            res.writeHead(200, { "content-type": "text/html" });
            return res.end("<!doctype html><title>child</title>child");
        }
        if (req.url?.startsWith("/framed")) {
            res.writeHead(200, { "content-type": "text/html" });
            return res.end('<!doctype html><title>framed</title><iframe src="/framed-child"></iframe>');
        }
        if (req.url?.startsWith("/app.js")) {
            res.writeHead(200, { "content-type": "text/javascript" });
            return res.end('window.__marker = "ORIGINAL-MARKER";');
        }
        if (req.url?.startsWith("/lazy.js")) {
            res.writeHead(200, { "content-type": "text/javascript" });
            return res.end('window.__lazy = "ORIGINAL-LAZY";');
        }
        if (req.url?.startsWith("/auto.js")) {
            res.writeHead(200, { "content-type": "text/javascript" });
            return res.end('window.__auto = "ORIGINAL-AUTO";');
        }
        if (req.url?.startsWith("/gz.js")) {
            res.writeHead(200, { "content-type": "text/javascript", "content-encoding": "gzip" });
            return res.end(zlib.gzipSync('window.__gz = "ORIGINAL-GZ";'));
        }
        if (req.url?.startsWith("/page-xo")) {
            // the user's shape: page on one origin, scripts from a CDN origin
            // (localhost ≠ 127.0.0.1), one parser-inserted + one lazy chunk;
            // the delay stands in for real network latency
            const cdn = `http://localhost:${port}`;
            setTimeout(() => {
                res.writeHead(200, { "content-type": "text/html" });
                res.end(`<html><body><script src="${cdn}/app.js?v=1"></script><script src="${cdn}/gz.js"></script><script src="${cdn}/auto.js"></script><script>setTimeout(()=>{const s=document.createElement('script');s.src='${cdn}/lazy.js';document.head.appendChild(s);},2500)</script></body></html>`);
            }, 150);
            return;
        }
        if (req.url?.startsWith("/page-script")) {
            setTimeout(() => {
                res.writeHead(200, { "content-type": "text/html" });
                res.end('<html><body><script src="/app.js"></script></body></html>');
            }, 150); // stands in for real network latency (attach happens at onBeforeNavigate)
            return;
        }
        if (req.url?.startsWith("/page-race")) {
            // zero-latency page + script: can lose the race against the attach
            res.writeHead(200, { "content-type": "text/html" });
            return res.end('<html><body><script src="/race.js"></script></body></html>');
        }
        if (req.url?.startsWith("/doc-cold")) {
            // zero-latency page whose OWN html a script rewrites
            res.writeHead(200, { "content-type": "text/html" });
            return res.end("<html><head><title>DOC-ORIGINAL</title></head><body>DOC-ORIGINAL</body></html>");
        }
        if (req.url?.startsWith("/race.js")) {
            res.writeHead(200, { "content-type": "text/javascript" });
            return res.end('window.__race = "ORIGINAL-RACE";');
        }
        if (req.url?.startsWith("/page")) {
            res.writeHead(200, { "content-type": "text/html" });
            return res.end(`<html><body><script>setTimeout(()=>{fetch('/data').then(r=>r.json()).then(j=>{document.body.setAttribute('data-result', j.value);document.title='DONE:'+j.value;});},300)</script></body></html>`);
        }
        res.writeHead(404);
        res.end();
    };
}

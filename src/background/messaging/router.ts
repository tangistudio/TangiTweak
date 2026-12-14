/**
 * The background's answers to the extension's own pages (Editor, popup,
 * install page), by message type. A route answers its result, or `{}` when
 * there's none; a route that throws or rejects answers `{ error }`, so a page
 * can tell "couldn't" from "nothing" (storage that can't be read isn't an
 * empty list). The routes here only read and change what's stored: the ones
 * that need the pipeline's live state (bundles, tabs, the sandbox) stay in
 * engine/pipeline.ts.
 */

/** a message route: what to answer */
export type Route = (msg: any, sender: chrome.runtime.MessageSender) => Promise<unknown> | unknown;

/** `{ error }` for a failure: its message, not "Error: …" */
export const errorReply = (e: unknown): { error: string } => ({ error: String((e as any)?.message || e) });

/**
 * A chrome.runtime.onMessage listener answering the messages `routes`
 * names (and leaving the others to the other listeners).
 */
export function serveRoutes(routes: Record<string, Route>): (msg: any, sender: chrome.runtime.MessageSender, sendResponse: (r: unknown) => void) => boolean {
    return (msg, sender, sendResponse) => {
        const type = msg?.type;
        if (typeof type !== "string" || !Object.prototype.hasOwnProperty.call(routes, type)) return false;
        let answer: Promise<unknown>;
        try {
            answer = Promise.resolve(routes[type](msg, sender));
        } catch (e) {
            answer = Promise.reject(e);
        }
        answer.then(
            (r) => sendResponse(r ?? {}),
            (e) => sendResponse(errorReply(e))
        );
        return true;
    };
}

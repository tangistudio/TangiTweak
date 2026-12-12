/**
 * A worker the offscreen document starts to minify package modules
 * (shared/minifyModule.ts), off its own thread so sandbox calls don't wait.
 * One module per message: `{ id, js }` → `{ id, min }` or `{ id, error }`.
 */
import { minifyModule } from "../shared/minifyModule";

self.onmessage = async (e: MessageEvent<{ id: number; js: string }>) => {
    const { id, js } = e.data;
    try {
        self.postMessage({ id, min: await minifyModule(js) });
    } catch (err: any) {
        self.postMessage({ id, error: String(err?.message || err) });
    }
};

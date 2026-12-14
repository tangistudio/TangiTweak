/**
 * Data integrity across the extension's contexts, in the fake browser
 * (test/fakeBrowser): what a worker restart, a failed read or two writers at
 * once must never lose. Each test runs the built dist-chrome.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { FakeBrowser, type FakeBrowserOptions } from "./fakeBrowser/browser";
import { ensureBuilt } from "./fakeBrowser/ensureBuilt";
import { saveTweak } from "./e2eTweak";

beforeAll(() => ensureBuilt(), 180_000);

let browser: FakeBrowser | undefined;
afterEach(async () => {
    await browser?.close();
    browser = undefined;
});

async function launch(opts: FakeBrowserOptions = {}) {
    browser = await FakeBrowser.launch({ userScripts: "on", ...opts });
    const editor = browser.extensionClient();
    return { b: browser, send: editor.send, idle: (quietMs?: number) => editor.send({ type: "whenIdle", ...(quietMs === undefined ? {} : { quietMs }) }) };
}

const NOTES = `import { tweak } from "tangitweak"; export const notes = tweak.globalStore("notes", { v: 0 });`;
const STORE_FILE = "notes/.tweak/stores/notes.json";

/** the store file's JSON as the Editor sees it (null: there's none) */
async function storeFile(send: (m: unknown) => Promise<any>, path = STORE_FILE): Promise<unknown> {
    const files: { path: string; text: string }[] = (await send({ type: "getTweakDataFiles" })).files;
    const f = files.find((x) => x.path === path);
    return f ? JSON.parse(f.text) : null;
}

describe("fake browser: saved stores", () => {
    it("a saved store is there after the worker restarts", async () => {
        const { b, send, idle } = await launch();
        await saveTweak(send, "s1", "notes", NOTES);
        await idle();
        expect(await send({ type: "applyTweakDataFile", path: STORE_FILE, text: JSON.stringify({ v: 1 }) })).toEqual({});
        await idle(600);
        b.stopWorker();
        await idle();
        expect(await storeFile(send)).toEqual({ v: 1 });
        expect(b.errors).toEqual([]);
    });
});

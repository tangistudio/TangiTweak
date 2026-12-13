/**
 * Shared e2e check (MV3): folder sync with the extension's origin-private
 * folder (OPFS) as the synced folder. The service worker syncs both ways —
 * settings.json, each tweak's .tweak/settings.json, its scripts, new tweak
 * folders — also when a file arrives while the worker is stopped.
 *
 * `page` is an extension page: the Editor in Chrome (its folder button and
 * open settings.json are checked too), the fake browser's stand-in page in
 * Vitest (test/fakeBrowser.sync.test.ts).
 */
import { bundlePkg } from "./bundleHelper";
import { deleteTweak, saveTweak, settle } from "./e2eTweak";
import { checkPageCodeAfterWorkerStop } from "./overlayE2e";

type Check = (name: string, ok: boolean, extra?: string) => void;

/** polls `read` until `ok` (or `ms` pass); returns the last value */
async function poll<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 8000): Promise<T> {
    const end = Date.now() + ms;
    let v = await read();
    while (!ok(v) && Date.now() < end) {
        await new Promise((r) => setTimeout(r, 100));
        v = await read();
    }
    return v;
}

export async function checkFolderSync(ctx: any, page: any, origin: string, check: Check): Promise<void> {
    const send = (msg: any): Promise<any> => page.evaluate((m: any) => new Promise((r) => chrome.runtime.sendMessage(m, (x: any) => r(x ?? null))), msg);
    const editor: boolean = await page.evaluate(() => !!document.querySelector("#btn-folder-sync"));
    // the Editor adopts a folder for the worker (fsBridge.adoptForWatch); a page without it takes the same two steps
    const adopted = await page.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        if ((window as any).__resAdoptFolder) return await (window as any).__resAdoptFolder(root);
        const db: IDBDatabase = await new Promise((resolve, reject) => {
            const req = indexedDB.open("resoverride", 1);
            req.onupgradeneeded = () => req.result.createObjectStore("handles");
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        await new Promise((resolve, reject) => {
            const tx = db.transaction("handles", "readwrite");
            tx.objectStore("handles").put(root, "scriptFolder");
            tx.oncomplete = () => resolve(null);
            tx.onerror = () => reject(tx.error);
        });
        return new Promise((r) => chrome.runtime.sendMessage({ type: "folderSyncAdopt", fresh: true }, (x: any) => r(!!x?.ok)));
    });
    check("MV3 folder sync: OPFS folder adopted by the SW", adopted === true);
    const fst = await send({ type: "folderSyncStatus" });
    check("MV3 folder sync: status reports active", !!fst?.active, JSON.stringify(fst));
    if (editor) {
        await page.waitForFunction(() => document.querySelector("#btn-folder-sync")?.getAttribute("data-state") !== "off", null, { timeout: 5000 }).catch(() => {});
        await page.evaluate(() => {
            const btn = document.querySelector("#btn-folder-sync")!;
            const seen: string[] = ((window as any).__syncStates = [btn.getAttribute("data-state") || ""]);
            new MutationObserver(() => seen.push(btn.getAttribute("data-state") || "")).observe(btn, { attributes: true, attributeFilter: ["data-state"] });
        });
    }

    /** a file in the synced (OPFS) folder by its path; null when it isn't there */
    const opfsText = (path: string): Promise<string | null> =>
        page.evaluate(async (p: string) => {
            try {
                const parts = p.split("/");
                let dir = await navigator.storage.getDirectory();
                for (const d of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(d);
                const fh = await dir.getFileHandle(parts[parts.length - 1]);
                return await (await fh.getFile()).text();
            } catch {
                return null;
            }
        }, path);
    const opfsWrite = (path: string, text: string): Promise<void> =>
        page.evaluate(async ([p, t]: [string, string]) => {
            const parts = p.split("/");
            let dir = await navigator.storage.getDirectory();
            for (const d of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(d, { create: true });
            const fh = await dir.getFileHandle(parts[parts.length - 1], { create: true });
            const w = await (fh as any).createWritable();
            await w.write(t);
            await w.close();
        }, [path, text] as any);
    const names = async () => ((await send({ type: "listScripts" })) as any[]).map((s) => s.meta?.name as string);

    // GUI change → settings.json in the folder; the tweak's settings in its data folder
    await saveTweak(send, "s_sync", "Sync guinea", 'import { tweak } from "tangitweak"; tweak.params({ token: { type: "string", default: "abc", description: "Sync token" } });\ntweak.onRequest({ url: "*://sync.invalid/*", strategy: "page" }, () => {});\n');
    const json1 = await poll(() => opfsText("settings.json"), (v) => !!v?.trim().startsWith("{"));
    check("MV3 folder sync: settings.json exported to the folder", typeof json1 === "string" && json1.trim().startsWith("{"), (json1 || "MISSING").slice(0, 160));
    check("MV3 folder sync: no settings.schema.json in the folder", (await opfsText("settings.schema.json")) == null);
    const tweakSettings1 = await poll(() => opfsText("Sync guinea/.tweak/settings.json"), (v) => !!v);
    check("MV3 folder sync: the tweak's .tweak/settings.json exported", JSON.parse(tweakSettings1 || "{}")?.enabled === true, tweakSettings1 || "MISSING");

    // an external edit of the tweak's settings applies to storage
    await opfsWrite("Sync guinea/.tweak/settings.json", JSON.stringify({ enabled: true, params: { token: "xyz" } }, null, 2) + "\n");
    const p1 = await poll(() => send({ type: "getScriptParams", scriptId: "s_sync" }), (v) => v?.values?.token === "xyz");
    check("MV3 folder sync: external .tweak/settings.json edit applied", p1?.values?.token === "xyz", JSON.stringify(p1));
    if (editor) {
        const syncStates = await poll<string[]>(() => page.evaluate(() => (window as any).__syncStates as string[]), (v) => v[v.length - 1] === "connected", 5000);
        check("folder sync button: connected, then shows sending and receiving", syncStates[0] !== "off" && syncStates.includes("sending") && syncStates.includes("receiving") && syncStates[syncStates.length - 1] === "connected", JSON.stringify(syncStates));
    }

    // whole-file sync: a disk edit reaches the extension (and the Editor's open settings.json)
    if (editor) {
        await page.locator('.script-item[data-id="__settings__"]').click();
        await page.waitForFunction(() => (window as any).monaco.editor.getEditors()[0].getModel()?.uri.toString() === "file:///settings.json");
    }
    const diskText = JSON.stringify({ logLevel: "warn" }, null, 2) + "\n";
    await opfsWrite("settings.json", diskText);
    const applied = await poll(async () => (await send({ type: "getSettingsJson" }))?.text, (v) => v === diskText);
    check("MV3 folder sync: disk settings.json is applied", applied === diskText, JSON.stringify(applied).slice(0, 200));
    if (editor) {
        const mgrText = await poll(() => page.evaluate(() => (window as any).monaco.editor.getEditors()[0].getValue()), (v) => v === diskText, 3000);
        check("MV3 folder sync: disk settings.json reaches the Editor", mgrText === diskText, JSON.stringify(mgrText).slice(0, 200));
    }

    // …and the other way: a save lands in the file
    const savedText = JSON.stringify({ logLevel: "error" }, null, 2) + "\n";
    await send({ type: "applySettingsJson", text: savedText });
    const written = await poll(() => opfsText("settings.json"), (v) => v === savedText, 3000);
    check("MV3 folder sync: manager settings.json save written to disk", written === savedText);

    // a new tweak folder (package.json + index.ts) inserts a script
    await opfsWrite("imported-sync/package.json", bundlePkg("imported-sync"));
    await opfsWrite("imported-sync/index.ts", 'import { tweak } from "tangitweak"; tweak.onRequest({ url: "*://imported.invalid/*", strategy: "page" }, () => {});\n');
    const flist = await poll(names, (v) => v.includes("imported-sync/index"));
    check("MV3 folder sync: external .ts file became a script", flist.includes("imported-sync/index"), JSON.stringify(flist));

    // the SW gets reaped (idle, sleep, update): a file copied in while it is
    // down must still be imported once it restarts (it used to be absorbed)
    const swCdp = await ctx.newCDPSession(page);
    await swCdp.send("ServiceWorker.enable");
    await swCdp.send("ServiceWorker.stopAllWorkers");
    await page.waitForTimeout(500);
    await opfsWrite("while-asleep/package.json", bundlePkg("while-asleep"));
    await opfsWrite("while-asleep/index.ts", 'import { tweak } from "tangitweak"; tweak.onRequest({ url: "*://asleep.invalid/*", strategy: "page" }, () => {});\n');
    await send({ type: "folderSyncStatus" }); // wakes the SW
    // the restarted worker's poller picks it up (later with suites side by side)
    const flist2 = await poll(names, (v) => v.includes("while-asleep/index"), 10_000);
    check("MV3 folder sync: file copied in while the SW was stopped is imported after restart", flist2.includes("while-asleep/index"), JSON.stringify(flist2));
    await checkPageCodeAfterWorkerStop(ctx, send, origin, check, async () => {
        await swCdp.send("ServiceWorker.stopAllWorkers");
        await page.waitForTimeout(500);
    });

    // scripts saved outside the editor (Import…) land in the folder, and an
    // importer saved before its library re-checks once the library appears
    await saveTweak(send, "s_late_user", "late", 'import { tweak } from "tangitweak"; import { late } from "./late-lib";\ntweak.onRequest({ url: "*://late.invalid/*", strategy: "page" }, () => {});\nlate();\n');
    await settle(send);
    await saveTweak(send, "s_late_lib", "late", "export function late(): void {}\n", { file: "late-lib" });
    const lateFiles = await poll(async () => [await opfsText("late/index.ts"), await opfsText("late/late-lib.ts")], ([a, b]) => !!a?.includes("./late-lib") && !!b?.includes("late()"));
    check("MV3 folder sync: scripts saved outside the editor are written to the folder", !!lateFiles[0]?.includes("./late-lib") && !!lateFiles[1]?.includes("late()"));
    // (type errors come from the Editor's TypeScript checker)
    if (editor) {
        const lateUser = await poll(async () => ((await send({ type: "listScripts" })) as any[]).find((s) => s.meta?.name === "late/index"), (s) => !!s && !(s.typeErrors || []).length);
        check("importer saved before its library: 'Cannot find module' clears once the library exists", !!lateUser && !(lateUser.typeErrors || []).length, JSON.stringify(lateUser?.typeErrors));
    }
    // Deleting a tweak right after other syncing can leave its data files on disk: the data poll may
    // drop their tracking before the export removes them (a known race). Delete once things are quiet.
    await settle(send);
    await page.waitForTimeout(3000);
    await deleteTweak(send, "Sync guinea");
    const tweakSettingsDel = await poll(() => opfsText("Sync guinea/.tweak/settings.json"), (v) => v === null);
    check("MV3 folder sync: a deleted tweak's .tweak/settings.json is removed", tweakSettingsDel === null, String(tweakSettingsDel));
}

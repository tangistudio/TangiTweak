/**
 * MV3 folder sync and the Editor at scale: the service worker syncs a folder
 * both ways (also across a worker restart), the Editor loads many
 * interdependent scripts without false "Cannot find module" flags, and open
 * tabs survive an extension reload.
 *
 * Usage: npm run build && npx tsx test/mv3Sync.e2e.ts (or scripts/e2e.mjs)
 */
import { deleteTweak, saveTweak } from "./e2eTweak";
import { bundlePkg } from "./bundleHelper";
import { checkPageCodeAfterWorkerStop, checkExtensionReloadBootstrap } from "./overlayE2e";
import { grantUserScripts, openEditor, runMv3 } from "./mv3Harness";

await runMv3(async ({ ctx, extId, ORIGIN, check }) => {
    // the worker-restart and extension-reload checks run onSite and onPage code
    const mgr = await openEditor(ctx, extId);
    await grantUserScripts(ctx, mgr, extId);
    await mgr.close();

    // ---- MV3 folder sync: the poller now runs in the service worker ----
    // (a 25s keep-alive ping + a 30s alarms fallback; previously MV3 refused
    // to sync at all while the manager still showed "Scripts Folder ✓")
    const fPage = await ctx.newPage();
    await fPage.goto(`chrome-extension://${extId}/editor.html`);
    await fPage.waitForFunction(() => (window as any).monaco?.editor.getEditors().length === 1, null, { timeout: 20000 });
    const fSend = (msg: any): Promise<any> => fPage.evaluate((m: any) => new Promise((r) => chrome.runtime.sendMessage(m, (x: any) => r(x ?? null))), msg);
    const adopted = await fPage.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        return await (window as any).__resAdoptFolder(root);
    });
    check("MV3 folder sync: OPFS folder adopted by the SW", adopted === true);
    const fst = await fPage.evaluate(() => new Promise((r) => chrome.runtime.sendMessage({ type: "folderSyncStatus" }, r)));
    check("MV3 folder sync: status reports active", !!(fst as any)?.active, JSON.stringify(fst));
    await fPage.waitForFunction(() => document.querySelector("#btn-folder-sync")?.getAttribute("data-state") !== "off", null, { timeout: 5000 }).catch(() => {});
    await fPage.evaluate(() => {
        const btn = document.querySelector("#btn-folder-sync")!;
        const seen: string[] = ((window as any).__syncStates = [btn.getAttribute("data-state") || ""]);
        new MutationObserver(() => seen.push(btn.getAttribute("data-state") || "")).observe(btn, { attributes: true, attributeFilter: ["data-state"] });
    });

    /** a file in the synced (OPFS) folder by its path; null when it isn't there */
    const opfsText = (path: string): Promise<string | null> =>
        fPage.evaluate(async (p: string) => {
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
        fPage.evaluate(async ([p, t]: [string, string]) => {
            const parts = p.split("/");
            let dir = await navigator.storage.getDirectory();
            for (const d of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(d, { create: true });
            const fh = await dir.getFileHandle(parts[parts.length - 1], { create: true });
            const w = await (fh as any).createWritable();
            await w.write(t);
            await w.close();
        }, [path, text] as any);

    // GUI change → settings.json in the folder; the tweak's settings in its data folder
    await saveTweak(fSend, "s_sync", "Sync guinea", 'import { tweak } from "tangitweak"; tweak.params({ token: { type: "string", default: "abc", description: "Sync token" } });\ntweak.onRequest({ url: "*://sync.invalid/*", strategy: "page" }, () => {});\n');
    await fPage.waitForTimeout(2500); // export debounce + SW poller cadence
    const json1 = await opfsText("settings.json");
    check("MV3 folder sync: settings.json exported to the folder", typeof json1 === "string" && json1.trim().startsWith("{"), (json1 || "MISSING").slice(0, 160));

    check("MV3 folder sync: no settings.schema.json in the folder", (await opfsText("settings.schema.json")) == null);
    const tweakSettings1 = await opfsText("Sync guinea/.tweak/settings.json");
    check("MV3 folder sync: the tweak's .tweak/settings.json exported", JSON.parse(tweakSettings1 || "{}")?.enabled === true, tweakSettings1 || "MISSING");

    // an external edit of the tweak's settings applies to storage
    await opfsWrite("Sync guinea/.tweak/settings.json", JSON.stringify({ enabled: true, params: { token: "xyz" } }, null, 2) + "\n");
    await fPage.waitForTimeout(2500);
    const p1 = await fSend({ type: "getScriptParams", scriptId: "s_sync" });
    check("MV3 folder sync: external .tweak/settings.json edit applied", (p1 as any)?.values?.token === "xyz", JSON.stringify(p1));
    const syncStates = await fPage.evaluate(() => (window as any).__syncStates as string[]);
    check("folder sync button: connected, then shows sending and receiving", syncStates[0] !== "off" && syncStates.includes("sending") && syncStates.includes("receiving") && syncStates.at(-1) === "connected", JSON.stringify(syncStates));

    // whole-file sync: a disk edit reaches the manager's open editor
    await fPage.locator('.script-item[data-id="__settings__"]').click();
    await fPage.waitForFunction(() => (window as any).monaco.editor.getEditors()[0].getModel()?.uri.toString() === "file:///settings.json");
    const diskText = JSON.stringify({ logLevel: "warn" }, null, 2) + "\n";
    await opfsWrite("settings.json", diskText);
    await fPage.waitForTimeout(2500);
    const mgrText = await fPage.evaluate(() => (window as any).monaco.editor.getEditors()[0].getValue());
    check("MV3 folder sync: disk settings.json reaches the Editor", mgrText === diskText, JSON.stringify(mgrText).slice(0, 200));

    // …and the other way: a manager save lands in the file
    const savedText = JSON.stringify({ logLevel: "error" }, null, 2) + "\n";
    await fPage.evaluate((t: string) => new Promise((r) => chrome.runtime.sendMessage({ type: "applySettingsJson", text: t }, r)), savedText);
    await fPage.waitForTimeout(500);
    check("MV3 folder sync: manager settings.json save written to disk", (await opfsText("settings.json")) === savedText);

    // a new tweak folder (package.json + index.ts) inserts a script
    await opfsWrite("imported-sync/package.json", bundlePkg("imported-sync"));
    await opfsWrite("imported-sync/index.ts", 'import { tweak } from "tangitweak"; tweak.onRequest({ url: "*://imported.invalid/*", strategy: "page" }, () => {});\n');
    await fPage.waitForTimeout(2500);
    const flist = await fPage.evaluate(() => new Promise((r) => chrome.runtime.sendMessage({ type: "listScripts" }, r)));
    check("MV3 folder sync: external .ts file became a script", (flist as any[]).some((s) => s.meta?.name === "imported-sync/index"), JSON.stringify((flist as any[]).map((s) => s.meta?.name)));

    // the SW gets reaped (idle, sleep, update): a file copied in while it is
    // down must still be imported once it restarts (it used to be absorbed)
    const swCdp = await ctx.newCDPSession(fPage);
    await swCdp.send("ServiceWorker.enable");
    await swCdp.send("ServiceWorker.stopAllWorkers");
    await fPage.waitForTimeout(500);
    await opfsWrite("while-asleep/package.json", bundlePkg("while-asleep"));
    await opfsWrite("while-asleep/index.ts", 'import { tweak } from "tangitweak"; tweak.onRequest({ url: "*://asleep.invalid/*", strategy: "page" }, () => {});\n');
    await fPage.evaluate(() => new Promise((r) => chrome.runtime.sendMessage({ type: "folderSyncStatus" }, r))); // wakes the SW
    // the restarted worker's poller picks it up (later with suites side by side)
    let flist2: any[] = [];
    for (const end = Date.now() + 10_000; Date.now() < end && !flist2.some((s) => s.meta?.name === "while-asleep/index"); ) {
        await fPage.waitForTimeout(500);
        flist2 = (await fPage.evaluate(() => new Promise((r) => chrome.runtime.sendMessage({ type: "listScripts" }, r)))) as any[];
    }
    check("MV3 folder sync: file copied in while the SW was stopped is imported after restart", (flist2 as any[]).some((s) => s.meta?.name === "while-asleep/index"), JSON.stringify((flist2 as any[]).map((s) => s.meta?.name)));
    await checkPageCodeAfterWorkerStop(ctx, fSend, ORIGIN, check, async () => {
        await swCdp.send("ServiceWorker.stopAllWorkers");
        await fPage.waitForTimeout(500);
    });

    // scripts saved outside the editor (Import…) land in the folder, and an
    // importer saved before its library re-checks once the library appears
    await saveTweak(fSend, "s_late_user", "late", 'import { tweak } from "tangitweak"; import { late } from "./late-lib";\ntweak.onRequest({ url: "*://late.invalid/*", strategy: "page" }, () => {});\nlate();\n');
    await fPage.waitForTimeout(2500);
    await saveTweak(fSend, "s_late_lib", "late", "export function late(): void {}\n", { file: "late-lib" });
    await fPage.waitForTimeout(3500);
    check("MV3 folder sync: scripts saved outside the editor are written to the folder",
        (await opfsText("late/index.ts"))?.includes("./late-lib") === true && (await opfsText("late/late-lib.ts"))?.includes("late()") === true);
    const lateList = (await fPage.evaluate(() => new Promise((r) => chrome.runtime.sendMessage({ type: "listScripts" }, r)))) as any[];
    const lateUser = lateList.find((s) => s.meta?.name === "late/index");
    check("importer saved before its library: 'Cannot find module' clears once the library exists",
        !!lateUser && !(lateUser.typeErrors || []).length, JSON.stringify(lateUser?.typeErrors));
    await deleteTweak(fSend, "Sync guinea");
    await fPage.waitForTimeout(2500);
    const tweakSettingsDel = await opfsText("Sync guinea/.tweak/settings.json");
    check("MV3 folder sync: a deleted tweak's .tweak/settings.json is removed", tweakSettingsDel === null, String(tweakSettingsDel));
    await fPage.close();

    // many interdependent scripts: while the Editor loads them, none is
    // flagged with a "Cannot find module" it doesn't have (the TS worker gets
    // scripts one by one); a genuinely missing import stays flagged throughout
    const sPage = await ctx.newPage();
    await sPage.goto(`chrome-extension://${extId}/editor.html`);
    await sPage.waitForFunction(() => (window as any).monaco?.editor.getEditors().length === 1, null, { timeout: 20000 });
    const sSend = (m: any) => sPage.evaluate((m: any) => new Promise<any>((r) => chrome.runtime.sendMessage(m, r)), m);
    const SN = 8;
    // one tweak (an entry, so its package.json isn't flagged): its lib/ and app/ modules import each other inside the bundle
    await saveTweak(sSend, "s_sentry", "settle", "export {};\n");
    for (let i = 0; i < SN; i++) {
        await sSend({ type: "saveScript", id: `s_sl${i}`, name: `settle/lib/l${i}`, code: `${i ? `import { f${i - 1} } from "./l${i - 1}";\n` : ""}export function f${i}(): number { return ${i ? `1 + f${i - 1}()` : "0"}; }\n` });
    }
    for (let i = 0; i < SN; i++)
        await sSend({ type: "saveScript", id: `s_sa${i}`, name: `settle/app/a${i}`, code: `import { tweak } from "tangitweak"; import { f${SN - 1} } from "../lib/l${SN - 1}";\n${i < SN - 1 ? `import { f${i} } from "../lib/l${i}";` : ""}\ntweak.onRequest({ url: "*://settle.invalid/*", strategy: "page" }, () => { console.log(f${SN - 1}() + f${i}()); });\n` });
    await sSend({ type: "saveScript", id: "s_sbad", name: "settle/app/bad", code: `import { q } from "../lib/nope";\nconsole.log(q);\n` });
    await sPage.waitForTimeout(4000);
    await sPage.reload();
    const settleSeen = new Set<string>();
    let badMissing = 0;
    for (const t0 = Date.now(); Date.now() - t0 < 9000; ) {
        const f: string[] = await sPage.evaluate(() => [...document.querySelectorAll("#script-list .error, #script-list .has-error")].map((e) => (e.closest("li") as HTMLElement)?.textContent?.trim() || "?")).catch(() => []);
        for (const x of f) settleSeen.add(x);
        if (Date.now() - t0 > 1500 && !f.some((x) => /^.{0,4}bad/.test(x))) badMissing++;
        await sPage.waitForTimeout(50);
    }
    const wrongly = [...settleSeen].filter((x) => !/^.{0,4}bad/.test(x));
    check("Editor loading many interdependent scripts: none is briefly flagged with a 'Cannot find module' it doesn't have", !wrongly.length, wrongly.join(" | "));
    check("Editor loading many interdependent scripts: a genuinely missing import stays flagged", badMissing === 0 && [...settleSeen].some((x) => /bad/.test(x)), `${badMissing} samples without it; seen: ${[...settleSeen].join(" | ")}`);
    await deleteTweak(sSend, "settle");
    await sPage.close();

    // ---- extension reload: already-open tabs bootstrap without reloading the page ----
    await checkExtensionReloadBootstrap(ctx, extId, ORIGIN, check);
});

/**
 * MV3 Editor e2e: what the Editor shows about a tweak's errors — the list's
 * error indicators (compile, runtime, TypeScript) in the Editor and the
 * popup, custom tooltips, Monaco's hovers, the Problems view — the open
 * files' tabs, and save conflicts with outside changes.
 *
 * Usage: npm run build && npx tsx test/mv3Editor.e2e.ts (or scripts/e2e.mjs)
 */
import path from "node:path";
import { deleteTweak, saveTweak, settle } from "./e2eTweak";
import { runMv3 } from "./mv3Harness";

await runMv3(async ({ ctx, extId, PORT, ORIGIN, check }) => {
    const mgr = await ctx.newPage();
    await mgr.goto(`chrome-extension://${extId}/editor.html`);
    const mgrSend = (msg: any): Promise<any> => mgr.evaluate((m: any) => new Promise((r) => chrome.runtime.sendMessage(m, (x: any) => r(x ?? null))), msg);
    /** opens a tweak's script in the Editor: its folder expanded, then its row */
    const openScript = async (id: string, dir: string): Promise<void> => {
        const dirRow = `#script-list li.script-item[data-id="dir:${dir}"]`;
        await mgr.waitForSelector(dirRow, { timeout: 8000 });
        if ((await mgr.getAttribute(dirRow, "aria-expanded")) === "false") await mgr.click(dirRow);
        await mgr.click(`#script-list li.script-item[data-id="${id}"]`);
    };
    await mgr.waitForFunction(() => (window as any).monaco?.editor.getEditors().length === 1, null, { timeout: 20000 });

    // ---- script error indicators: compile error + runtime error ----
    await saveTweak(mgrSend, "s_throws", "Thrower", `import { tweak } from "tangitweak"; tweak.onRequest({ url: "http://localhost:${PORT}/kaboom*", strategy: "page" }, () => { throw new Error("kaboom"); });`);
    await saveTweak(mgrSend, "s_broken", "Broken", "import { tweak } from 'tangitweak'; tweak.onRequest([ ;");
    await settle(mgrSend);
    const errPage = await ctx.newPage();
    await errPage.goto(`${ORIGIN}/page`);
    await errPage.waitForFunction(() => document.title.startsWith("DONE:"), null, { timeout: 15000 }).catch(() => {});
    // localhost: no other test script matches it (Param gated responds on 127.0.0.1)
    await errPage.evaluate((p: number) => fetch(`http://localhost:${p}/kaboom`).catch(() => {}), PORT);
    await errPage.waitForTimeout(500);
    await errPage.close();
    await mgr.waitForSelector('#script-list li[data-id="s_throws"] .err-ind.runtime', { timeout: 8000 }).catch(() => {});
    const ind = await mgr.evaluate(() => ({
        runtime: document.querySelector('#script-list li[data-id="s_throws"] .err-ind.runtime')?.getAttribute("title") || "",
        compile: document.querySelector('#script-list li[data-id="s_broken"] .err-ind.compile')?.getAttribute("title") || "",
        logged: [...document.querySelectorAll("#log-entries .log-line.error")].some((l) => ((l as HTMLElement).dataset.text || l.textContent || "").includes("kaboom")),
    }));
    check("runtime script error → indicator in the manager list", ind.runtime.includes("kaboom"), JSON.stringify(ind));
    check("compile error → indicator in the manager list", ind.compile.includes("Compile error"), JSON.stringify(ind));
    check("runtime script error logged at ERROR level", ind.logged);
    const logCount = await mgr.evaluate(() => ({
        tab: document.getElementById("log-panel")!.dataset.tab,
        errors: Number(document.querySelector('#sb-log .sb-n[data-k="error"]')?.textContent),
    }));
    check("Log error count stays while the Log view is open", logCount.tab === "log" && logCount.errors >= 1, JSON.stringify(logCount));
    const errPopup = await ctx.newPage();
    await errPopup.goto(`chrome-extension://${extId}/popup.html`);
    await errPopup.waitForSelector("#script-list li.script-item", { timeout: 8000 });
    const popupInd = await errPopup.evaluate(() => [...document.querySelectorAll("li.script-item")].filter((li) => li.querySelector(".err-ind")).map((li) => li.querySelector(".script-name")?.textContent));
    check("popup shows error indicators", popupInd.includes("thrower"), JSON.stringify(popupInd));
    await mgr.click('#script-list li[data-id="s_throws"] .err-ind.runtime');
    await mgr.waitForTimeout(500);
    check("clicking the runtime indicator dismisses it", !(await mgr.$('#script-list li[data-id="s_throws"] .err-ind')));
    await errPopup.close();
    // TypeScript errors (editor squiggles) → a Problem + "types" badge, not a Log line; two
    // scripts declaring the same top-level name must not collide
    for (const [id, name, code] of [
        ["s_typed", "Typed", `import { tweak } from "tangitweak"; tweak.onRequest({ url: "*://typed.invalid/*", strategy: "page" }, () => {});\nconst cfg = 1;\nconst n: number = "not a number";`],
        ["s_typed2", "Typed2", `import { tweak } from "tangitweak"; tweak.onRequest({ url: "*://typed2.invalid/*", strategy: "page" }, () => {});\nconst cfg = 2;\nexport function never() { console.log(new TextDecoder().decode(new Uint8Array()), new URL("x"), fetch, cfg); }`],
    ]) await saveTweak(mgrSend, id, name, code);
    await mgr.waitForSelector('#script-list li[data-id="s_typed"] .err-ind.types', { timeout: 15000 }).catch(() => {});
    const typed = await mgr.evaluate(() => ({
        badge: document.querySelector('#script-list li[data-id="s_typed"] .err-ind.types')?.getAttribute("title") || "",
        clean: !document.querySelector('#script-list li[data-id="s_typed2"] .err-ind'),
        logged: [...document.querySelectorAll("#log-entries .log-line")].map((l) => (l as HTMLElement).dataset.text || l.textContent || "").filter((t) => t.includes("Typed/index")),
        problem: [...document.querySelectorAll("#problems-list .pb-item.error")].map((l) => l.textContent || "").filter((t) => t.includes("not assignable")),
    }));
    check("TypeScript error → types indicator in the manager list", typed.badge.includes("line 3:") && !typed.badge.includes("cfg"), JSON.stringify(typed));
    check("scripts don't share a global scope; DOM globals (TextDecoder…) are typed", typed.clean, JSON.stringify(typed));
    check("TypeScript error is a Problem, not a Log line", typed.problem.length >= 1 && !typed.logged.some((t: string) => /type error|not assignable/.test(t)), JSON.stringify(typed));
    // custom tooltips: stay up over the tooltip, click copies, title restored after
    // a string: tsx would wrap a named arrow in __name(), undefined in the page
    const stubClipboard = `window.__copied = []; Object.defineProperty(navigator.clipboard, "writeText", { configurable: true, value: async (t) => void window.__copied.push(t) })`;
    const tipState = (sel: string) => {
        const tip = document.querySelector(".tt-tip") as HTMLElement | null;
        const el = document.querySelector(sel);
        const toast = document.querySelector(".tt-toast.show");
        return {
            shown: !!tip && !tip.hidden, text: tip?.textContent || "", title: el?.getAttribute("title") ?? null,
            copied: (window as any).__copied as string[], toast: toast?.textContent || "",
        };
    };
    const tipFlow = async (page: any, sel: string, label: string, away: { x: number; y: number }) => {
        await page.evaluate(stubClipboard);
        await page.mouse.move(away.x, away.y); // off any earlier tooltip's anchor
        await page.waitForTimeout(300);
        const title = await page.evaluate((s: string) => document.querySelector(s)?.getAttribute("title") || "", sel);
        // scroll first, as a user would: scrolling the anchor away drops its tooltip (tooltip.ts)
        await page.locator(sel).first().scrollIntoViewIfNeeded().catch(() => {});
        await page.waitForTimeout(100);
        await page.hover(sel);
        // the tooltip shows after its delay: longer on a busy machine (suites run side by side)
        await page.waitForFunction(() => { const t = document.querySelector(".tt-tip") as HTMLElement | null; return !!t && !t.hidden; }, null, { timeout: 5000 }).catch(() => {});
        const hovered = await page.evaluate(tipState, sel);
        if (!hovered.shown && process.env.E2E_SHOTS) await page.screenshot({ path: path.join(process.env.E2E_SHOTS, `tooltip-${label}.png`) }).catch(() => {});
        check(`${label}: hovering a titled element shows the custom tooltip (no native title)`, !!title && hovered.shown && hovered.text === title && hovered.title === null, JSON.stringify({ title, hovered }));
        const box = hovered.shown ? await page.locator(".tt-tip").boundingBox({ timeout: 5000 }).catch(() => null) : null;
        if (!box) return title;
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
        await page.waitForTimeout(450);
        const onTip = await page.evaluate(tipState, sel);
        check(`${label}: tooltip stays while the pointer is over it`, onTip.shown && onTip.text === title, JSON.stringify(onTip));
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await page.waitForTimeout(200);
        const clicked = await page.evaluate(tipState, sel);
        check(`${label}: clicking the tooltip copies its text + toast`, clicked.copied.at(-1) === title && clicked.toast === "Copied to clipboard", JSON.stringify(clicked));
        return title;
    };
    const typedSel = '#script-list li[data-id="s_typed"] .err-ind.types';
    // the Code view shows the editor once a file is open (Editor tabs): open one to point away from the list
    await openScript("s_typed", "Typed");
    await mgr.waitForFunction(() => !!document.querySelector("#monaco-host")?.getBoundingClientRect().height, null, { timeout: 8000 }).catch(() => {});
    const host = (await mgr.locator("#monaco-host").boundingBox())!;
    const typedTitle = await tipFlow(mgr, typedSel, "manager", { x: host.x + host.width / 2, y: host.y + host.height - 20 });
    await mgr.mouse.move(host.x + host.width / 2, host.y + host.height - 20, { steps: 4 });
    await mgr.waitForTimeout(500);
    const left = await mgr.evaluate(tipState, typedSel);
    check("manager: leaving anchor + tooltip hides it and restores the title", !left.shown && left.title === typedTitle, JSON.stringify(left));
    // Monaco hovers: click copies the hover text; links inside keep navigating
    const acceptDialog = (d: any) => void d.accept().catch(() => {});
    mgr.on("dialog", acceptDialog);
    await openScript("s_typed", "Typed");
    mgr.off("dialog", acceptDialog);
    await mgr.waitForFunction(() => (window as any).monaco.editor.getEditors()[0].getValue().includes("not a number"), null, { timeout: 8000 }).catch(() => {});
    await mgr.waitForSelector("#monaco-host .squiggly-error", { timeout: 15000 }).catch(() => {});
    await mgr.evaluate(stubClipboard);
    const at = (line: number, col: number) => mgr.evaluate(([l, c]: number[]) => {
        const ed = (window as any).monaco.editor.getEditors()[0];
        // a narrow editor (the full run's 756px window) leaves the column off to the right
        ed.revealPosition({ lineNumber: l, column: c }, 1 /* Immediate */);
        const p = ed.getScrolledVisiblePosition({ lineNumber: l, column: c });
        const r = ed.getDomNode().getBoundingClientRect();
        return { x: r.left + p.left + 2, y: r.top + p.top + p.height / 2 };
    }, [line, col]);
    const sq = await at(3, 8); // `n` in `const n: number = "not a number"`
    await mgr.mouse.move(sq.x - 30, sq.y, { steps: 3 });
    await mgr.mouse.move(sq.x, sq.y, { steps: 3 });
    const hoverRow = ".monaco-hover:not(.hidden) .monaco-hover-content > :first-child";
    await mgr.waitForFunction((s: string) => /not assignable/.test((document.querySelector(s) as HTMLElement | null)?.innerText || ""), hoverRow, { timeout: 8000 }).catch(() => {});
    await mgr.locator(hoverRow).click({ position: { x: 4, y: 4 } }).catch(() => {});
    await mgr.waitForTimeout(200);
    const monacoCopy = await mgr.evaluate(() => ({ copied: (window as any).__copied as string[], toast: document.querySelector(".tt-toast.show")?.textContent || "" }));
    check("Monaco error hover: click copies its text (not the action bar) + toast", /not assignable/.test(monacoCopy.copied.at(-1) || "") && !/Quick Fix|View Problem/.test(monacoCopy.copied.at(-1) || "") && monacoCopy.toast === "Copied to clipboard", JSON.stringify(monacoCopy));
    await mgr.evaluate(() => (window as any).monaco.editor.getEditors()[0].focus());
    await mgr.keyboard.press("Escape"); // the error hover may sit over line 1
    const fn = await at(1, 45); // `onRequest`
    await mgr.mouse.move(fn.x - 30, fn.y + 10);
    await mgr.mouse.move(fn.x, fn.y, { steps: 3 });
    const typeLink = ".monaco-hover:not(.hidden) .monaco-hover-content pre a";
    await mgr.waitForSelector(typeLink, { timeout: 8000 }).catch(() => {});
    const copiesBefore = await mgr.evaluate(() => (window as any).__copied.length);
    await mgr.locator(typeLink).first().click().catch(() => {});
    await mgr.waitForTimeout(700);
    const linked = await mgr.evaluate(() => ({
        copies: (window as any).__copied.length,
        hover: ((document.querySelector(".monaco-hover:not(.hidden) .monaco-hover-content") as HTMLElement | null)?.innerText || "").slice(0, 120),
    }));
    check("Monaco hover: clicking a type link navigates, doesn't copy", linked.copies === copiesBefore && /Back to/.test(linked.hover), JSON.stringify({ copiesBefore, linked }));
    await mgr.mouse.move(host.x + host.width / 2, host.y + host.height - 20, { steps: 4 });
    const typedPopup = await ctx.newPage();
    await typedPopup.goto(`chrome-extension://${extId}/popup.html`);
    await typedPopup.waitForSelector("#script-list li.script-item", { timeout: 8000 });
    const typedInd = await typedPopup.evaluate(() => [...document.querySelectorAll("li.script-item")].filter((li) => li.querySelector(".err-ind.types")).map((li) => li.querySelector(".script-name")?.textContent));
    check("popup shows the TypeScript error indicator", typedInd.includes("typed"), JSON.stringify(typedInd));
    await typedPopup.bringToFront();
    await tipFlow(typedPopup, "li.script-item .err-ind.types", "popup", { x: 600, y: 400 });
    await typedPopup.close();
    // Problems view: current problems (live TS markers), gone once fixed; a click jumps to the line
    await mgr.bringToFront();
    const sbProblems = () => mgr.evaluate(() => ({
        errors: Number(document.querySelector('#sb-problems .sb-n[data-k="error"]')?.textContent),
        warnings: Number(document.querySelector('#sb-problems .sb-n[data-k="warn"]')?.textContent),
    }));
    await mgr.evaluate(() => (window as any).monaco.editor.getEditors()[0].focus());
    await mgr.keyboard.press("Escape"); // the sticky type hover from above
    await mgr.mouse.move(2, 2);
    await mgr.waitForTimeout(300);
    await mgr.locator("#problems-tab").click();
    await mgr.waitForFunction(() => /Ln 3/.test(document.querySelector("#problems-list")?.textContent || ""), null, { timeout: 8000 }).catch(() => {});
    const pb0 = await mgr.evaluate(() => ({
        tab: document.getElementById("log-panel")!.dataset.tab,
        heads: [...document.querySelectorAll("#problems-list .pb-head .pb-file")].map((e) => e.textContent),
        typed: [...document.querySelectorAll("#problems-list .pb-item")].map((e) => e.textContent || "").filter((t: string) => /not assignable/.test(t)),
    }));
    const before = await sbProblems();
    check("Problems view lists the TypeScript error with its line; counts at the far left of the status bar", pb0.tab === "problems" && pb0.heads.includes("Typed/index.ts") && pb0.typed.some((t: string) => /\bts\b/.test(t) && t.includes("Ln 3")) && before.errors >= 1 && (await mgr.evaluate(() => document.querySelector("#status-bar .sb-item")?.id)) === "sb-problems", JSON.stringify({ pb0, before }));
    const typedCode = await mgr.evaluate(() => (window as any).monaco.editor.getEditors()[0].getValue());
    await mgr.evaluate(() => {
        const m = (window as any).monaco.editor.getEditors()[0].getModel();
        m.setValue(m.getValue() + `\nconst bad: string = 5;`);
    });
    const added = await mgr.waitForFunction((n: number) => Number(document.querySelector('#sb-problems .sb-n[data-k="error"]')?.textContent) > n, before.errors, { timeout: 8000 }).then(() => true, () => false);
    const listedNew = await mgr.evaluate(() => [...document.querySelectorAll("#problems-list .pb-item")].some((e) => /Ln 4\b/.test(e.textContent || "")));
    check("an unsaved TypeScript error shows up in Problems right away", added && listedNew, JSON.stringify({ before, now: await sbProblems(), listedNew }));
    await mgr.evaluate((code: string) => (window as any).monaco.editor.getEditors()[0].getModel().setValue(code), typedCode);
    const gone = await mgr.waitForFunction((n: number) => Number(document.querySelector('#sb-problems .sb-n[data-k="error"]')?.textContent) === n, before.errors, { timeout: 8000 }).then(() => true, () => false);
    check("fixing it removes the problem (no clearing needed)", gone, JSON.stringify({ before, now: await sbProblems() }));
    await openScript("s_typed2", "Typed2");
    await mgr.waitForFunction(() => (window as any).monaco.editor.getEditors()[0].getModel()?.uri.path === "/Typed2/index.ts", null, { timeout: 8000 }).catch(() => {});
    await mgr.locator("#problems-list .pb-item", { hasText: "Type 'string' is not assignable to type 'number'" }).first().click();
    await mgr.waitForTimeout(300);
    const jumped = await mgr.evaluate(() => {
        const ed = (window as any).monaco.editor.getEditors()[0];
        return { file: ed.getModel()?.uri.path, pos: ed.getPosition(), focused: ed.hasTextFocus() };
    });
    check("clicking a problem opens its script with the cursor on its line", jumped.file === "/Typed/index.ts" && jumped.pos?.lineNumber === 3 && jumped.pos?.column === 7 && jumped.focused, JSON.stringify(jumped));
    await mgr.keyboard.press("ControlOrMeta+Shift+KeyM");
    await mgr.waitForTimeout(200);
    const pFocused = await mgr.evaluate(() => document.activeElement?.id);
    await mgr.keyboard.press("ControlOrMeta+Shift+KeyM");
    await mgr.waitForTimeout(200);
    const toggled = await mgr.evaluate(() => document.getElementById("app")!.classList.contains("panel-hidden"));
    await mgr.keyboard.press("ControlOrMeta+Shift+KeyM");
    await mgr.waitForTimeout(200);
    const reshown = await mgr.evaluate(() => !document.getElementById("app")!.classList.contains("panel-hidden") && document.getElementById("log-panel")!.dataset.tab);
    check("⌘⇧M focuses the Problems filter, then toggles the panel", pFocused === "problems-filter" && toggled && reshown === "problems", JSON.stringify({ pFocused, toggled, reshown }));
    const viewKey = async (key: string) => {
        await mgr.keyboard.press(key);
        await mgr.waitForTimeout(250);
        return mgr.evaluate(() => ({ tab: document.getElementById("log-panel")!.dataset.tab, focus: (document.activeElement as HTMLElement | null)?.id || (document.activeElement as HTMLElement | null)?.className }));
    };
    const viaL = await viewKey("Alt+Shift+KeyL");
    const viaN = await viewKey("Alt+Shift+KeyN");
    const viaP = await viewKey("Alt+Shift+KeyP");
    check(
        "⌥⇧L / ⌥⇧N / ⌥⇧P show Log / Network / Problems with the filter focused",
        viaL.tab === "log" && /net-filter|net-query/.test(viaL.focus ?? "") && viaN.tab === "network" && /net-filter|net-query/.test(viaN.focus ?? "") && viaP.tab === "problems" && viaP.focus === "problems-filter",
        JSON.stringify({ viaL, viaN, viaP }),
    );
    await viewKey("Alt+Shift+KeyL");
    await mgr.evaluate(() => (window as any).monaco.editor.getEditors()[0].focus());
    await mgr.keyboard.press("Alt+Shift+KeyK");
    await mgr.waitForTimeout(200);
    const logLeft = await mgr.evaluate(() => document.querySelectorAll("#log-entries > *").length);
    check("⌥⇧K clears the Log (even from the editor)", logLeft === 0, JSON.stringify({ logLeft }));
    await mgr.locator("#log-header-title").click();
    // editor tabs: a file opened from the Explorer takes the preview tab; edited, it stays, and its unsaved edits survive switching tabs
    {
        const tab = (id: string) => `#editor-tabs .editor-tab[id="editor-tab-${encodeURIComponent(id)}"]`;
        const value = (): Promise<string> => mgr.evaluate(() => (window as any).monaco.editor.getEditors()[0].getValue() as string);
        const tabIds = (): Promise<string[]> => mgr.evaluate(() => [...document.querySelectorAll("#editor-tabs .editor-tab")].map((t) => `${t.classList.contains("preview") ? "~" : ""}${decodeURIComponent(t.id.slice("editor-tab-".length))}${t.classList.contains("dirty") ? "*" : ""}`));
        const asked: string[] = [];
        const onDialog = (d: any) => {
            asked.push(d.message());
            void d.accept();
        };
        mgr.on("dialog", onDialog);
        await saveTweak(mgrSend, "s_tabA", "TabA", "// a\n");
        await saveTweak(mgrSend, "s_tabB", "TabB", "// b\n");
        await openScript("s_tabA", "TabA");
        await mgr.waitForSelector(`${tab("s_tabA")}.preview.active`, { timeout: 8000 }).catch(() => {});
        await openScript("s_tabB", "TabB");
        await mgr.waitForSelector(`${tab("s_tabB")}.active`, { timeout: 8000 }).catch(() => {});
        const replaced = await tabIds();
        check("tabs: the next file opened from the Explorer replaces the preview tab", !replaced.some((t) => t.includes("s_tabA")) && replaced.includes("~s_tabB"), JSON.stringify(replaced));
        await mgr.evaluate(() => (window as any).monaco.editor.getEditors()[0].trigger("t", "type", { text: "// edited\n" }));
        await openScript("s_tabA", "TabA");
        await mgr.waitForFunction(() => (window as any).monaco.editor.getEditors()[0].getValue() === "// a\n", null, { timeout: 8000 }).catch(() => {});
        const both = await tabIds();
        await mgr.click(tab("s_tabB"));
        await mgr.waitForFunction(() => (window as any).monaco.editor.getEditors()[0].getValue().startsWith("// edited"), null, { timeout: 8000 }).catch(() => {});
        const kept = await value();
        const saveState = await mgr.getAttribute("#btn-save", "data-state");
        check(
            "tabs: an edited file keeps its tab, and its unsaved edits when switching (no prompt)",
            both.includes("s_tabB*") && both.includes("~s_tabA") && kept.startsWith("// edited") && saveState === "unsaved" && !asked.length,
            JSON.stringify({ both, kept, saveState, asked })
        );
        await mgr.click(`${tab("s_tabB")} .editor-tab-close`);
        await mgr.waitForFunction(() => !document.querySelector("#editor-tab-s_tabB"), null, { timeout: 5000 }).catch(() => {});
        const afterClose = { tabs: await tabIds(), value: await value(), asked: [...asked] };
        const stored = ((await mgrSend({ type: "listScripts" })) as any[]).find((s) => s.id === "s_tabB")?.code;
        await openScript("s_tabB", "TabB");
        await mgr.waitForSelector(`${tab("s_tabB")}.active`, { timeout: 8000 }).catch(() => {});
        const reopened = await value();
        check(
            "tabs: closing a tab with unsaved edits asks, drops them and shows its neighbor",
            /Discard unsaved changes to TabB\/index\.ts\?/.test(afterClose.asked.join()) && !afterClose.tabs.some((t) => t.includes("s_tabB")) && afterClose.value === "// a\n" && stored === "// b\n" && reopened === "// b\n",
            JSON.stringify({ ...afterClose, stored, reopened })
        );
        const shown = (): Promise<{ uri: string; value: string }> =>
            mgr.evaluate(() => {
                const m = (window as any).monaco.editor.getEditors()[0].getModel();
                return { uri: m ? String(m.uri) : "", value: m ? m.getValue() : "" };
            });
        const row = (id: string) => `#script-list li.script-item[data-id="${id}"]`;
        // settings.json loads from the background; a script opened before it arrives stays shown, and Save saves the script
        await openScript("s_tabA", "TabA");
        await mgr.evaluate((r: string[]) => {
            (document.querySelector(r[0]) as HTMLElement).click();
            (document.querySelector(r[1]) as HTMLElement).click();
        }, [row("__settings__"), row("s_tabB")]);
        await mgr.waitForTimeout(1000);
        const raced = await shown();
        check("tabs: a file opened while settings.json loads stays shown", raced.uri.endsWith("/TabB/index.ts") && raced.value === "// b\n", JSON.stringify(raced));
        // saving one data folder file leaves another's unsaved edits alone
        const appendNewline = () => mgr.evaluate(() => {
            const ed = (window as any).monaco.editor.getEditors()[0];
            const end = ed.getModel().getFullModelRange().getEndPosition();
            ed.executeEdits("t", [{ range: { startLineNumber: end.lineNumber, startColumn: end.column, endLineNumber: end.lineNumber, endColumn: end.column }, text: "\n" }]);
        });
        const dataA = "tdata:TabA/.tweak/settings.json";
        const dataB = "tdata:TabB/.tweak/settings.json";
        await mgr.click(row(dataA));
        await mgr.waitForFunction(() => /TabA\/\.tweak\/settings\.json$/.test(String((window as any).monaco.editor.getEditors()[0].getModel()?.uri)), null, { timeout: 8000 }).catch(() => {});
        const aBefore = (await shown()).value;
        await appendNewline();
        await mgr.click(row(dataB));
        await mgr.waitForFunction(() => /TabB\/\.tweak\/settings\.json$/.test(String((window as any).monaco.editor.getEditors()[0].getModel()?.uri)), null, { timeout: 8000 }).catch(() => {});
        await appendNewline();
        await mgr.locator("#btn-save").click();
        await mgr.waitForFunction(() => document.querySelector("#btn-save")?.getAttribute("data-state") === "saved", null, { timeout: 8000 }).catch(() => {});
        const afterSave = { tabs: await tabIds(), save: await mgr.getAttribute("#btn-save", "data-state") };
        await mgr.click(tab(dataA));
        await mgr.waitForFunction(() => /TabA\/\.tweak\/settings\.json$/.test(String((window as any).monaco.editor.getEditors()[0].getModel()?.uri)), null, { timeout: 8000 }).catch(() => {});
        const aAfter = (await shown()).value;
        check(
            "tabs: saving a data folder file keeps another's unsaved edits; the saved one is clean",
            aBefore.length > 0 && aAfter === aBefore + "\n" && afterSave.tabs.includes(`${dataA}*`) && afterSave.tabs.includes(dataB) && afterSave.save === "saved",
            JSON.stringify({ aBefore, aAfter, ...afterSave })
        );
        await mgr.click(`${tab(dataA)} .editor-tab-close`);
        // a file deleted elsewhere keeps its unsaved edits, also in a tab that isn't shown
        await openScript("s_tabB", "TabB");
        await mgr.waitForFunction(() => String((window as any).monaco.editor.getEditors()[0].getModel()?.uri).endsWith("/TabB/index.ts"), null, { timeout: 8000 }).catch(() => {});
        await mgr.evaluate(() => (window as any).monaco.editor.getEditors()[0].trigger("t", "type", { text: "// keep me\n" }));
        await mgr.click(`${row("s_tabA")}`);
        await mgr.waitForFunction(() => String((window as any).monaco.editor.getEditors()[0].getModel()?.uri).endsWith("/TabA/index.ts"), null, { timeout: 8000 }).catch(() => {});
        await mgrSend({ type: "deleteScript", id: "s_tabB" });
        await mgr.waitForTimeout(1500);
        const orphanTabs = await tabIds();
        await mgr.click(tab("s_tabB")).catch(() => {});
        await mgr.waitForTimeout(500);
        const orphan = await shown();
        check(
            "tabs: a file deleted elsewhere keeps its tab and unsaved edits when it isn't the shown one",
            orphanTabs.some((t) => t.includes("s_tabB*")) && orphan.uri.endsWith("/TabB/index.ts") && orphan.value.startsWith("// keep me"),
            JSON.stringify({ orphanTabs, orphan })
        );
        await mgr.click(`${tab("s_tabB")} .editor-tab-close`).catch(() => {});
        await mgr.waitForTimeout(800);
        const closedOrphan = { tabs: await tabIds(), row: !!(await mgr.$(row("s_tabB"))) };
        check("tabs: closing it drops the deleted file", !closedOrphan.tabs.some((t) => t.includes("s_tabB")) && !closedOrphan.row, JSON.stringify(closedOrphan));
        mgr.off("dialog", onDialog);
        await deleteTweak(mgrSend, "TabA");
        await deleteTweak(mgrSend, "TabB");
    }
    // save conflict: the stored copy changes while the editor holds unsaved edits
    await mgr.bringToFront();
    await saveTweak(mgrSend, "s_conf", "Conflicted", "// v1\n");
    await openScript("s_conf", "Conflicted");
    await mgr.waitForFunction(() => (window as any).monaco.editor.getEditors()[0].getValue() === "// v1\n", null, { timeout: 8000 }).catch(() => {});
    await mgr.evaluate(() => (window as any).monaco.editor.getEditors()[0].trigger("t", "type", { text: "// mine\n" }));
    await saveTweak(mgrSend, "s_conf", "Conflicted", "// theirs\n");
    await mgr.waitForTimeout(500);
    await mgr.locator("#btn-save").click();
    const conflictShown = await mgr.waitForSelector("#conflict-dialog .conflict-diff", { timeout: 8000 }).then(() => true, () => false);
    const focusedIn = await mgr.evaluate(() => !!document.activeElement?.closest("#conflict-dialog"));
    await mgr.keyboard.press("x"); // must not reach the editor behind the dialog
    await mgr.waitForTimeout(300); // past the arm delay
    await mgr.keyboard.press("t"); // Take theirs
    await mgr.waitForTimeout(300);
    const afterTheirs = await mgr.evaluate(() => (window as any).monaco.editor.getEditors()[0].getValue());
    check("saving over an outside change opens the conflict diff; T takes theirs", conflictShown && focusedIn && afterTheirs === "// theirs\n", JSON.stringify({ conflictShown, focusedIn, afterTheirs }));
    // two quick saves in a row: the second waits for the first's baseline
    await mgr.evaluate(() => (window as any).monaco.editor.getEditors()[0].trigger("t", "type", { text: "// a\n" }));
    await mgr.evaluate(() => {
        const ed = (window as any).monaco.editor.getEditors()[0];
        (document.querySelector("#btn-save") as HTMLElement).click();
        ed.trigger("t", "type", { text: "// b\n" });
        (document.querySelector("#btn-save") as HTMLElement).click();
    });
    await mgr.waitForTimeout(1000);
    const quick = await mgr.evaluate(async () => ({
        dialog: !!document.querySelector("#conflict-dialog"),
        text: (window as any).monaco.editor.getEditors()[0].getValue(),
        stored: ((await new Promise((r) => chrome.runtime.sendMessage({ type: "listScripts" }, r))) as any[]).find((s) => s.id === "s_conf")?.code,
    }));
    if (quick.dialog) await mgr.keyboard.press("Escape");
    check("two quick saves don't raise a conflict", !quick.dialog && quick.stored === quick.text && quick.text.includes("// b"), JSON.stringify(quick));
    // saving code with a compile error still stores it: fixing it and saving again isn't a conflict
    await mgr.evaluate(() => (window as any).monaco.editor.getEditors()[0].trigger("t", "type", { text: "const = ;\n" }));
    await mgr.locator("#btn-save").click();
    await mgr.waitForTimeout(1000);
    await mgr.evaluate(() => {
        const m = (window as any).monaco.editor.getEditors()[0].getModel();
        m.setValue(m.getValue().replace("const = ;\n", "// fixed\n"));
    });
    await mgr.locator("#btn-save").click();
    await mgr.waitForTimeout(1000);
    const fixed = await mgr.evaluate(async () => ({
        dialog: !!document.querySelector("#conflict-dialog"),
        stored: ((await new Promise((r) => chrome.runtime.sendMessage({ type: "listScripts" }, r))) as any[]).find((s) => s.id === "s_conf")?.code,
    }));
    if (fixed.dialog) await mgr.keyboard.press("Escape");
    check("fixing a compile error and saving again doesn't raise a conflict", !fixed.dialog && fixed.stored?.includes("// fixed"), JSON.stringify(fixed));
    for (const dir of ["Conflicted", "Thrower", "Broken", "Typed", "Typed2"]) await deleteTweak(mgrSend, dir);
});

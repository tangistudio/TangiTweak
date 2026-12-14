import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSnapshot } from "valtio";
import { logSegments, opensInTab } from "../logLinks";
import { LOG } from "../logQuery";
import { quoteValue } from "../network/netQuery";
import { actions } from "../shell/actions";
import { explorer, SETTINGS_ID, tweakDataId } from "../state/explorer";
import { SETTINGS_FILE } from "../../shared/settingsJson";
import { scriptFileName } from "../../shared/scriptName";
import { addLogTerm, logState, shownLines, type LogItem, type LogScroll } from "../state/log";
import type { LogTags } from "../../shared/debugLog";

const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
const atEnd = (box: HTMLElement): boolean => box.scrollTop + box.clientHeight >= box.scrollHeight - 4;
const setScroll = (s: LogScroll): void => void (logState.scroll = s);

/** Log links: browser-viewable URIs open in a tab, other schemes (vscode:, mailto:…) go to the OS. */
function openLogLink(e: MouseEvent): void {
    const a = (e.target as Element).closest?.("a.log-link") as HTMLAnchorElement | null;
    if (!a || e.button > 1) return;
    e.preventDefault();
    const uri = a.getAttribute("href")!;
    if (opensInTab(uri)) {
        chrome.tabs.create({ url: uri, active: !(e.metaKey || e.ctrlKey || e.button === 1) }, () => void chrome.runtime.lastError);
        return;
    }
    // external protocols launch only from a user gesture on a page, never chrome.tabs
    const launch = Object.assign(document.createElement("a"), { href: uri });
    document.body.appendChild(launch);
    launch.click();
    launch.remove();
}

/** A line's tags as chips (tab, frame, tweak, operation, file); clicking one filters by it. */
function tagChips(t: LogTags): Chip[] {
    const chips: Chip[] = [];
    if (t.tabId !== undefined) chips.push({ label: `tab ${t.tabId}`, term: `tab:${t.tabId}`, title: `Tab ${t.tabId}`, tabId: t.tabId });
    if (t.frameId) chips.push({ label: `frame ${t.frameId}`, term: `frame:${t.frameId}`, title: `Frame ${t.frameId}${t.documentId ? ` (document ${t.documentId})` : ""}` });
    const tweak = t.tweak || t.tweakId;
    if (tweak) chips.push({ label: tweak, term: `tweak:${quoteValue(tweak, "tweak", LOG)}`, title: `Tweak ${tweak}`, tweakId: t.tweakId });
    if (t.op) chips.push({ label: t.op, term: `op:${quoteValue(t.op, "op", LOG)}`, title: `Operation ${t.op}` });
    if (t.file) chips.push({ label: t.file.split("/").pop() || t.file, term: `file:${quoteValue(t.file, "file", LOG)}`, title: `File ${t.file}`, file: t.file });
    return chips;
}

interface Chip {
    label: string;
    term: string;
    title: string;
    /** a tab chip: ⌘/Ctrl-click shows the tab; its title and URL on hover */
    tabId?: number;
    /** a tweak chip: ⌘/Ctrl-click opens the tweak */
    tweakId?: string;
    /** a file chip: ⌘/Ctrl-click opens the file (a store's JSON, a script, a data file…) */
    file?: string;
}

/** the Editor's id of the file at `path` (as in the Explorer), if it has it */
function fileIdOf(path: string): string | undefined {
    if (path === SETTINGS_FILE) return SETTINGS_ID;
    if (explorer.tweakData.some((d) => d.path === path)) return tweakDataId(path);
    const data = explorer.dataFiles.find((d) => d.path === path);
    if (data) return data.id;
    return explorer.scripts.find((s) => scriptFileName(s.meta.name) === path || s.meta.name === path)?.id;
}

const MOD = isMac ? "⌘" : "Ctrl";

/** a tab's title and URL, or that it's closed */
const tabInfo = (tabId: number): Promise<string> =>
    new Promise((resolve) => {
        if (!chrome.tabs?.get) return resolve("");
        chrome.tabs.get(tabId, (tab) => resolve(chrome.runtime.lastError || !tab ? "(closed)" : [tab.title, tab.url].filter(Boolean).join("\n")));
    });

/** show a tab: select it and bring its window forward */
function showTab(tabId: number): void {
    chrome.tabs.update(tabId, { active: true }, (tab) => {
        if (chrome.runtime.lastError || !tab) return actions.status(`tab ${tabId} is closed`, "error");
        chrome.windows?.update(tab.windowId, { focused: true }, () => void chrome.runtime.lastError);
    });
}

function TagChip({ c }: { c: Chip }) {
    // the tab's title and URL, read each time the pointer comes over it
    const [tab, setTab] = useState<string | null>(null);
    const fileId = c.file ? fileIdOf(c.file) : undefined;
    const go = c.tabId !== undefined ? `${MOD}-click: show the tab` : c.tweakId && known(c.tweakId) ? `${MOD}-click: open the tweak` : fileId ? `${MOD}-click: open the file` : "";
    const title = [c.title, tab, `Click to filter: ${c.term}`, go].filter(Boolean).join("\n");
    return (
        <button
            type="button"
            className="log-tag"
            title={title}
            onMouseEnter={c.tabId !== undefined ? () => void tabInfo(c.tabId!).then(setTab) : undefined}
            onClick={(e) => {
                if (e.metaKey || e.ctrlKey) {
                    if (c.tabId !== undefined) return showTab(c.tabId);
                    if (c.tweakId && known(c.tweakId)) return actions.select(c.tweakId);
                    const id = c.file ? fileIdOf(c.file) : undefined;
                    if (id) return actions.select(id);
                }
                addLogTerm(c.term);
            }}
        >
            {c.label}
        </button>
    );
}

const known = (id: string): boolean => explorer.scripts.some((s) => s.id === id);

const LogLineView = memo(function LogLineView({ e, mark }: { e: LogItem; mark: RegExp | null }) {
    const { text, level } = e;
    // highlight within the message, not the time prefix
    const m = mark?.exec(e.message);
    const at = m ? text.length - e.message.length + m.index : -1;
    return (
        <div className={`log-line ${level}`} data-text={text} data-level={level} data-source={e.source} data-body={text.replace(/^\[[^\]]*\]\s*/, "")}>
            <time>{text.match(/^\[[^\]]*\]/)?.[0] || ""}</time>
            <span className={`lv ${level}`}>{level}</span>
            {e.tags ? tagChips(e.tags).map((c) => <TagChip key={c.term} c={c} />) : null}
            {e.ctx ? (
                <span className="log-ctx" data-ctx={e.ctx} title={`ran in: ${e.ctx}`}>
                    {e.ctx} ›
                </span>
            ) : null}
            {logSegments(text, m?.[0] ? [at, at + m[0].length] : undefined).map((seg, i) => {
                const node = seg.mark ? <mark key={i}>{seg.text}</mark> : seg.text;
                if (!seg.uri) return node;
                return (
                    <a key={i} className="log-link" href={seg.uri} title={`${seg.uri}\nClick to open · ${isMac ? "⌘" : "Ctrl"}-click: in the background`}>
                        {node}
                    </a>
                );
            })}
            {e.tags?.url && /^https?:/.test(e.tags.url) && !e.message.includes(e.tags.url) ? (
                <a className="log-link log-url" href={e.tags.url} title={`${e.tags.url}\nClick to open · ${isMac ? "⌘" : "Ctrl"}-click: in the background`}>
                    {e.tags.url}
                </a>
            ) : null}
        </div>
    );
});

/** The Log: the newest lines that pass the level and the filter, following the end unless scrolled up or locked. */
export function LogView({ hidden }: { hidden: boolean }) {
    const snap = useSnapshot(logState);
    const lines = useMemo(shownLines, [snap.version, snap.level, snap.cap, snap.filter]);
    const box = useRef<HTMLDivElement>(null);
    /** where we last put the scroll, so our own scrolling isn't mistaken for the user's */
    const ownTop = useRef(0);
    const scroll = snap.scroll;
    useLayoutEffect(() => {
        const b = box.current!;
        if (scroll === "follow") b.scrollTop = b.scrollHeight;
        ownTop.current = b.scrollTop;
    });
    return (
        <div
            id="log-entries"
            ref={box}
            hidden={hidden}
            onClick={(e) => openLogLink(e.nativeEvent)}
            onAuxClick={(e) => openLogLink(e.nativeEvent)}
            // react before the next line yanks the view back down
            onWheel={(e) => {
                if (e.deltaY < 0 && logState.scroll === "follow" && box.current!.scrollTop > 0) setScroll("paused");
            }}
            onScroll={() => {
                const b = box.current!;
                if (logState.scroll === "locked" || Math.abs(b.scrollTop - ownTop.current) < 2) return;
                ownTop.current = b.scrollTop;
                const end = atEnd(b);
                if (end !== (logState.scroll === "follow")) setScroll(end ? "follow" : "paused");
            }}
        >
            {lines.map((e) => (
                <LogLineView key={e.seq} e={e} mark={snap.filter.mark} />
            ))}
        </div>
    );
}

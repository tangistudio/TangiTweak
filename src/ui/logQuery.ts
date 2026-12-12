/**
 * Log filter language: the Network query syntax (netQuery.ts) over log lines.
 *
 *   word, "two words", /regex/   → message contains
 *   level:warn  level:>=warn      source:pipeline      is:observed  is:link
 *   tab:812  frame:0  tweak:"Dark mode"  op:reload#4  url:example.com  file:a.json  bundle:3f2a
 */
import { dialect, strTest, valueError, type QNode, type QValue, type Test } from "./network/netQuery";
import { logSegments } from "./logLinks";
import type { LogTags } from "../shared/debugLog";

/** one log line as the filter sees it */
export interface LogLine {
    /** the message, without the time prefix */
    message: string;
    level: string;
    source: string;
    observed?: boolean;
    /** who/where the line is about (tab, frame, tweak…), see shared/debugLog.ts */
    tags?: LogTags;
}
export interface LogSuggest {
    sources: string[];
    /** tab ids seen in the buffer */
    tabs?: number[];
    /** tweak names seen in the buffer */
    tweaks?: string[];
}

/** tag fields: a line without the tag never matches (so `-tab:812` keeps untagged lines) */
const TAG_TEXT: Record<string, (t: LogTags) => (string | undefined)[]> = {
    tweak: (t) => [t.tweak, t.tweakId],
    url: (t) => [t.url],
    op: (t) => [t.op],
    file: (t) => [t.file],
    bundle: (t) => [t.bundle],
};

function idTest(field: "tabId" | "frameId", v: QValue): Test {
    if (!/^\d+$/.test(v.text.trim())) throw valueError(`${field === "tabId" ? "tab" : "frame"}: expects a number`);
    const n = Number(v.text);
    return (l: LogLine) => l.tags?.[field] === n;
}

const LEVELS = ["debug", "info", "warn", "error"];
const LEVEL_HELP: Record<string, string> = { debug: "Debug", info: "Info", warn: "Warning", error: "Error" };

const IS_VALUES: { name: string; help: string; test: (l: LogLine) => boolean }[] = [
    { name: "observed", help: "A script ran without changing the request", test: (l) => !!l.observed },
    { name: "link", help: "Has a link", test: (l) => logSegments(l.message).some((s) => s.uri) },
];

function levelTest(v: QValue): Test {
    const m = /^(>=|<=|>|<|=)?([a-z]+)$/i.exec(v.text.trim());
    const rank = m ? LEVELS.indexOf(m[2].toLowerCase()) : -1;
    if (!m || rank < 0) throw valueError("level: expects debug, info, warn or error (>=warn: warnings and errors)");
    const op = m[1] ?? "";
    return (l: LogLine) => {
        const r = LEVELS.indexOf(l.level);
        return op === ">" ? r > rank : op === ">=" ? r >= rank : op === "<" ? r < rank && r >= 0 : op === "<=" ? r <= rank && r >= 0 : r === rank;
    };
}

function logValueTest(field: string, v: QValue): Test {
    switch (field) {
        case "level":
            return levelTest(v);
        case "is": {
            const t = IS_VALUES.find((x) => x.name === v.text.toLowerCase());
            if (!t) throw valueError(`is: expects ${IS_VALUES.map((x) => x.name).join(", ")}`);
            return t.test;
        }
        case "source": {
            const ok = strTest(v, false);
            return (l: LogLine) => ok(l.source);
        }
        case "tab":
            return idTest("tabId", v);
        case "frame":
            return idTest("frameId", v);
        case "tweak":
        case "url":
        case "op":
        case "file":
        case "bundle": {
            const ok = strTest(v, false);
            const of = TAG_TEXT[field];
            return (l: LogLine) => !!l.tags && of(l.tags).some((s) => s !== undefined && ok(s));
        }
        default: {
            const ok = strTest(v, false);
            return (l: LogLine) => ok(l.message);
        }
    }
}

function logFieldValues(field: string, data: LogSuggest): { value: string; detail?: string }[] {
    switch (field) {
        case "level":
            return [...LEVELS.map((value) => ({ value, detail: LEVEL_HELP[value] })), { value: ">=warn", detail: "Warnings and errors" }];
        case "source":
            return data.sources.map((value) => ({ value }));
        case "is":
            return IS_VALUES.map((x) => ({ value: x.name, detail: x.help }));
        case "tab":
            return (data.tabs ?? []).map((t) => ({ value: String(t) }));
        case "tweak":
            return (data.tweaks ?? []).map((value) => ({ value }));
        default:
            return [];
    }
}

export const LOG = dialect({
    fields: [
        { name: "message", kind: "text", help: "Message text" },
        { name: "source", kind: "text", help: "Script name or component (pipeline, page…)" },
        { name: "level", kind: "enum", help: "debug, info, warn, error; >=warn" },
        { name: "is", kind: "is", help: "observed, link" },
        { name: "tab", kind: "number", help: "Tab id" },
        { name: "tweak", kind: "text", help: "Tweak name (or id)" },
        { name: "frame", kind: "number", help: "Frame id (0: the top frame)" },
        { name: "url", kind: "text", help: "Page or request URL" },
        { name: "op", kind: "text", help: "One operation's lines: reload#4, sync#2, userScripts#7" },
        { name: "file", kind: "text", help: "Synced-folder file" },
        { name: "bundle", kind: "text", help: "Page bundle rev" },
    ],
    bare: "message",
    bareNoun: "message",
    valueTest: logValueTest,
    fieldValues: logFieldValues,
    quick: ["level", "source", "is", "tweak", "tab"],
    merge: new Set(["level", "source", "is", "tab", "tweak"]),
    modeKey: "wt.log.filterMode",
    initial: "",
    sample: "level:>=warn source:pipeline -is:observed",
    syntax: [
        ["word", "Message contains word (space = AND)"],
        ["field:value", "Field contains / equals value"],
        ["field:a,b", "Either value"],
        ["-term   NOT term", "Exclude"],
        ["a OR b   ( … )", "Either side; group with parentheses"],
        ['"two words"', "Quote spaces, commas, parentheses"],
        ["=value   val*   /re/", "Exact, wildcard (whole value), regex"],
        [">=warn   <info", "This level and above / below"],
    ],
    examples: [
        ["level:>=warn", "Warnings and errors"],
        ["source:pipeline", "What the engine's pipeline did"],
        ["/timeout|refused/", "Regex over the message"],
        ['level:error OR "failed"', "Errors, or anything that failed"],
        ["is:link -source:page", "Lines with a link, not from the page"],
        ["is:observed", "Handlers that ran without changing anything"],
        ["tab:812", "Everything about one tab (click a line's tab chip)"],
        ['tweak:"Dark mode" level:>=warn', "One tweak's warnings and errors"],
        ["op:reload#4", "The lines of one bundle reload"],
    ],
    note: "The level menu to the right also applies — pick Debug+ to see `debug` lines.",
});

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What to highlight in a shown line: the message words the query looks for (not the excluded ones). */
export function logHighlight(ast: QNode | null): RegExp | null {
    const parts: string[] = [];
    const walk = (n: QNode) => {
        if (n.k === "not") return;
        if (n.k !== "term") return n.items.forEach(walk);
        if (n.field !== null && n.field !== "message") return;
        for (const v of n.values) {
            if (v.regex) parts.push(v.text);
            else {
                const text = !v.raw.startsWith('"') && v.text.startsWith("=") ? v.text.slice(1) : v.text;
                const wild = !v.quoted && text.includes("*");
                if (text.replace(/\*/g, "")) parts.push(wild ? text.split("*").filter(Boolean).map(escapeRe).join(".*?") : escapeRe(text));
            }
        }
    };
    if (ast) walk(ast);
    if (!parts.length) return null;
    try {
        return new RegExp(parts.join("|"), "i");
    } catch {
        return null;
    }
}

import { useEffect, useMemo, useRef, useState } from "react";
import { FilterBar, effectiveQuery, initialFilterState } from "./network/NetFilterBar";
import { compileQuery, parseQuery, toBasic, type QNode } from "./network/netQuery";
import { LOG, logHighlight, type LogLine, type LogSuggest } from "./logQuery";
import { onAddLogTerm } from "./state/log";

export interface LogFilter {
    test: (l: LogLine) => boolean;
    /** what to highlight in shown lines */
    mark: RegExp | null;
}

/** The Log's filter bar (Basic chips / Advanced query, as in Network); `onFilter` gets every new filter. */
export function LogFilterBar({ data, onFilter }: { data: () => LogSuggest; onFilter: (f: LogFilter) => void }) {
    const [fq, setFq] = useState(() => initialFilterState(LOG));
    const query = effectiveQuery(fq, LOG);
    const parsed = useMemo(() => parseQuery(query, LOG), [query]);
    // while the query has an error, keep filtering by the last valid one
    const lastGood = useRef<{ query: string; ast: QNode | null }>({ query: "", ast: null });
    if (!parsed.error) lastGood.current = { query, ast: parsed.ast };
    const good = lastGood.current;
    useEffect(() => void onFilter({ test: compileQuery<LogLine, null>(good.ast, null), mark: logHighlight(good.ast) }), [good.query]);
    // a line's tag chip narrows the filter (AND)
    useEffect(() => {
        onAddLogTerm((term) =>
            setFq((s) => {
                const q = effectiveQuery(s, LOG).trim();
                if (q.split(/\s+/).includes(term)) return s;
                const next = q ? `${q} ${term}` : term;
                return { ...s, query: next, basic: toBasic(parseQuery(next, LOG).ast) };
            })
        );
        return () => onAddLogTerm(null);
    }, []);
    return (
        <div className="net-toolbar">
            <FilterBar dialect={LOG} state={fq} onChange={setFq} error={parsed.error} data={data()} />
        </div>
    );
}

/**
 * Development and optimized onSite code, as the Editor shows it: the
 * setting, each tweak's state (background/engine/bundleMode.ts), the
 * toolbar badge and Settings → Optimized code.
 */
import { proxy } from "valtio";
import type { BundleMode, BundleModeSettings, BundleStatus } from "../../background/engine/bundleMode";
import { formatBytes } from "../network/netFormat";

export const bundleView = proxy({
    settings: null as BundleModeSettings | null,
    statuses: {} as Record<string, BundleStatus>,
    error: "",
});

function send<T>(msg: object): Promise<T> {
    return new Promise((resolve, reject) => {
        try {
            chrome.runtime.sendMessage(msg, (res) => {
                if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
                if (!res || res.error) return reject(new Error(res?.error || "No answer from the background"));
                resolve(res as T);
            });
        } catch (e) {
            reject(e);
        }
    });
}

/** reads the setting and each tweak's state afresh */
export async function refreshBundleModes(): Promise<void> {
    try {
        const r = await send<{ settings: BundleModeSettings; statuses: Record<string, BundleStatus> }>({ type: "getBundleModes" });
        bundleView.settings = r.settings;
        bundleView.statuses = r.statuses;
        bundleView.error = "";
    } catch (e: any) {
        bundleView.error = String(e?.message || e);
    }
}

/** saves the setting; tweaks are rebuilt with it, then the state is read again */
export async function saveBundleModes(next: BundleModeSettings): Promise<void> {
    bundleView.settings = next;
    try {
        await send({ type: "setBundleModes", settings: next });
    } catch (e: any) {
        bundleView.error = String(e?.message || e);
    }
    setTimeout(() => void refreshBundleModes(), 500);
}

/** `settings` with tweak `id` following `mode` ("follow": the global setting) */
export function withTweakMode(settings: BundleModeSettings, id: string, mode: Exclude<BundleMode, "auto"> | "follow"): BundleModeSettings {
    const tweaks = { ...settings.tweaks };
    if (mode === "follow") delete tweaks[id];
    else tweaks[id] = mode;
    return { mode: settings.mode, ...(Object.keys(tweaks).length ? { tweaks } : {}) };
}

let watchers = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
/** keeps {@link bundleView} current while something shows it: often while a tweak is being optimized or about to be, else every 30 s */
export function watchBundleModes(): () => void {
    const tick = async (): Promise<void> => {
        await refreshBundleModes();
        if (!watchers) return;
        const now = Date.now();
        const soon = Object.values(bundleView.statuses).some((s) => s.state === "optimizing" || (s.optimizesAt !== undefined && s.optimizesAt - now < 60_000));
        timer = setTimeout(() => void tick(), soon ? 3_000 : 30_000);
    };
    if (!watchers++) void tick();
    return () => {
        if (--watchers) return;
        clearTimeout(timer);
        timer = undefined;
    };
}

const minutes = (ms: number): string => {
    const m = Math.ceil(ms / 60_000);
    return m <= 1 ? "a minute" : `${m} min`;
};
const percentSmaller = (s: BundleStatus): string => (s.devBytes ? `−${Math.round((1 - s.optimizedBytes / s.devBytes) * 100)}%` : "");

/**
 * What the toolbar badge says about a tweak's onSite code; null when it
 * imports no packages (nothing to optimize: it always runs as written).
 *
 * @example
 * bundleBadge({ mode: "auto", state: "dev", optimizesAt: now + 12 * 60_000, devBytes: 2_670_000, optimizedBytes: 2_670_000, modules: 389, done: 0 }, now)
 * // → { label: "Development", state: "dev", title: "Development code: … (2.5 MB) as written. Auto optimizes it in 12 min if you don't change it. …" }
 */
export function bundleBadge(s: BundleStatus | undefined, now: number): { label: string; state: BundleStatus["state"]; title: string } | null {
    if (!s || !s.modules) return null;
    const pkgs = `its ${s.modules === 1 ? "package module" : `${s.modules} package modules`}`;
    const own = "Your own code always runs as written.";
    const change = "Click to change.";
    if (s.state === "optimized")
        return {
            label: "Optimized",
            state: s.state,
            title: `Optimized code: ${pkgs} minified, ${formatBytes(s.devBytes)} → ${formatBytes(s.optimizedBytes)} (${percentSmaller(s)}). Errors inside a package show minified lines; function names are kept. ${own} ${change}`,
        };
    if (s.state === "optimizing")
        return {
            label: `Optimizing ${Math.floor((s.done / s.modules) * 100)}%`,
            state: s.state,
            title: `Minifying ${pkgs} in the background, one at a time (${s.done} of ${s.modules} done). Pages keep the development code until it's done. ${change}`,
        };
    const when =
        s.mode === "dev"
            ? "It's set to always run development code."
            : s.optimizesAt !== undefined
              ? s.optimizesAt <= now
                  ? "Auto optimizes it shortly."
                  : `Auto optimizes it in ${minutes(s.optimizesAt - now)} if you don't change it.`
              : "";
    return {
        label: "Development",
        state: s.state,
        title: `Development code: ${pkgs} (${formatBytes(s.devBytes)}) as written, so errors and the debugger show readable package lines. ${when} ${own} ${change}`.replace(
            / {2,}/g,
            " "
        ),
    };
}

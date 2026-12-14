/**
 * Is TangiTweak running in a tab's page? Chrome doesn't add content
 * scripts to tabs already open when the extension starts (install, update,
 * reload), and the old copy is cut off: nothing runs there until the tab
 * reloads. Shown on the toolbar badge and explained in the popup.
 */
export type TabStatus = "ok" | "reload" | "reload-tweak" | "no-access";

// pages the browser never lets extensions into: nothing to fix there
const CLOSED = /^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore|addons\.mozilla\.org|microsoftedge\.microsoft\.com\/addons)(\/|$)/i;

/** Main frame from `webNavigation.getFrame`: true when the browser is showing an error page. */
export function isErrorFrame(frame: { errorOccurred?: boolean; url?: string } | null | undefined): boolean {
    if (!frame) return false;
    return !!frame.errorOccurred || (!!frame.url && !/^https?:/i.test(frame.url));
}

export async function tabStatus(
    tab: { url?: string; status?: string } | undefined,
    injected: () => Promise<boolean>,
    hasAccess: (origin: string) => Promise<boolean>,
    failed: () => Promise<boolean> = async () => false
): Promise<TabStatus> {
    const url = tab?.url;
    if (!url || !/^https?:/i.test(url) || tab.status !== "complete" || CLOSED.test(url)) return "ok";
    const u = new URL(url);
    // Chrome's PDF viewer isn't a page content scripts run in
    if (/\.pdf$/i.test(u.pathname)) return "ok";
    if (!(await hasAccess(u.origin))) return "no-access";
    if (await injected()) return "ok";
    if (await failed()) return "ok";
    return "reload";
}

export const TAB_NOTICE: Record<Exclude<TabStatus, "ok">, { lines: string[]; action: string }> = {
    "reload-tweak": {
        lines: ["A tweak needs this tab to reload.", "The browser couldn't start its updated page code in this document."],
        action: "Reload tab",
    },
    reload: {
        lines: ["TangiTweak isn't running on this tab.", "It was open before TangiTweak was installed or updated.", "Reload the tab to turn it on."],
        action: "Reload tab",
    },
    "no-access": {
        lines: ["TangiTweak can't run on this site.", "Its site access is turned off in the browser."],
        action: "Allow and reload",
    },
};

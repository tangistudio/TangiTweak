/**
 * The install page's and the Explorer's requests about installed packages
 * (engine/packages.ts) and the npm downloads they import
 * (engine/packageImports.ts).
 */
import { analyzePackage, applyPending, checkPackages, dismissPending, forgetPackage, installPackage, listPackages, offerPackage, rollbackPackage, setAutoUpdate, upgradePackage } from "../engine/packages";
import { requestPackages } from "../engine/packageImports";
import type { Route } from "./router";

export const packageRoutes: Record<string, Route> = {
    // where each npm URL stands (starting the downloads it needs)
    packageStatus: async (msg) => ({ statuses: await requestPackages(Array.isArray(msg.urls) ? msg.urls.map(String) : []) }),
    listPackages: () => listPackages(),
    packageAnalyze: (msg) => analyzePackage(msg.fetched, msg.updateOf),
    packageInstall: (msg) => installPackage(msg.fetched, { enabled: msg.enabled !== false, autoUpdate: msg.autoUpdate !== false }),
    packageUpgrade: (msg) => upgradePackage(msg.fetched, { packageId: msg.packageId, autoUpdate: msg.autoUpdate !== false }),
    packageCheck: (msg) => checkPackages(msg.id),
    packageOffer: (msg) => offerPackage(msg.id, msg.fetched, !!msg.manual),
    packageApply: (msg) => applyPending(msg.id),
    packageDismiss: (msg) => dismissPending(msg.id),
    packageRollback: (msg) => rollbackPackage(msg.id),
    packageSetAutoUpdate: (msg) => setAutoUpdate(msg.id, !!msg.on),
    packageForget: (msg) => forgetPackage(msg.id),
};

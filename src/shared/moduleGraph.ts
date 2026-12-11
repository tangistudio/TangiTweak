/**
 * Per-script dependency closure signatures for incremental compilation and
 * change-set-scoped reloads.
 *
 * Each script's closure signature covers everything that can affect its
 * compile output: its own id, name, source and param values; its owning
 * bundle's `package.json`; every transitively imported script, data file and
 * npm package module; plus any unresolved specifiers (so creating or renaming
 * a previously missing file invalidates only the scripts that import it).
 *
 * @module
 */
import { builtinSpec } from "./builtinSpecs";
import { contentHash } from "./folderSync";
import { finalUrl, isUrlSpec, packageClosure, type PackageModules } from "./packageImports";
import { importResolver, importSpecs } from "./scriptImports";
import { createBundleIndex } from "./tweakBundle";

export interface GraphScript {
    id: string;
    name: string;
    code: string;
}

export interface GraphDataFile {
    path: string;
    text: string;
}

export interface ScriptGraph {
    /** Per-script closure signature, keyed by script id. */
    sigs: Map<string, string>;
    /** Transitive script ids in each script's closure (including itself), keyed by script id. */
    closures: Map<string, Set<string>>;
}

function stableJson(value: unknown): string {
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
    const keys = Object.keys(value as Record<string, unknown>).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
}

function hashText(text: string): string {
    return `${contentHash(text)}_${text.length.toString(36)}`;
}

/**
 * Computes per-script transitive closure signatures over the current script,
 * param, data-file and package snapshot.
 *
 * `recordedDeps` optionally supplies resolved dependency names/paths/URLs
 * observed on a prior compile (catching dynamic `require` calls).
 */
export function scriptGraph(
    scripts: readonly GraphScript[],
    paramValues?: Record<string, Record<string, unknown> | undefined>,
    dataFiles: readonly GraphDataFile[] = [],
    packages?: PackageModules,
    recordedDeps?: ReadonlyMap<string, readonly string[] | undefined>
): ScriptGraph {
    const bundles = createBundleIndex(
        scripts.map((s) => s.name),
        dataFiles
    );
    const dataHashes = new Map<string, string>();
    for (const d of dataFiles) dataHashes.set(d.path, hashText(d.text));

    const byName = new Map<string, GraphScript>();
    const codeHashes = new Map<string, string>();
    const paramHashes = new Map<string, string>();
    const bundleHashes = new Map<string, string>();
    for (const s of scripts) {
        if (!byName.has(s.name)) byName.set(s.name, s);
        codeHashes.set(s.id, hashText(s.code));
        paramHashes.set(s.id, hashText(stableJson(paramValues?.[s.id] ?? {})));
        const b = bundles.bundleOf(s.name);
        bundleHashes.set(s.id, b ? `${b.pkgPath}:${dataHashes.get(b.pkgPath) ?? ""}` : "");
    }

    const lookup = importResolver(
        scripts.map((s) => s.name),
        dataFiles.map((d) => d.path)
    );

    interface DirectDeps {
        scripts: string[];
        data: string[];
        pkgUrls: string[];
        missing: string[];
    }
    const directOf = new Map<string, DirectDeps>();
    for (const s of scripts) {
        const sDeps: string[] = [];
        const dDeps: string[] = [];
        const pDeps: string[] = [];
        const mDeps: string[] = [];
        for (const spec of importSpecs(s.code)) {
            if (builtinSpec(spec) && (isUrlSpec(spec) || !lookup(s.name, spec))) continue;
            if (isUrlSpec(spec)) {
                mDeps.push(`url:${spec}`);
                continue;
            }
            const bare = bundles.bareImport(s.name, spec);
            if (bare) {
                dDeps.push(bare.pkgPath);
                if ("url" in bare) pDeps.push(bare.url);
                else mDeps.push(`bare:${spec}:${bare.error}`);
                continue;
            }
            const found = lookup(s.name, spec);
            if (!found) mDeps.push(`miss:${s.name}:${spec}`);
            else if (found.kind === "data") dDeps.push(found.path);
            else sDeps.push(found.name);
        }
        for (const dep of recordedDeps?.get(s.id) ?? []) {
            if (byName.has(dep)) sDeps.push(dep);
            else if (dataHashes.has(dep)) dDeps.push(dep);
            else if (isUrlSpec(dep)) pDeps.push(dep);
            else mDeps.push(`dep:${dep}`);
        }
        directOf.set(s.id, { scripts: sDeps, data: dDeps, pkgUrls: pDeps, missing: mDeps });
    }

    const pkgModHash = new Map<string, string>();
    const modHash = (url: string): string => {
        let h = pkgModHash.get(url);
        if (h === undefined) {
            const m = packages?.modules?.[url];
            h = m ? hashText(`${m.js}\0${stableJson(m.requires)}`) : "!";
            pkgModHash.set(url, h);
        }
        return h;
    };

    const sigs = new Map<string, string>();
    const closures = new Map<string, Set<string>>();

    for (const root of scripts) {
        const visited = new Set<string>([root.id]);
        const queue: GraphScript[] = [root];
        const reachScripts: string[] = [];
        const reachData = new Set<string>();
        const reachPkgUrls = new Set<string>();
        const reachMissing = new Set<string>();

        while (queue.length) {
            const cur = queue.shift()!;
            reachScripts.push(`${cur.id}|${cur.name}|${codeHashes.get(cur.id)}|${paramHashes.get(cur.id)}|${bundleHashes.get(cur.id)}`);
            const direct = directOf.get(cur.id);
            if (!direct) continue;
            for (const d of direct.data) reachData.add(d);
            for (const u of direct.pkgUrls) reachPkgUrls.add(u);
            for (const m of direct.missing) reachMissing.add(m);
            for (const name of direct.scripts) {
                const target = byName.get(name);
                if (!target) {
                    reachMissing.add(`script:${name}`);
                    continue;
                }
                if (!visited.has(target.id)) {
                    visited.add(target.id);
                    queue.push(target);
                }
            }
        }

        reachScripts.sort();
        const dataPart = [...reachData].sort().map((p) => `${p}:${dataHashes.get(p) ?? "!"}`);
        const pkgPart: string[] = [];
        if (reachPkgUrls.size) {
            const sortedUrls = [...reachPkgUrls].sort();
            for (const u of sortedUrls) {
                pkgPart.push(`req:${u}=${finalUrl(packages, u) ?? ""}:${packages?.failed?.[u] ?? ""}`);
            }
            if (packages) {
                for (const u of [...packageClosure(packages, sortedUrls)].sort()) {
                    pkgPart.push(`mod:${u}=${modHash(u)}`);
                }
            }
        }
        const missPart = [...reachMissing].sort();
        const raw = JSON.stringify([root.id, root.name, reachScripts, dataPart, pkgPart, missPart]);
        sigs.set(root.id, hashText(raw));
        closures.set(root.id, visited);
    }

    return { sigs, closures };
}

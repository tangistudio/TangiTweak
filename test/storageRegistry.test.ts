import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
    STORAGE_KEYS,
    STORAGE_REGISTRY,
    classifyLocalKey,
    classifySessionKey,
    findOrphanScriptStoreKeys,
    matchesSessionStoreKey,
    registeredKeysForArea,
    scriptIdFromLocalStoreKey,
} from "../src/background/storageRegistry";

describe("storageRegistry", () => {
    it("has unique (area, key) entries and covers both storage areas", () => {
        const seen = new Set<string>();
        for (const spec of STORAGE_REGISTRY) {
            const id = `${spec.area}:${spec.key}`;
            expect(seen.has(id)).toBe(false);
            seen.add(id);
        }
        expect(registeredKeysForArea("local").length).toBeGreaterThan(0);
        expect(registeredKeysForArea("session").length).toBeGreaterThan(0);
    });

    it("classifies local storage keys into the expected usage buckets", () => {
        expect(classifyLocalKey(STORAGE_KEYS.SCRIPTS)).toBe("scripts");
        expect(classifyLocalKey(STORAGE_KEYS.DATA_FILES)).toBe("dataFiles");
        expect(classifyLocalKey(STORAGE_KEYS.PACKAGE_MODULES)).toBe("packageModules");
        expect(classifyLocalKey(STORAGE_KEYS.PACKAGE_TYPINGS)).toBe("packageTypings");
        expect(classifyLocalKey(STORAGE_KEYS.ANALYZE_CACHE)).toBe("analyzeCache");
        expect(classifyLocalKey(STORAGE_KEYS.FOLDER_SYNC_KNOWN)).toBe("folderSync");
        expect(classifyLocalKey(STORAGE_KEYS.FOLDERS)).toBe("folderSync");
        expect(classifyLocalKey(STORAGE_KEYS.SCRIPT_ORDER)).toBe("folderSync");
        expect(classifyLocalKey(STORAGE_KEYS.META_VERSION)).toBe("folderSync");
        expect(classifyLocalKey(STORAGE_KEYS.PARAMS)).toBe("tweakStores");
        expect(classifyLocalKey(STORAGE_KEYS.SCRIPT_LAYERS)).toBe("tweakStores");
        expect(classifyLocalKey(`${STORAGE_KEYS.SCRIPT_STORE_PREFIX}abc`)).toBe("tweakStores");
        expect(classifyLocalKey("resLogLevel")).toBe("settings");
    });

    it("classifies session storage keys and attributes per-script snapshots", () => {
        expect(classifySessionKey(`${STORAGE_KEYS.SESSION_STORES_PREFIX}s1`)).toBe("sessionStores");
        expect(classifySessionKey(`${STORAGE_KEYS.SESSION_STORES_PREFIX}s1.page:42`)).toBe("sessionStores");
        expect(classifySessionKey(STORAGE_KEYS.SESSION_PAGES)).toBe("sessionOther");

        expect(matchesSessionStoreKey("ttStores.s1", "s1")).toBe(true);
        expect(matchesSessionStoreKey("ttStores.s1.page:1", "s1")).toBe(true);
        expect(matchesSessionStoreKey("ttStores.s10", "s1")).toBe(false);
    });

    it("extracts script IDs from per-script store keys and finds orphans", () => {
        expect(scriptIdFromLocalStoreKey("resStore.abc123")).toBe("abc123");
        expect(scriptIdFromLocalStoreKey("resScripts")).toBeNull();

        const orphans = findOrphanScriptStoreKeys(
            {
                resScripts: {},
                "resStore.live": { a: 1 },
                "resStore.deleted1": { b: 2 },
                "resStore.deleted2": { c: 3 },
                resParams: {},
            },
            new Set(["live"])
        );
        expect(orphans.sort()).toEqual(["resStore.deleted1", "resStore.deleted2"]);
    });

    // Chrome serializes every storage change (old and new value) to every
    // context only while someone listens on `storage.onChanged`; a single
    // any-area listener makes each session write pay for it too.
    it("listens on storage.local.onChanged, never the any-area storage.onChanged", () => {
        const offenders = (readdirSync("src", { recursive: true }) as string[])
            .filter((f) => /\.tsx?$/.test(f))
            .filter((f) => /storage\??\.onChanged/.test(readFileSync(`src/${f}`, "utf8").replace(/\/\/.*$/gm, "")));
        expect(offenders).toEqual([]);
    });
});

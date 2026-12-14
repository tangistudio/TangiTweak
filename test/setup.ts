// scripts import their API (`import { tweak } from "tangitweak"`): compile them
// as the background does, through the TS → JS transpiler
import "../src/shared/transpile";
// the sandbox (the only eval context) runs in-process
import "./inProcessSandbox";
// tweak data lives in IndexedDB (engine/storeDb): an empty one for each test
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { beforeEach } from "vitest";

beforeEach(() => {
    (globalThis as any).indexedDB = new IDBFactory();
});

/**
 * The File System Access API in memory, for the fake browser: one
 * origin-private file system (OPFS, `navigator.storage.getDirectory()`)
 * shared by the extension's worker and pages, as Chrome's is per origin.
 * Folder sync reads and writes it through handles stored in IndexedDB, and
 * the offscreen document watches it with `FileSystemObserver`.
 *
 * Handles name an entry (the same one after a move into IndexedDB and back);
 * a file's `lastModified` moves on with every write; errors are Chrome's
 * DOMExceptions (NotFoundError, TypeMismatchError, InvalidModificationError).
 */

type Entry = DirEntry | FileEntry;
interface DirEntry {
    kind: "directory";
    children: Map<string, Entry>;
}
interface FileEntry {
    kind: "file";
    data: Uint8Array;
    lastModified: number;
}

const trace = (s: string) => process.env.FAKE_BROWSER_TRACE && console.log(`[trace fs] ${s}`);
const fail = (name: string, message: string) => new DOMException(message, name);
let clock = 0;
/** each write's time: later than the one before, even within a millisecond */
const now = () => (clock = Math.max(clock + 1, Date.now()));

export interface FsChange {
    type: "appeared" | "disappeared" | "modified";
    /** from the root */
    path: string[];
}

/** an in-memory file system; `changed` hears every change (for FileSystemObserver) */
export class MemoryFs {
    readonly root: DirEntry = { kind: "directory", children: new Map() };
    readonly listeners = new Set<(c: FsChange) => void>();

    changed(c: FsChange): void {
        for (const l of this.listeners) l(c);
    }

    rootHandle(): FakeDirectoryHandle {
        return new FakeDirectoryHandle(this, this.root, "", []);
    }

    /** the path of `entry` from the root (null if it isn't in this file system any more) */
    pathOf(entry: Entry, dir: DirEntry = this.root, at: string[] = []): string[] | null {
        for (const [name, e] of dir.children) {
            if (e === entry) return [...at, name];
            if (e.kind === "directory") {
                const p = this.pathOf(entry, e, [...at, name]);
                if (p) return p;
            }
        }
        return null;
    }
}

abstract class FakeHandle {
    constructor(
        readonly fs: MemoryFs,
        readonly entry: Entry,
        readonly name: string,
        /** where it was got, from the root */
        readonly path: string[]
    ) {}
    abstract get kind(): "file" | "directory";
    async isSameEntry(other: unknown): Promise<boolean> {
        return other instanceof FakeHandle && other.entry === this.entry;
    }
    async queryPermission(_o?: unknown): Promise<PermissionState> {
        return "granted";
    }
    async requestPermission(_o?: unknown): Promise<PermissionState> {
        return "granted";
    }
}

export class FakeFileHandle extends FakeHandle {
    get kind(): "file" {
        return "file";
    }
    private get file(): FileEntry {
        return this.entry as FileEntry;
    }
    async getFile(): Promise<File> {
        if (!this.fs.pathOf(this.entry)) throw fail("NotFoundError", "A requested file or directory could not be found at the time an operation was processed.");
        return new File([this.file.data.slice()], this.name, { lastModified: this.file.lastModified });
    }
    async createWritable(opts: { keepExistingData?: boolean } = {}): Promise<FakeWritable> {
        return new FakeWritable(this, opts.keepExistingData ? this.file.data.slice() : new Uint8Array());
    }
    /** a writable's close: the new contents land */
    commit(data: Uint8Array): void {
        trace(`write ${this.path.join("/")} (${data.length} bytes)`);
        this.file.data = data;
        this.file.lastModified = now();
        const p = this.fs.pathOf(this.entry);
        if (p) this.fs.changed({ type: "modified", path: p });
    }
}

const toBytes = async (data: unknown): Promise<Uint8Array> => {
    if (typeof data === "string") return new TextEncoder().encode(data);
    if (data instanceof Uint8Array) return data.slice();
    if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    if (data && typeof (data as Blob).arrayBuffer === "function") return new Uint8Array(await (data as Blob).arrayBuffer());
    throw new TypeError("write: unsupported data");
};

class FakeWritable {
    private position = 0;
    private closed = false;
    constructor(
        private readonly handle: FakeFileHandle,
        private data: Uint8Array
    ) {}
    async write(chunk: any): Promise<void> {
        if (this.closed) throw new TypeError("The stream is closed");
        if (chunk && typeof chunk === "object" && "type" in chunk && !(chunk instanceof Blob)) {
            if (chunk.type === "seek") return void (this.position = chunk.position);
            if (chunk.type === "truncate") return this.truncate(chunk.size);
            if (chunk.position !== undefined) this.position = chunk.position;
            chunk = chunk.data;
        }
        const bytes = await toBytes(chunk);
        const end = this.position + bytes.length;
        if (end > this.data.length) {
            const grown = new Uint8Array(end);
            grown.set(this.data);
            this.data = grown;
        }
        this.data.set(bytes, this.position);
        this.position = end;
    }
    async seek(position: number): Promise<void> {
        this.position = position;
    }
    async truncate(size: number): Promise<void> {
        const out = new Uint8Array(size);
        out.set(this.data.subarray(0, size));
        this.data = out;
        this.position = Math.min(this.position, size);
    }
    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        this.handle.commit(this.data);
    }
    async abort(): Promise<void> {
        this.closed = true;
    }
}

export class FakeDirectoryHandle extends FakeHandle {
    get kind(): "directory" {
        return "directory";
    }
    private get dir(): DirEntry {
        return this.entry as DirEntry;
    }
    private child(name: string): Entry | undefined {
        if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\")) throw new TypeError(`Name is not allowed: ${name}`);
        return this.dir.children.get(name);
    }
    private appeared(name: string): void {
        const p = this.fs.pathOf(this.entry) ?? (this.entry === this.fs.root ? [] : null);
        if (p) this.fs.changed({ type: "appeared", path: [...p, name] });
    }
    async getDirectoryHandle(name: string, opts: { create?: boolean } = {}): Promise<FakeDirectoryHandle> {
        let e = this.child(name);
        if (e?.kind === "file") throw fail("TypeMismatchError", "The path supplied exists, but was not an entry of requested type.");
        if (!e) {
            if (!opts.create) throw fail("NotFoundError", "A requested file or directory could not be found at the time an operation was processed.");
            this.dir.children.set(name, (e = { kind: "directory", children: new Map() }));
            this.appeared(name);
        }
        return new FakeDirectoryHandle(this.fs, e, name, [...this.path, name]);
    }
    async getFileHandle(name: string, opts: { create?: boolean } = {}): Promise<FakeFileHandle> {
        let e = this.child(name);
        if (e?.kind === "directory") throw fail("TypeMismatchError", "The path supplied exists, but was not an entry of requested type.");
        if (!e) {
            if (!opts.create) throw fail("NotFoundError", "A requested file or directory could not be found at the time an operation was processed.");
            this.dir.children.set(name, (e = { kind: "file", data: new Uint8Array(), lastModified: now() }));
            this.appeared(name);
        }
        return new FakeFileHandle(this.fs, e, name, [...this.path, name]);
    }
    async removeEntry(name: string, opts: { recursive?: boolean } = {}): Promise<void> {
        const e = this.child(name);
        trace(`removeEntry ${[...this.path, name].join("/")}${opts.recursive ? " (recursive)" : ""}: ${!e ? "NotFound" : e.kind === "directory" && e.children.size && !opts.recursive ? "not empty" : "ok"}`);
        if (!e) throw fail("NotFoundError", "A requested file or directory could not be found at the time an operation was processed.");
        if (e.kind === "directory" && e.children.size && !opts.recursive) throw fail("InvalidModificationError", "The object can not be modified in this way.");
        const p = this.fs.pathOf(e);
        this.dir.children.delete(name);
        if (p) this.fs.changed({ type: "disappeared", path: p });
    }
    async resolve(other: FakeHandle): Promise<string[] | null> {
        const mine = this.fs.pathOf(this.entry) ?? (this.entry === this.fs.root ? [] : null);
        const theirs = this.fs.pathOf(other.entry);
        if (!mine || !theirs || theirs.length < mine.length || mine.some((n, i) => theirs[i] !== n)) return null;
        return theirs.slice(mine.length);
    }
    private handleOf(name: string, e: Entry): FakeHandle {
        return e.kind === "directory" ? new FakeDirectoryHandle(this.fs, e, name, [...this.path, name]) : new FakeFileHandle(this.fs, e, name, [...this.path, name]);
    }
    async *entries(): AsyncGenerator<[string, FakeHandle]> {
        for (const [name, e] of [...this.dir.children]) yield [name, this.handleOf(name, e)];
    }
    async *keys(): AsyncGenerator<string> {
        for (const name of [...this.dir.children.keys()]) yield name;
    }
    async *values(): AsyncGenerator<FakeHandle> {
        for (const [name, e] of [...this.dir.children]) yield this.handleOf(name, e);
    }
    [Symbol.asyncIterator](): AsyncGenerator<[string, FakeHandle]> {
        return this.entries();
    }
}

/** `FileSystemObserver` over `fs`: records for changes under the observed directory, batched a task later */
export function observerClass(fs: MemoryFs): any {
    return class FileSystemObserver {
        private watching: { handle: FakeHandle; recursive: boolean; listener: (c: FsChange) => void }[] = [];
        constructor(private readonly callback: (records: any[], observer: any) => void) {}
        async observe(handle: FakeHandle, opts: { recursive?: boolean } = {}): Promise<void> {
            let queue: any[] = [];
            const listener = (c: FsChange) => {
                const base = fs.pathOf(handle.entry) ?? (handle.entry === fs.root ? [] : null);
                if (!base || c.path.length <= base.length || base.some((n, i) => c.path[i] !== n)) return;
                const rel = c.path.slice(base.length);
                if (!opts.recursive && rel.length > 1) return;
                if (!queue.length)
                    setTimeout(() => {
                        const records = queue;
                        queue = [];
                        if (this.watching.some((w) => w.listener === listener)) this.callback(records, this);
                    }, 0);
                queue.push({ type: c.type, relativePathComponents: rel, relativePathMovedFrom: null, root: handle, changedHandle: null });
            };
            fs.listeners.add(listener);
            this.watching.push({ handle, recursive: !!opts.recursive, listener });
        }
        unobserve(handle: FakeHandle): void {
            for (const w of this.watching.filter((w) => w.handle.entry === handle.entry)) fs.listeners.delete(w.listener);
            this.watching = this.watching.filter((w) => w.handle.entry !== handle.entry);
        }
        disconnect(): void {
            for (const w of this.watching) fs.listeners.delete(w.listener);
            this.watching = [];
        }
    };
}

// IndexedDB (fake-indexeddb) stores a structured clone: a handle stays the
// handle it was (Chrome's is the same entry), anything else clones as Node does
const nodeClone = globalThis.structuredClone;
let patched = 0;
export function keepHandlesInClones(on: boolean): void {
    patched += on ? 1 : -1;
    globalThis.structuredClone = patched > 0 ? (((v: unknown, o?: StructuredSerializeOptions) => (v instanceof FakeHandle ? v : nodeClone(v, o))) as typeof structuredClone) : nodeClone;
}

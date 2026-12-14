/**
 * IndexedDB as one realm sees it. fake-indexeddb clones values in the test's
 * own (Node) realm, so a value read back fails a check like
 * `Object.getPrototypeOf(v) === Object.prototype` in the extension's worker
 * or page, which Chrome's IndexedDB never does: it builds what it reads in
 * the reader's realm. This wraps a factory so every request result and
 * cursor value is copied into `realm()` (handles and other class instances
 * stay as they are, as Chrome's structured clone keeps them).
 */
import { IDBCursor, IDBDatabase, IDBFactory, IDBIndex, IDBObjectStore, IDBRequest, IDBTransaction } from "fake-indexeddb";
import { cloneInto, type Realm } from "./realm";

const IDB_TYPES: Function[] = [IDBFactory, IDBDatabase, IDBTransaction, IDBObjectStore, IDBIndex, IDBRequest, IDBCursor];
const isIdb = (v: unknown): v is object => !!v && typeof v === "object" && IDB_TYPES.some((T) => v instanceof T);

/** `factory` as code running in `realm()` sees it */
export function idbInRealm(factory: IDBFactory, realm: () => Realm): IDBFactory {
    const wrapped = new WeakMap<object, object>();
    const wrap = (v: unknown): any => {
        if (!isIdb(v)) return v;
        let p = wrapped.get(v);
        if (!p) {
            p = new Proxy(v, {
                get(t, k) {
                    const x = Reflect.get(t, k, t);
                    if (typeof x === "function") return (...args: unknown[]) => wrap(x.apply(t, args));
                    if ((k === "result" || k === "value") && !isIdb(x)) return cloneInto(x, realm());
                    return wrap(x);
                },
                set: (t, k, x) => Reflect.set(t, k, x, t),
            });
            wrapped.set(v, p);
        }
        return p;
    };
    return wrap(factory);
}

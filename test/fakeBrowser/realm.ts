/**
 * Realms: each window, world and the worker is a vm context with its own
 * built-ins (`Object.prototype`, `Array`…). Chrome builds a message in the
 * receiver's realm; a value made in the test's realm would fail checks like
 * `Object.getPrototypeOf(v) === Object.prototype` there. These copy values in.
 */
import vm from "node:vm";

export interface Realm {
    JSON: JSON;
    Object: ObjectConstructor;
    Array: ArrayConstructor;
    ctors: Record<string, any>;
}

const realms = new WeakMap<object, Realm>();
const COPIED = ["Date", "RegExp", "Map", "Set", "Error", "ArrayBuffer", "Uint8Array", "Uint8ClampedArray", "Int8Array", "Uint16Array", "Int16Array", "Uint32Array", "Int32Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array", "DataView"];

/** the built-ins of the vm context `global` (a contextified object, or a realm's global itself) */
export function realmOf(global: object): Realm {
    let r = realms.get(global);
    if (!r) {
        const names = `({ ${["JSON", "Object", "Array", ...COPIED].join(", ")} })`;
        const ctors = vm.isContext(global) ? vm.runInContext(names, global as vm.Context) : (global as any).Function(`return ${names}`)();
        realms.set(global, (r = { JSON: ctors.JSON, Object: ctors.Object, Array: ctors.Array, ctors }));
    }
    return r;
}

/** the realm a function was made in (its own `Function` knows its global) */
export function realmOfFunction(fn: unknown): Realm | undefined {
    try {
        const F = (fn as any)?.constructor;
        if (typeof F !== "function") return undefined;
        return realmOf(F("return this")());
    } catch {
        return undefined;
    }
}

/** a JSON value (what extension messaging carries) made in `realm` */
export function jsonInto<T>(v: T, realm: Realm | undefined): T {
    if (v === undefined) return v;
    const text = JSON.stringify(v);
    return text === undefined ? (undefined as T) : (realm ?? globalThis).JSON.parse(text);
}

/**
 * a structured-clone result (`window.postMessage`) remade in `realm`:
 * plain objects, arrays, dates, maps, sets, typed arrays and errors get the
 * realm's own prototypes; anything else (a port, a DOM object) stays as is
 */
export function cloneInto(v: unknown, realm: Realm, memo = new Map<unknown, unknown>()): unknown {
    if (v === null || typeof v !== "object") return v;
    if (memo.has(v)) return memo.get(v);
    const C = realm.ctors;
    const proto = Object.getPrototypeOf(v);
    const name: string | undefined = proto?.constructor?.name;
    if (Array.isArray(v)) {
        const out = new realm.Array();
        memo.set(v, out);
        for (const x of v) out.push(cloneInto(x, realm, memo));
        return out;
    }
    if (proto === null || (name === "Object" && Object.getPrototypeOf(proto) === null)) {
        const out = proto === null ? realm.Object.create(null) : new realm.Object();
        memo.set(v, out);
        for (const k of Object.keys(v)) out[k] = cloneInto((v as any)[k], realm, memo);
        return out;
    }
    if (!name || !C[name]) return v;
    let out: any;
    if (name === "Date") out = new C.Date((v as Date).getTime());
    else if (name === "RegExp") out = new C.RegExp((v as RegExp).source, (v as RegExp).flags);
    else if (name === "Error") out = Object.assign(new C.Error((v as Error).message), { name: (v as Error).name, stack: (v as Error).stack });
    else if (name === "ArrayBuffer") out = (v as ArrayBuffer).slice(0) && new C.Uint8Array(new Uint8Array(v as ArrayBuffer)).buffer;
    else if (name === "Map") {
        out = new C.Map();
        memo.set(v, out);
        for (const [k, x] of v as Map<unknown, unknown>) out.set(cloneInto(k, realm, memo), cloneInto(x, realm, memo));
        return out;
    } else if (name === "Set") {
        out = new C.Set();
        memo.set(v, out);
        for (const x of v as Set<unknown>) out.add(cloneInto(x, realm, memo));
        return out;
    } else if (name === "DataView") {
        const dv = v as DataView;
        out = new C.DataView(new C.Uint8Array(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength)).buffer);
    } else out = new C[name](v as any);
    memo.set(v, out);
    return out;
}

/** Minimal key-value IndexedDB. Every call degrades to a miss if storage is unavailable. */
const STORE = "kv";
let db: Promise<IDBDatabase> | null = null;

const open = () =>
  (db ??= new Promise((ok, no) => {
    const r = indexedDB.open("photos-meta", 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  }));

async function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>) {
  try {
    const d = await open();
    return await new Promise<T | undefined>((ok) => {
      const r = fn(d.transaction(STORE, mode, { durability: "relaxed" }).objectStore(STORE));
      r.onsuccess = () => ok(r.result);
      r.onerror = () => ok(undefined);
    });
  } catch {
    return undefined;
  }
}

export const idbGet = <T>(k: string) => run<T>("readonly", (s) => s.get(k));
export const idbSet = (k: string, v: unknown) => run("readwrite", (s) => s.put(v, k));
export const idbPrefix = <T>(p: string) =>
  run<T[]>("readonly", (s) => s.getAll(IDBKeyRange.bound(p, p + "\uffff")));
/** Delete every key for which `gone` is true. */
export const idbPrune = async (gone: (k: string) => boolean) => {
  const keys = (await run("readonly", (s) => s.getAllKeys())) ?? [];
  for (const k of keys) if (gone(String(k))) await run("readwrite", (s) => s.delete(k));
};
export const idbClear = () => run("readwrite", (s) => s.clear());

/**
 * Session storage for the debug harness: keeps the working document (and
 * the view around it) in the browser's IndexedDB, so it survives reloads,
 * crashes and iOS discarding a backgrounded tab.
 *
 * This is host-side code, per the embedding contract (architecture.md §5):
 * the engine only turns documents into bytes and back. Where those bytes
 * live is the host's business. A notes app would store them its own way.
 *
 * IndexedDB is the browser's built-in database. Its API predates promises and
 * reports results through `onsuccess`/`onerror` callbacks, so the helpers
 * below wrap the few operations we need in promises, which lets the rest of
 * the code use `await`.
 */
import type { ViewState } from "@minxel/render";

/** Everything needed to pick up where the user left off. */
export interface Session {
  /**
   * The document as `.minxel` bytes. Autosave includes history; an opened
   * file is stored as it was (possibly saved without history).
   */
  bytes: Uint8Array;
  /** Zoom, rotation and position. Absent: fit the document to the view. */
  view?: ViewState;
  /** The pencil's palette index. */
  color: number;
  /** When it was saved (milliseconds since 1970, from Date.now()). */
  savedAt: number;
}

const DB_NAME = "minxel-harness";
const STORE = "sessions";
const CURRENT = "current";

let opening: Promise<IDBDatabase> | undefined;

/** Open (creating on first use) the database, once per page. */
function db(): Promise<IDBDatabase> {
  opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    // Runs the first time, or when the version number goes up: create the
    // "table" (object store) that holds sessions, keyed by name.
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return opening;
}

/**
 * Run one read or write in its own transaction. Resolves once the
 * transaction has *completed*, i.e. the write is actually committed, not
 * merely queued, which matters when the page may be frozen right after.
 */
async function run<T>(
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const database = await db();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE, mode);
    const request = operation(transaction.objectStore(STORE));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

/** The saved session, if there is one. */
export async function loadSession(): Promise<Session | undefined> {
  return run("readonly", (store) => store.get(CURRENT) as IDBRequest<Session | undefined>);
}

export async function saveSession(session: Session): Promise<void> {
  await run("readwrite", (store) => store.put(session, CURRENT));
}

/** Forget the saved session (for "new document"). */
export async function clearSession(): Promise<void> {
  await run("readwrite", (store) => store.delete(CURRENT));
}

/**
 * Move a session that failed to open out of the way, under a dated key,
 * instead of deleting it. If a bug ever makes a good file unreadable, the
 * data is still there to recover once the bug is fixed.
 */
export async function setAsideSession(session: Session): Promise<string> {
  // A broken record might lack a usable date (missing, or a number too big
  // for a Date), and toISOString() throws on those, so fall back to now.
  const saved = new Date(session.savedAt);
  const when = Number.isNaN(saved.getTime()) ? new Date() : saved;
  const key = `unreadable-${when.toISOString()}`;
  await run("readwrite", (store) => store.put(session, key));
  await clearSession();
  return key;
}

/**
 * Ask the browser not to evict our storage under pressure. Browsers may
 * grant or refuse this silently; it's a best-effort request.
 */
export function requestPersistence(): void {
  void navigator.storage?.persist?.();
}

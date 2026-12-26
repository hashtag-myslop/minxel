/**
 * The drawing library for the debug harness: every drawing kept in the
 * browser's IndexedDB, so they survive reloads, crashes and iOS discarding a
 * backgrounded tab, and several can coexist.
 *
 * This is host-side code, per the embedding contract (architecture.md §5):
 * the engine only turns documents into bytes and back. Where those bytes
 * live is the host's business. A notes app would store them its own way.
 *
 * **Layout.** Three object stores ("tables"):
 * - `docs`: one small record per drawing (`DocMeta`: name, dates, size,
 *   thumbnail), so the library can be listed without loading any drawing;
 * - `data`: the drawing itself (`DocData`: `.minxel` bytes, view, pencil
 *   color), keyed by the same id, loaded only to open it;
 * - `state`: which drawing is open (key `current`).
 * A drawing's two records are always written together, in one transaction
 * (`saveDoc`); renaming rewrites only its list entry (`saveMeta`).
 *
 * IndexedDB's API predates promises and reports results through
 * `onsuccess`/`onerror` callbacks, so the helpers below wrap the operations
 * we need in promises, which lets the rest of the code use `await`.
 */
import type { ViewState } from "@minxel/render";

/** What the library list shows about a drawing. */
export interface DocMeta {
  readonly id: string;
  name: string;
  /** Milliseconds since 1970 (Date.now()). */
  readonly createdAt: number;
  savedAt: number;
  /** Size of the saved `.minxel` bytes. */
  size: number;
  /** A small RGBA preview (see `MinxelDocument.thumbnail`). */
  thumbnail?: { width: number; height: number; rgba: Uint8Array };
  /**
   * The `savedAt` the thumbnail shows. Equal to `savedAt`: current. Older,
   * or missing: the drawing changed since (thumbnails aren't made on every
   * save), and the next look at the library should make a new one.
   */
  thumbnailAt?: number;
  /**
   * Set when this drawing failed to open: why. Such drawings stay in the
   * library (never deleted except by the user), in case a later version of
   * minxel can read them.
   */
  problem?: string;
}

/** What it takes to pick a drawing back up where it was left. */
export interface DocData {
  /**
   * The document as `.minxel` bytes. Autosave includes history; an imported
   * file is stored as it was (possibly saved without history).
   */
  bytes: Uint8Array;
  /** Zoom, rotation and position. Absent: fit the document to the view. */
  view?: ViewState;
  /** The pencil's palette index. */
  color: number;
}

const DB_NAME = "minxel-harness";
/** Version 1 kept a single session; version 2 is the library. */
const DB_VERSION = 2;
const DOCS = "docs";
const DATA = "data";
const STATE = "state";
const CURRENT = "current";

/**
 * A new drawing id. Not `crypto.randomUUID()`: that exists only on secure
 * pages (https or localhost), and the harness is often opened over plain
 * http on the local network, from a tablet. Time plus randomness is unique
 * enough for one person's library.
 */
export function newId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

let opening: Promise<IDBDatabase> | undefined;
/**
 * Set once another tab has upgraded the database and this tab closed its
 * copy: every later operation fails with this, so whatever reports the
 * failure tells the user what to do.
 */
let closedReason: string | undefined;

/**
 * Where the store reports problems the user should act on: another tab
 * blocking an update, or another tab having updated. The host sets it.
 */
let notify: (message: string) => void = () => {};
export function onStorageNotice(callback: (message: string) => void): void {
  notify = callback;
}

/**
 * Open (creating or upgrading on first use) the database, once per page.
 *
 * **Other tabs.** Upgrading to a new version has to wait until every other
 * tab has closed the old version. Until then the open request is "blocked"
 * (and waits, it doesn't fail), so the user is told why nothing is loading.
 * In turn, when a newer version opens elsewhere, this tab closes its copy
 * so the upgrade can go ahead, and asks the user to reload.
 */
function db(): Promise<IDBDatabase> {
  if (closedReason) return Promise.reject(new Error(closedReason));
  opening ??= new Promise((resolve, reject) => {
    let blocked = false;
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onblocked = () => {
      blocked = true;
      notify("minxel is updating its storage: close other minxel tabs to continue");
    };
    // Runs the first time, or when the version number goes up.
    request.onupgradeneeded = (event) => {
      const database = request.result;
      const docs = database.createObjectStore(DOCS, { keyPath: "id" });
      const data = database.createObjectStore(DATA);
      const state = database.createObjectStore(STATE);
      if (event.oldVersion >= 1 && request.transaction) {
        migrateSessions(database, request.transaction, docs, data, state);
      }
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => {
        database.close();
        closedReason = "minxel was updated in another tab: reload this one to keep working";
        notify(closedReason);
      };
      if (blocked) notify(""); // the other tabs closed: the notice is done
      resolve(database);
    };
    request.onerror = () => {
      opening = undefined; // let a later call try again
      reject(request.error);
    };
  });
  return opening;
}

/** A version-1 session record. Old data: anything may be missing or odd. */
interface OldSession {
  bytes?: Uint8Array;
  view?: ViewState;
  color?: number;
  savedAt?: number;
}

/**
 * Move version 1's sessions into the library, inside the upgrade itself:
 * if anything fails, the whole upgrade is undone and the old data stays
 * as it was. The working session becomes the open drawing; sessions that
 * had been set aside after failing to open come along marked as such.
 */
function migrateSessions(
  database: IDBDatabase,
  transaction: IDBTransaction,
  docs: IDBObjectStore,
  data: IDBObjectStore,
  state: IDBObjectStore,
) {
  const cursor = transaction.objectStore("sessions").openCursor();
  cursor.onsuccess = () => {
    const entry = cursor.result;
    if (!entry) {
      database.deleteObjectStore("sessions"); // all copied
      return;
    }
    const key = String(entry.key);
    const old = entry.value as OldSession;
    const when = Number.isFinite(old.savedAt) ? (old.savedAt as number) : Date.now();
    const working = key === CURRENT;
    const meta: DocMeta = {
      id: newId(),
      name: working ? "Drawing" : `Recovered ${key}`,
      createdAt: when,
      savedAt: when,
      size: old.bytes?.length ?? 0,
      ...(working ? {} : { problem: "set aside earlier after failing to open" }),
    };
    docs.put(meta);
    const doc: DocData = { bytes: old.bytes ?? new Uint8Array(), color: old.color ?? 0 };
    if (old.view) doc.view = old.view;
    data.put(doc, meta.id);
    if (working) state.put(meta.id, CURRENT);
    entry.continue();
  };
}

/**
 * Run some reads or writes in one transaction over `stores`. Resolves once
 * the transaction has *completed*, i.e. writes are actually committed, not
 * merely queued, which matters when the page may be frozen right after.
 */
async function run<T>(
  stores: string[],
  mode: IDBTransactionMode,
  operation: (transaction: IDBTransaction) => IDBRequest<T> | undefined,
): Promise<T | undefined> {
  const database = await db();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(stores, mode);
    let request: IDBRequest<T> | undefined;
    try {
      request = operation(transaction);
    } catch (error) {
      // A write that throws (e.g. data the database can't store) must undo
      // the writes queued before it in this transaction, or a drawing's two
      // records could end up out of step.
      transaction.abort();
      reject(error);
      return;
    }
    transaction.oncomplete = () => resolve(request?.result);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

/** Every drawing, most recently saved first. */
export async function listDocs(): Promise<DocMeta[]> {
  const all = await run(
    [DOCS],
    "readonly",
    (t) => t.objectStore(DOCS).getAll() as IDBRequest<DocMeta[]>,
  );
  return (all ?? []).sort((a, b) => b.savedAt - a.savedAt);
}

/** The id of the open drawing, if any. */
export async function currentId(): Promise<string | undefined> {
  return run(
    [STATE],
    "readonly",
    (t) => t.objectStore(STATE).get(CURRENT) as IDBRequest<string | undefined>,
  );
}

/** Make `id` the drawing that opens next. */
export async function setCurrent(id: string): Promise<void> {
  await run([STATE], "readwrite", (t) => t.objectStore(STATE).put(id, CURRENT));
}

/** A drawing's list entry and contents, if it exists. */
export async function loadDoc(id: string): Promise<{ meta: DocMeta; data: DocData } | undefined> {
  let meta: IDBRequest<DocMeta | undefined> | undefined;
  let data: IDBRequest<DocData | undefined> | undefined;
  await run([DOCS, DATA], "readonly", (t) => {
    meta = t.objectStore(DOCS).get(id);
    data = t.objectStore(DATA).get(id);
    return undefined;
  });
  return meta?.result && data?.result ? { meta: meta.result, data: data.result } : undefined;
}

/** Store a drawing (both records at once), adding or replacing it. */
export async function saveDoc(meta: DocMeta, data: DocData): Promise<void> {
  await run([DOCS, DATA], "readwrite", (t) => {
    t.objectStore(DOCS).put(meta);
    return t.objectStore(DATA).put(data, meta.id);
  });
}

/** Update a drawing's list entry only (rename, mark a problem). */
export async function saveMeta(meta: DocMeta): Promise<void> {
  await run([DOCS], "readwrite", (t) => t.objectStore(DOCS).put(meta));
}

/** Delete a drawing for good. */
export async function deleteDoc(id: string): Promise<void> {
  await run([DOCS, DATA], "readwrite", (t) => {
    t.objectStore(DOCS).delete(id);
    return t.objectStore(DATA).delete(id);
  });
}

/**
 * Ask the browser not to evict our storage under pressure. Browsers may
 * grant or refuse this silently; it's a best-effort request.
 */
export function requestPersistence(): void {
  void navigator.storage?.persist?.();
}

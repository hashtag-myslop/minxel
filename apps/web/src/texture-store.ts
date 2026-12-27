/**
 * Where the brush library keeps its textures: the browser's IndexedDB.
 *
 * The rest of the brush library is one small JSON record in localStorage
 * (brush-library.ts), but textures are bitmaps (up to 512×512, a few
 * hundred KB each as text), too big for localStorage's few megabytes. So
 * they live here, one record per texture, written as they change.
 *
 * A database of its own ("minxel-brush-textures", one object store), apart
 * from the drawings' (library-store.ts): the two never need to change
 * together, and keeping them apart means neither's upgrades can disturb
 * the other.
 *
 * Host-side code, like all storage (architecture.md §5): another host could
 * keep textures anywhere, behind the same `TextureStorage` interface.
 */
import type { TextureAsset, TextureStorage } from "./brush-library";

const DB_NAME = "minxel-brush-textures";
const DB_VERSION = 1;
const STORE = "textures";

let opening: Promise<IDBDatabase> | undefined;

/** The database, opened once (and created the first time). */
function db(): Promise<IDBDatabase> {
  opening ??= new Promise((resolve, reject) => {
    // Settled already (gave up on a blocked open): a late success or error
    // of this request is no one's anymore.
    let gaveUp = false;
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    // An upgrade held up by an old tab that hasn't stepped aside (a frozen
    // one): don't wait (the app waits for the brush library before it
    // shows anything); go on without textures this visit, which says so.
    request.onblocked = () => {
      gaveUp = true;
      opening = undefined;
      reject(new Error("texture storage is busy in another tab"));
    };
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE, { keyPath: "id" });
    };
    request.onsuccess = () => {
      const database = request.result;
      if (gaveUp) {
        database.close(); // opened after all, too late: not kept open
        return;
      }
      // A newer minxel opening it in another tab: step aside (this tab's
      // later writes fail, and the library says so; its drawings' store
      // asks for a reload).
      database.onversionchange = () => database.close();
      resolve(database);
    };
    request.onerror = () => {
      if (gaveUp) return;
      opening = undefined; // let a later call try again
      reject(request.error);
    };
  });
  return opening;
}

/** Run one request in a transaction on the store, as a promise. */
async function run<T>(
  mode: IDBTransactionMode,
  act: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const database = await db();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE, mode);
    const request = act(transaction.objectStore(STORE));
    // Resolve when the transaction is done (written), not just the request.
    transaction.oncomplete = () => resolve(request.result);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

/** The browser's texture storage. */
export const indexedDbTextures: TextureStorage = {
  load: () => run("readonly", (store) => store.getAll() as IDBRequest<TextureAsset[]>),
  put: async (texture) => {
    await run("readwrite", (store) => store.put(texture));
  },
  remove: async (id) => {
    await run("readwrite", (store) => store.delete(id));
  },
};

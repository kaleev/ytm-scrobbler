// IndexedDB storage for backup batches. Each record is {id, rows, meta}: one fetched batch
// of scrobbles together with its control record, written in a single transaction, so a
// batch is never stored without its meta (or the other way round). Shared by the service
// worker (writes) and the popup (download, check). chrome.storage would cap out around
// 10 MB; a full history is far bigger.

const DB = "lastfm-backup";
const STORE = "batches";

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (db.objectStoreNames.contains("pages")) db.deleteObjectStore("pages"); // v1 layout
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "id" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(mode, fn) {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const result = fn(t.objectStore(STORE));
      // fn returns an IDBRequest (its result is used), a getter function, or nothing
      t.oncomplete = () => resolve(typeof result === "function" ? result() : result?.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}

/** Store one batch with its control record (atomic). */
export const saveBatch = (batch) => tx("readwrite", (s) => { s.put(batch); });

/** The batch with the highest id, or null. */
export const lastBatch = () => tx("readonly", (s) => {
  const req = s.openCursor(null, "prev");
  let value = null;
  req.onsuccess = () => { value = req.result?.value ?? null; };
  return () => value;
});

export const allBatches = () => tx("readonly", (s) => s.getAll());
export const clearBatches = () => tx("readwrite", (s) => { s.clear(); });

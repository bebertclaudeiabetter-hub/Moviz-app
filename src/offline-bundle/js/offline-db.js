/* Stockage hors ligne (IndexedDB), partagé par les pages et le service worker.
 * « items » : une fiche par film / épisode ; « chunks » : morceaux du fichier, clé [id, numéro]. */
(function (root) {
  'use strict';

  const DB_NAME = 'moviz-offline';
  const DB_VERSION = 1;
  const CHUNK = 8 * 1024 * 1024;
  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('items')) db.createObjectStore('items', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('chunks')) db.createObjectStore('chunks');
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => { db.close(); dbPromise = null; };
        db.onclose = () => { dbPromise = null; };
        resolve(db);
      };
      req.onerror = () => { dbPromise = null; reject(req.error); };
      req.onblocked = () => { dbPromise = null; reject(new Error('Base hors ligne bloquée par un autre onglet.')); };
    });
    return dbPromise;
  }

  const done = (req) => new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

  /** Exécute `work(stores)` dans une transaction et attend sa validation complète. */
  async function run(storeNames, mode, work) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeNames, mode);
      let result;
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('Transaction annulée.'));
      try {
        const stores = storeNames.map((n) => tx.objectStore(n));
        Promise.resolve(work(...stores)).then((r) => { result = r; }, (e) => { try { tx.abort(); } catch { /* déjà terminée */ } reject(e); });
      } catch (e) { reject(e); }
    });
  }

  const range = (id, from = 0, to = Infinity) => IDBKeyRange.bound([id, from], [id, to]);

  const OfflineDB = {
    CHUNK,

    getItem: (id) => run(['items'], 'readonly', (items) => done(items.get(id))).then((r) => r || null),

    listItems: () => run(['items'], 'readonly', (items) => done(items.getAll())),

    putItem: (item) => run(['items'], 'readwrite', (items) => done(items.put(item))),

    /** Lecture-modification-écriture atomique d'une fiche (ignorée si elle n'existe plus). */
    updateItem: (id, patch) => run(['items'], 'readwrite', async (items) => {
      const current = await done(items.get(id));
      if (!current) return null;
      const next = { ...current, ...patch, updatedAt: Date.now() };
      await done(items.put(next));
      return next;
    }),

    putChunk: (id, index, blob) => run(['chunks'], 'readwrite', (chunks) => done(chunks.put(blob, [id, index]))),

    /** Numéros des morceaux déjà enregistrés. */
    chunkIndexes: (id) => run(['chunks'], 'readonly', (chunks) => done(chunks.getAllKeys(range(id)))).then((keys) => keys.map((k) => k[1])),

    deleteItem: (id) => run(['items', 'chunks'], 'readwrite', async (items, chunks) => {
      await done(items.delete(id));
      await done(chunks.delete(range(id)));
    }),

    /** Octets [start, end] (bornes incluses) d'un fichier téléchargé, sous forme de Blob. */
    async readRange(item, start, end) {
      const size = item.chunkSize;
      const first = Math.floor(start / size);
      const last = Math.floor(end / size);
      const blobs = await run(['chunks'], 'readonly', (chunks) => done(chunks.getAll(range(item.id, first, last))));
      if (blobs.length !== last - first + 1) throw new Error('Morceaux manquants.');
      const offset = start - first * size;
      return new Blob(blobs).slice(offset, offset + (end - start + 1));
    },
  };

  root.OfflineDB = OfflineDB;
})(typeof self !== 'undefined' ? self : this);

// IndexedDB: one record per video, plus a few settings.
const DB = (() => {
  "use strict";
  let opening = null;

  function open() {
    opening ||= new Promise((resolve, reject) => {
      const request = indexedDB.open("yt-qa", 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("videos", { keyPath: "id" });
        request.result.createObjectStore("meta");
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return opening;
  }

  // Resolves only once the transaction has committed, so "saved" means saved.
  async function run(stores, mode, work) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(stores, mode);
      const request = work(tx);
      tx.oncomplete = () => resolve(request?.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  }

  const videos = (tx) => tx.objectStore("videos");
  const meta = (tx) => tx.objectStore("meta");

  return {
    allVideos: () => run("videos", "readonly", (tx) => videos(tx).getAll()),
    putVideo: (video) => run("videos", "readwrite", (tx) => videos(tx).put(video)),
    getMeta: (key) => run("meta", "readonly", (tx) => meta(tx).get(key)),
    setMeta: (key, value) => run("meta", "readwrite", (tx) => meta(tx).put(value, key)),
    saveImport: (list, columns, fileName) =>
      run(["videos", "meta"], "readwrite", (tx) => {
        list.forEach((v) => videos(tx).put(v));
        meta(tx).put(columns, "columns");
        meta(tx).put(fileName, "fileName");
      }),
    // Keeps the reviewer's name; removes the videos and their reviews.
    clearVideos: () =>
      run(["videos", "meta"], "readwrite", (tx) => {
        videos(tx).clear();
        meta(tx).delete("columns");
        meta(tx).delete("fileName");
      }),
  };
})();

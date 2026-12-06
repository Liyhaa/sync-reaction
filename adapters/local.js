const database = () => new Promise((resolve, reject) => {
  const request = indexedDB.open("tongmu-local-files", 1);
  request.onupgradeneeded = () => request.result.createObjectStore("handles");
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function fileHandle(mode, operation) {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction("handles", mode);
      const request = operation(transaction.objectStore("handles"));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

export const rememberFile = (id, handle) => fileHandle("readwrite", store => store.put(handle, id));
export const findFile = id => fileHandle("readonly", store => store.get(id));
export const forgetFile = id => fileHandle("readwrite", store => store.delete(id));

export function localSource(id, title) {
  return { kind: "local", id, title, href: chrome.runtime.getURL(`local-player.html?id=${id}`) };
}

export function loadLocalAudioWindow(file, from, to, signal) {
  signal.throwIfAborted();
  const worker = new Worker(new URL("../audio/local-audio-worker.js", import.meta.url), { type: "module" });
  return new Promise((resolve, reject) => {
    const finish = (error, result) => {
      signal.removeEventListener("abort", abort);
      worker.terminate();
      if (error) reject(error);
      else resolve(result);
    };
    const abort = () => finish(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    worker.onmessage = ({ data }) => finish(data.error && new Error(data.error), data.result);
    worker.onerror = () => finish(new Error("无法解码本地视频的音轨"));
    worker.postMessage({ file, from, to });
  });
}

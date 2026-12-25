const DEFAULT_DB_NAME = "bloody_web_assets_v1";
const STORE_NAME = "blobs";

export class BloodyWebAssets {
  constructor({ baseUrl = "", dbName = DEFAULT_DB_NAME, fetchImpl = null } = {}) {
    this.baseUrl = baseUrl.endsWith("/") || baseUrl === "" ? baseUrl : `${baseUrl}/`;
    this.dbName = dbName;
    this._fetch = fetchImpl || (typeof fetch === "function" ? fetch.bind(globalThis) : null);
    this._memCache = new Map();
    this._dbPromise = null;
  }

  _resolveUrl(assetPath) {
    if (/^(https?:|data:|blob:)/.test(assetPath)) return assetPath;
    const clean = assetPath.startsWith("/") ? assetPath.slice(1) : assetPath;
    return `${this.baseUrl}${clean}`;
  }

  async _openDb() {
    if (this._dbPromise) return this._dbPromise;
    if (typeof indexedDB === "undefined") {
      this._dbPromise = Promise.resolve(null);
      return this._dbPromise;
    }
    this._dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(this.dbName, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch (_) {
        resolve(null);
      }
    });
    return this._dbPromise;
  }

  async getCached(key) {
    const mem = this._memCache.get(key);
    if (mem) return mem;
    const db = await this._openDb();
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readonly");
        const req = tx.objectStore(STORE_NAME).get(key);
        req.onsuccess = () => {
          const val = req.result;
          if (val instanceof Uint8Array) {
            this._memCache.set(key, val);
            resolve(val);
          } else if (val instanceof ArrayBuffer) {
            const u8 = new Uint8Array(val);
            this._memCache.set(key, u8);
            resolve(u8);
          } else {
            resolve(null);
          }
        };
        req.onerror = () => resolve(null);
      } catch (_) {
        resolve(null);
      }
    });
  }

  async putCached(key, bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this._memCache.set(key, u8);
    const db = await this._openDb();
    if (!db) return;
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).put(u8, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch (_) {
        resolve();
      }
    });
  }

  async clearCache() {
    this._memCache.clear();
    const db = await this._openDb();
    if (!db) return;
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch (_) {
        resolve();
      }
    });
  }

  async loadBytes(assetPath, { useCache = true } = {}) {
    if (useCache) {
      const cached = await this.getCached(assetPath);
      if (cached) return cached;
    }
    if (!this._fetch) {
      throw new Error(`BloodyWebAssets: fetch is unavailable for "${assetPath}"`);
    }
    const url = this._resolveUrl(assetPath);
    const resp = await this._fetch(url);
    if (!resp.ok) {
      throw new Error(`BloodyWebAssets: HTTP ${resp.status} fetching "${url}"`);
    }
    const u8 = new Uint8Array(await resp.arrayBuffer());
    if (useCache) {
      await this.putCached(assetPath, u8);
    }
    return u8;
  }

  async loadJson(assetPath, options = {}) {
    const bytes = await this.loadBytes(assetPath, options);
    const text = new TextDecoder("utf-8").decode(bytes);
    return JSON.parse(text);
  }

  async loadAudioBuffer(assetPath, audioCtx, options = {}) {
    const bytes = await this.loadBytes(assetPath, options);
    const copy = bytes.slice().buffer;
    return await audioCtx.decodeAudioData(copy);
  }

  async preloadManifest(paths, onProgress = null, options = {}) {
    let loaded = 0;
    const total = paths.length;
    const results = new Map();
    await Promise.all(paths.map(async (p) => {
      const data = await this.loadBytes(p, options);
      results.set(p, data);
      loaded++;
      if (onProgress) onProgress(loaded, total, p);
    }));
    return results;
  }
}

export function createWebAssetLoader(options = {}) {
  return new BloodyWebAssets(options);
}

// Two-tier audio clip cache: in-memory LRU (64) + IndexedDB persistence (200).
// Falls back silently to memory-only when IndexedDB is unavailable.

const DB_NAME = 'drama3-cast-audio-cache';
const DB_VERSION = 1;
const STORE_NAME = 'clips';
export const DEFAULT_MEMORY_LIMIT = 64;
export const DEFAULT_PERSISTENT_LIMIT = 200;
const MAX_CLIP_BYTES = 4 * 1024 * 1024;

function openDatabase(factory) {
    if (!factory) return Promise.resolve(null);
    return new Promise(resolve => {
        try {
            const request = factory.open(DB_NAME, DB_VERSION);
            request.onupgradeneeded = () => {
                const db = request.result;
                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
                    store.createIndex('touchedAt', 'touchedAt', { unique: false });
                }
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => resolve(null);
            request.onblocked = () => resolve(null);
        } catch {
            resolve(null);
        }
    });
}

function reqPromise(request) {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

export class AudioCacheStore {
    memory = new Map();
    dbPromise = null;

    constructor({ memoryLimit = DEFAULT_MEMORY_LIMIT, persistentLimit = DEFAULT_PERSISTENT_LIMIT, indexedDB } = {}) {
        this.memoryLimit = memoryLimit;
        this.persistentLimit = persistentLimit;
        this.idbFactory = indexedDB !== undefined ? indexedDB : (typeof globalThis.indexedDB !== 'undefined' ? globalThis.indexedDB : null);
    }

    async db() {
        if (!this.idbFactory) return null;
        if (!this.dbPromise) this.dbPromise = openDatabase(this.idbFactory);
        return this.dbPromise;
    }

    touchMemory(key, blob) {
        if (this.memory.has(key)) this.memory.delete(key);
        this.memory.set(key, blob);
        while (this.memory.size > this.memoryLimit) {
            this.memory.delete(this.memory.keys().next().value);
        }
    }

    async get(key) {
        if (!key) return null;
        const mem = this.memory.get(key);
        if (mem) {
            this.touchMemory(key, mem);
            return mem;
        }
        const db = await this.db();
        if (!db) return null;
        try {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            const record = await reqPromise(store.get(key));
            if (!record?.blob) return null;
            const blob = record.blob instanceof Blob
                ? record.blob
                : new Blob([record.blob], { type: record.type || 'audio/wav' });
            this.touchMemory(key, blob);
            try { store.put({ ...record, touchedAt: Date.now() }); } catch {}
            return blob;
        } catch {
            return null;
        }
    }

    async set(key, blob) {
        if (!key || !blob || blob.size > MAX_CLIP_BYTES || !String(blob.type || '').startsWith('audio/')) return false;
        this.touchMemory(key, blob);
        const db = await this.db();
        if (!db) return true;
        try {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            await reqPromise(store.put({
                key,
                blob,
                type: blob.type || 'audio/wav',
                size: blob.size,
                touchedAt: Date.now(),
            }));
            const total = await reqPromise(store.count());
            if (total > this.persistentLimit) {
                let excess = total - this.persistentLimit;
                await new Promise(resolve => {
                    const cursorReq = store.index('touchedAt').openCursor();
                    cursorReq.onsuccess = () => {
                        const cursor = cursorReq.result;
                        if (!cursor || excess <= 0) { resolve(); return; }
                        cursor.delete();
                        excess--;
                        cursor.continue();
                    };
                    cursorReq.onerror = () => resolve();
                });
            }
        } catch {
            // Quota or private-browsing failure: memory cache still holds the clip.
        }
        return true;
    }

    async clear() {
        this.memory.clear();
        const db = await this.db();
        if (!db) return;
        try {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            await reqPromise(tx.objectStore(STORE_NAME).clear());
        } catch {
            // Ignore persistence errors on clear.
        }
    }
}

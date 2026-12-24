/**
 * Minimal, faithful Canvas2D + document + window shim for exercising client
 * reducer (measure.ts), canvas renderer (renderer.ts), PNG export (image.ts),
 * and browser auth events in pure Node without external packages.
 */
export function createMockCanvasContext() {
  const metrics = {
    saveCount: 0,
    restoreCount: 0,
    depth: 0,
    minDepth: 0,
    fillTextCalls: [],
    strokeCalls: 0,
    fillCalls: 0,
  };

  const ctx = {
    clearRect() {},
    fillRect() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    roundRect() {},
    arcTo() {},
    fill() {
      metrics.fillCalls++;
    },
    stroke() {
      metrics.strokeCalls++;
    },
    clip() {},
    setLineDash() {},
    scale() {},
    translate() {},
    save() {
      metrics.saveCount++;
      metrics.depth++;
    },
    restore() {
      metrics.restoreCount++;
      metrics.depth--;
      if (metrics.depth < metrics.minDepth) {
        metrics.minDepth = metrics.depth;
      }
    },
    fillText(text) {
      metrics.fillTextCalls.push(String(text));
    },
    measureText(text) {
      return { width: String(text).length * 8 };
    },
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineJoin: "miter",
    lineCap: "butt",
    shadowColor: "",
    shadowBlur: 0,
    shadowOffsetY: 0,
    font: "",
    textBaseline: "alphabetic",
    textAlign: "start",
    globalAlpha: 1,
  };

  return { ctx, metrics };
}

export function installMockCanvasEnv() {
  const prevDocument = globalThis.document;
  const prevWindow = globalThis.window;

  const createdCanvases = [];
  const authFailEvents = [];
  const listeners = new Map();

  const mockDocument = {
    createElement(tag) {
      if (tag !== "canvas") {
        return { tagName: String(tag).toUpperCase(), style: {} };
      }
      const { ctx, metrics } = createMockCanvasContext();
      const canvas = {
        width: 0,
        height: 0,
        getContext(kind) {
          return kind === "2d" ? ctx : null;
        },
        toBlob(callback, type = "image/png") {
          const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
          callback(new Blob([pngHeader], { type }));
        },
      };
      createdCanvases.push({
        get width() {
          return canvas.width;
        },
        get height() {
          return canvas.height;
        },
        metrics,
        canvas,
      });
      return canvas;
    },
  };

  const mockWindow = {
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    location: { assign() {} },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      if (event?.type === "erd-auth-fail") {
        authFailEvents.push(event);
      }
      const set = listeners.get(event?.type);
      if (set) {
        for (const fn of set) fn(event);
      }
      return true;
    },
  };

  globalThis.document = mockDocument;
  globalThis.window = mockWindow;

  return {
    createdCanvases,
    authFailEvents,
    createCtx: createMockCanvasContext,
    restore() {
      if (prevDocument === undefined) delete globalThis.document;
      else globalThis.document = prevDocument;
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
    },
  };
}

/**
 * Lightweight, zero-dependency in-memory IDBFactory compatible with
 * client/src/core/storage/draft.ts's setDraftStorageFactory(...) hook.
 */
export function createMemoryIDBFactory() {
  const databases = new Map();

  return {
    open(name, version = 1) {
      const request = {
        result: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };

      queueMicrotask(() => {
        let entry = databases.get(name);
        const needsUpgrade = !entry || entry.version < version;
        if (!entry) {
          entry = { version, stores: new Map() };
          databases.set(name, entry);
        } else if (needsUpgrade) {
          entry.version = version;
        }

        const db = {
          name,
          version: entry.version,
          onversionchange: null,
          objectStoreNames: {
            contains(storeName) {
              return entry.stores.has(storeName);
            },
          },
          createObjectStore(storeName) {
            if (!entry.stores.has(storeName)) {
              entry.stores.set(storeName, new Map());
            }
            return {};
          },
          close() {},
          transaction(storeName) {
            const storeMap = entry.stores.get(storeName);
            if (!storeMap) {
              throw new Error(`Object store "${storeName}" does not exist`);
            }
            const tx = {
              oncomplete: null,
              onerror: null,
              onabort: null,
              objectStore() {
                return {
                  put(value, key) {
                    const req = { result: key };
                    storeMap.set(key, structuredClone(value));
                    queueMicrotask(() => tx.oncomplete?.());
                    return req;
                  },
                  get(key) {
                    const raw = storeMap.has(key) ? structuredClone(storeMap.get(key)) : undefined;
                    const req = { result: raw };
                    queueMicrotask(() => tx.oncomplete?.());
                    return req;
                  },
                  getAllKeys() {
                    const req = { result: [...storeMap.keys()] };
                    queueMicrotask(() => tx.oncomplete?.());
                    return req;
                  },
                  getAll() {
                    const req = { result: structuredClone([...storeMap.values()]) };
                    queueMicrotask(() => tx.oncomplete?.());
                    return req;
                  },
                  delete(key) {
                    storeMap.delete(key);
                    const req = { result: undefined };
                    queueMicrotask(() => tx.oncomplete?.());
                    return req;
                  },
                };
              },
            };
            return tx;
          },
        };

        request.result = db;
        if (needsUpgrade && typeof request.onupgradeneeded === "function") {
          request.onupgradeneeded({ target: request });
        }
        if (typeof request.onsuccess === "function") {
          request.onsuccess({ target: request });
        }
      });

      return request;
    },
  };
}

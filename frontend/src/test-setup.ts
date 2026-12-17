// Shared test-environment shims for the vitest/jsdom unit-test runner.
// jsdom implements a subset of the browser APIs; components whose
// constructors touch these need inert stand-ins.
//
// Wired via angular.json → projects.frontend.architect.test.options.setupFiles.

// Node 26 defines `localStorage`/`sessionStorage` on the global as experimental
// accessors that answer `undefined` unless `--localstorage-file` was passed.
// Vitest's jsdom environment only copies a window property whose name is absent
// from the Node global, so the browser's own Storage never lands on the test
// global — `localStorage` (and `window.localStorage`) reads undefined in every
// spec. Install the in-memory browser API the runner is meant to provide.
function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key: string) {
      return data.has(String(key)) ? data.get(String(key))! : null;
    },
    key(index: number) {
      return [...data.keys()][index] ?? null;
    },
    removeItem(key: string) {
      data.delete(String(key));
    },
    setItem(key: string, value: string) {
      data.set(String(key), String(value));
    },
  };
}

for (const name of ['localStorage', 'sessionStorage'] as const) {
  if (typeof (globalThis as Record<string, unknown>)[name] === 'undefined') {
    Object.defineProperty(globalThis, name, {
      value: memoryStorage(),
      writable: true,
      configurable: true,
    });
  }
}

if (typeof window !== 'undefined') {
  if (typeof window.matchMedia !== 'function') {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => undefined,
        removeListener: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        dispatchEvent: () => false,
      }),
    });
  }
}

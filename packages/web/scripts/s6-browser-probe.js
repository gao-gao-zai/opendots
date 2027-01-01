// SPDX-License-Identifier: GPL-3.0-or-later
// Injected only by the opt-in localhost benchmark before production scripts.
// Count live resources without retaining callbacks, observers or app objects.
(() => {
  const timeouts = new Set(), intervals = new Set();
  const timeout = window.setTimeout.bind(window), clearTimeout = window.clearTimeout.bind(window);
  const interval = window.setInterval.bind(window), clearInterval = window.clearInterval.bind(window);
  window.setTimeout = (fn, ms, ...args) => {
    if (typeof fn !== "function") return timeout(fn, ms, ...args);
    const id = timeout(() => { timeouts.delete(id); fn(...args); }, ms);
    timeouts.add(id); return id;
  };
  window.clearTimeout = id => { timeouts.delete(id); intervals.delete(id); clearTimeout(id); };
  window.setInterval = (fn, ms, ...args) => { const id = interval(fn, ms, ...args); intervals.add(id); return id; };
  window.clearInterval = id => { intervals.delete(id); timeouts.delete(id); clearInterval(id); };
  let eventSources = 0, mutationObservers = 0, fetches = 0;
  const NativeSource = window.EventSource;
  window.EventSource = class extends NativeSource {
    #counted = true;
    constructor(...args) { super(...args); eventSources++; }
    close() { if (this.#counted) { eventSources--; this.#counted = false; } super.close(); }
  };
  const NativeObserver = window.MutationObserver;
  window.MutationObserver = class extends NativeObserver {
    #counted = false;
    observe(...args) { super.observe(...args); if (!this.#counted) { mutationObservers++; this.#counted = true; } }
    disconnect() { if (this.#counted) { mutationObservers--; this.#counted = false; } super.disconnect(); }
  };
  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (...args) => { fetches++; try { return await nativeFetch(...args); } finally { fetches--; } };
  Object.defineProperty(window, "__s6Probe", { value: Object.freeze({ snapshot: () => ({
    timeouts: timeouts.size, intervals: intervals.size, eventSources, mutationObservers, fetches,
    domNodes: document.getElementsByTagName("*").length,
    usedJSHeapSize: performance.memory?.usedJSHeapSize ?? null,
  }) }) });
})();

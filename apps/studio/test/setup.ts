import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

// Node 25/26 在未传 --localstorage-file 时会暴露无实现的实验性全局 Web Storage 描述符，
// 覆盖 jsdom 自身的 window.localStorage / sessionStorage；测试基座补齐内存级标准 Storage。
function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  const methods: Storage = {
    get length() { return store.size; },
    clear() { store.clear(); },
    getItem(key: string) { return store.has(String(key)) ? store.get(String(key))! : null; },
    key(index: number) { return [...store.keys()][index] ?? null; },
    removeItem(key: string) { store.delete(String(key)); },
    setItem(key: string, value: string) { store.set(String(key), String(value)); },
  };
  return new Proxy(methods, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && prop in target) {
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      }
      if (typeof prop === "string" && store.has(prop)) return store.get(prop);
      return Reflect.get(target, prop, receiver);
    },
    set(target, prop, value) {
      if (typeof prop === "string" && !(prop in target)) {
        store.set(prop, String(value));
        return true;
      }
      return Reflect.set(target, prop, value);
    },
    deleteProperty(_target, prop) {
      if (typeof prop === "string") store.delete(prop);
      return true;
    },
    has(target, prop) {
      return (typeof prop === "string" && store.has(prop)) || prop in target;
    },
    ownKeys() {
      return [...store.keys()];
    },
    getOwnPropertyDescriptor(target, prop) {
      if (typeof prop === "string" && !(prop in target) && store.has(prop)) {
        return { value: store.get(prop), enumerable: true, configurable: true, writable: true };
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
}

for (const name of ["localStorage", "sessionStorage"] as const) {
  let usable = false;
  try {
    usable = typeof window[name]?.getItem === "function" && typeof window[name]?.clear === "function";
  } catch {
    usable = false;
  }
  if (!usable) {
    const storage = createMemoryStorage();
    Object.defineProperty(window, name, { value: storage, configurable: true, writable: true });
    Object.defineProperty(globalThis, name, { value: storage, configurable: true, writable: true });
  }
}

Object.defineProperty(window, "scrollTo", { value: () => undefined, writable: true });
Object.defineProperty(Element.prototype, "scrollIntoView", { value: () => undefined, writable: true, configurable: true });

// DECISION-05 视口契约基线：桌面宽屏 1440×900 为默认档；窄窗/矮窗用例显式改写
// innerWidth/innerHeight，afterEach 统一复位，消除跨用例档位泄漏。
function resetViewport() {
  Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });
  Object.defineProperty(window, "innerHeight", { value: 900, configurable: true, writable: true });
}
resetViewport();

// jsdom 的零尺寸会让分隔条命中 user-event 的默认 (0, 0)，抢走普通输入的焦点。
const getBoundingClientRect = Element.prototype.getBoundingClientRect;
Element.prototype.getBoundingClientRect = function () {
  return this.hasAttribute("data-separator")
    ? new DOMRect(680, 100, 20, 400)
    : getBoundingClientRect.call(this);
};

// jsdom 不计算布局；这里提供组件所需的浏览器接口，尺寸与拖动另由真实浏览器验证。
Object.defineProperty(window, "ResizeObserver", {
  configurable: true,
  writable: true,
  value: class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
});
Object.defineProperty(window, "matchMedia", {
  configurable: true,
  writable: true,
  value: (query: string): MediaQueryList => {
    const min = query.match(/min-width:\s*(\d+)px/);
    const max = query.match(/max-width:\s*(\d+)px/);
    const minH = query.match(/min-height:\s*(\d+)px/);
    const maxH = query.match(/max-height:\s*(\d+)px/);
    const events = new EventTarget();
    return {
      media: query,
      matches: Boolean(min || max || minH || maxH)
        && (!min || window.innerWidth >= Number(min[1])) && (!max || window.innerWidth <= Number(max[1]))
        && (!minH || window.innerHeight >= Number(minH[1])) && (!maxH || window.innerHeight <= Number(maxH[1])),
      onchange: null,
      addListener: (callback) => { if (callback) events.addEventListener("change", callback as EventListener); },
      removeListener: (callback) => { if (callback) events.removeEventListener("change", callback as EventListener); },
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      dispatchEvent: events.dispatchEvent.bind(events),
    };
  },
});

afterEach(() => {
  cleanup();
  resetViewport();
});

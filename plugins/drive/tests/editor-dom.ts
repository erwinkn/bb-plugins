import { vi } from "vitest";

// Pierre uses constructed stylesheets and observers for its virtualized shadow DOM.
// jsdom has no layout. Let it render the initial viewport without resize notifications.
CSSStyleSheet.prototype.replaceSync = () => {};
class LayoutObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", LayoutObserver);
vi.stubGlobal("IntersectionObserver", LayoutObserver);
vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
  value: () => ({ measureText: (text: string) => ({ width: text.length * 8 }) }),
});
Range.prototype.getBoundingClientRect = () => new DOMRect();
Range.prototype.getClientRects = () => document.body.getClientRects();
HTMLElement.prototype.scrollTo = () => {};
// Shiki schedules background work with the browser's one-argument overload.
const post = window.postMessage.bind(window);
vi.stubGlobal("postMessage", (message: unknown, origin = "*") => post(message, origin));

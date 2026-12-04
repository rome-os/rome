import { afterEach } from "@rstest/core";

// jsdom implements neither ResizeObserver, scrollIntoView nor pointer capture.
// cmdk's Command constructs the first on mount and calls the second whenever the
// roving selection moves; Radix Select, Dialog and menus poke pointer capture.
// They are stubbed once here instead of in each file's beforeAll. Individual
// files may still override these. Node-environment tests are untouched.
if (typeof window !== "undefined") {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  if (typeof Element.prototype.scrollIntoView !== "function") {
    Element.prototype.scrollIntoView = () => {};
  }
  if (typeof Element.prototype.hasPointerCapture !== "function") {
    Element.prototype.hasPointerCapture = () => false;
    Element.prototype.setPointerCapture = () => {};
    Element.prototype.releasePointerCapture = () => {};
  }
}

// jsdom's WebSocket dials real sockets, so the live-events client would reach
// for whatever listens on the test origin. Without it, components stream over
// the SSE fallback their tests stub. Live-events tests inject a fake socket.
if (typeof window !== "undefined") {
  Reflect.deleteProperty(globalThis, "WebSocket");
}

// Chat drafts live in module memory, so each test starts with none. Imported
// late: loaded here first, the store's imports would miss a test file's mocks.
afterEach(async () => {
  const { resetChatDraftsForTests } = await import("@/lib/chat-draft-storage");
  await resetChatDraftsForTests();
});

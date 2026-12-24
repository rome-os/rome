// @rstest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { type UiScale, UiScaleProvider } from "@rome-os/ui/ui-scale";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import { useRememberedHeight } from "./use-remembered-height";

let height = 0;
let scale: UiScale = "medium";

beforeEach(() => {
  localStorage.clear();
  scale = "medium";
  rs.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly notify: () => void) {}
      observe() {
        this.notify();
      }
      disconnect() {}
    },
  );
  rs.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => ({ height }) as DOMRect,
  );
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
  rs.unstubAllGlobals();
});

function show(ui: ReactNode) {
  return render(<UiScaleProvider scale={scale}>{ui}</UiScaleProvider>);
}

function Loaded({ item }: { item: string }) {
  return <div ref={useRememberedHeight("block", item).measure} />;
}

function heldFor(item: string): string {
  function Placeholder() {
    return <div data-testid="held" style={useRememberedHeight("block", item).placeholder} />;
  }
  const view = show(<Placeholder />);
  const held = view.getByTestId("held").style.height;
  view.unmount();
  return held;
}

it("holds the height an item last had, and none for an item not seen", () => {
  height = 60;
  show(<Loaded item="a" />);
  expect(heldFor("a")).toBe("60px");
  expect(heldFor("b")).toBe("");
});

it("keeps the height at one UI scale apart from the other", () => {
  scale = "large";
  height = 60;
  show(<Loaded item="a" />);
  scale = "medium";
  expect(heldFor("a")).toBe("");
  height = 56;
  show(<Loaded item="a" />);
  expect(heldFor("a")).toBe("56px");
  scale = "large";
  expect(heldFor("a")).toBe("60px");
});

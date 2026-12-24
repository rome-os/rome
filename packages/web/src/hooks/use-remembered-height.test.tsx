// @rstest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import { useRememberedHeight } from "./use-remembered-height";

let height = 0;
let touch = false;

beforeEach(() => {
  localStorage.clear();
  touch = false;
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
  rs.stubGlobal("matchMedia", () => ({ matches: touch }));
  rs.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => ({ height }) as DOMRect,
  );
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
  rs.unstubAllGlobals();
});

function Loaded({ item }: { item: string }) {
  return <div ref={useRememberedHeight("block", item).measure} />;
}

function heldFor(item: string): string {
  function Placeholder() {
    return <div data-testid="held" style={useRememberedHeight("block", item).placeholder} />;
  }
  const view = render(<Placeholder />);
  const held = view.getByTestId("held").style.height;
  view.unmount();
  return held;
}

it("holds the height an item last had, and none for an item not seen", () => {
  height = 60;
  render(<Loaded item="a" />);
  expect(heldFor("a")).toBe("60px");
  expect(heldFor("b")).toBe("");
});

it("keeps the height under touch apart from the one under a mouse", () => {
  touch = true;
  height = 60;
  render(<Loaded item="a" />);
  touch = false;
  expect(heldFor("a")).toBe("");
  height = 56;
  render(<Loaded item="a" />);
  expect(heldFor("a")).toBe("56px");
  touch = true;
  expect(heldFor("a")).toBe("60px");
});

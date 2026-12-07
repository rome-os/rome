import { cleanup, fireEvent, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it } from "@rstest/core";
import { OverlayScrollbar } from "./overlay-scrollbar.js";

afterEach(cleanup);

/** jsdom has no layout, so each test states the scroller's heights. */
function sized(el: HTMLElement, clientHeight: number, scrollHeight: number) {
  Object.defineProperty(el, "clientHeight", { configurable: true, value: clientHeight });
  Object.defineProperty(el, "scrollHeight", { configurable: true, value: scrollHeight });
}

function Pane({ clientHeight, scrollHeight }: { clientHeight: number; scrollHeight: number }) {
  const ref = useRef<HTMLDivElement | null>(null);
  return (
    <div style={{ position: "relative" }}>
      <div
        data-testid="pane"
        ref={(node) => {
          ref.current = node;
          if (node) sized(node, clientHeight, scrollHeight);
        }}
      />
      <OverlayScrollbar scroller={ref} />
    </div>
  );
}

const thumbOf = (container: HTMLElement) =>
  container.querySelector<HTMLElement>("[data-slot=overlay-scrollbar]")!;

describe("OverlayScrollbar", () => {
  it("hides the scroller's own scrollbar while mounted, and gives it back after", () => {
    const { getByTestId, unmount } = render(<Pane clientHeight={400} scrollHeight={1600} />);
    const pane = getByTestId("pane");
    expect(pane.hasAttribute("data-overlay-scrollbar-host")).toBe(true);
    unmount();
    expect(pane.hasAttribute("data-overlay-scrollbar-host")).toBe(false);
  });

  it("draws no thumb when nothing scrolls", () => {
    const { container } = render(<Pane clientHeight={400} scrollHeight={400} />);
    expect(thumbOf(container).hasAttribute("data-hidden")).toBe(true);
  });

  it("sizes the thumb to the visible share and moves it with the scroll", () => {
    const { container, getByTestId } = render(<Pane clientHeight={400} scrollHeight={1600} />);
    const thumb = thumbOf(container);
    // A 392px track (4px inset at each end) showing a quarter of the content.
    expect(thumb.hasAttribute("data-hidden")).toBe(false);
    expect(thumb.style.height).toBe("98px");
    expect(thumb.style.top).toBe("4px");

    const pane = getByTestId("pane");
    pane.scrollTop = 1200;
    fireEvent.scroll(pane);
    expect(thumb.style.top).toBe(`${4 + 392 - 98}px`);
    expect(thumb.hasAttribute("data-scrolling")).toBe(true);
  });

  it("passes a wheel over the thumb on to the scroller", () => {
    const { container, getByTestId } = render(<Pane clientHeight={400} scrollHeight={1600} />);
    const pane = getByTestId("pane");
    let scrolled = 0;
    pane.scrollBy = ((options: ScrollToOptions) => {
      scrolled += options.top ?? 0;
    }) as typeof pane.scrollBy;
    fireEvent.wheel(thumbOf(container), { deltaY: 3, deltaMode: 1 });
    expect(scrolled).toBe(48);
  });

  it("shows while the pointer is over the scroller", () => {
    const { container, getByTestId } = render(<Pane clientHeight={400} scrollHeight={1600} />);
    const pane = getByTestId("pane");
    fireEvent.pointerEnter(pane);
    expect(thumbOf(container).hasAttribute("data-visible")).toBe(true);
    fireEvent.pointerLeave(pane);
    expect(thumbOf(container).hasAttribute("data-visible")).toBe(false);
  });

  it("hides the thumb when its scroller goes away", () => {
    const pane = document.createElement("div");
    sized(pane, 400, 1600);
    const { container, rerender } = render(<OverlayScrollbar scroller={pane} />);
    fireEvent.scroll(pane);
    expect(thumbOf(container).hasAttribute("data-scrolling")).toBe(true);

    rerender(<OverlayScrollbar scroller={null} />);
    expect(thumbOf(container).hasAttribute("data-hidden")).toBe(true);
    expect(thumbOf(container).hasAttribute("data-scrolling")).toBe(false);
  });
});

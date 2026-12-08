import { cleanup, fireEvent, render } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { ScrollArea } from "./scroll-area.js";

afterEach(cleanup);

describe("ScrollArea", () => {
  it("hands the caller the element that scrolls, with its props and classes", () => {
    const viewport = createRef<HTMLDivElement>();
    const { getByText } = render(
      <ScrollArea
        className="h-40"
        viewportRef={viewport}
        viewportProps={{ tabIndex: -1 }}
        viewportClassName="px-2"
      >
        <p>Content</p>
      </ScrollArea>,
    );
    expect(viewport.current?.dataset.slot).toBe("scroll-area-viewport");
    expect(viewport.current?.getAttribute("tabindex")).toBe("-1");
    expect(viewport.current?.className).toContain("px-2");
    expect(viewport.current?.contains(getByText("Content"))).toBe(true);
  });

  it("shows the thumb for a scroll the person makes, not for one the code makes", () => {
    const viewport = createRef<HTMLDivElement>();
    const { container } = render(
      <ScrollArea viewportRef={viewport}>
        <p>Content</p>
      </ScrollArea>,
    );
    const root = container.querySelector<HTMLElement>("[data-slot=scroll-area]")!;
    fireEvent.scroll(viewport.current!);
    expect(root.dataset.scrolling).toBeUndefined();
    fireEvent.keyDown(viewport.current!, { key: "PageDown" });
    fireEvent.scroll(viewport.current!);
    expect(root.dataset.scrolling).toBe("");
  });

  it("keeps showing the thumb while a flick scrolls on after the finger lifts", () => {
    let now = 10_000;
    const clock = rs.spyOn(performance, "now").mockImplementation(() => now);
    const viewport = createRef<HTMLDivElement>();
    const { container } = render(
      <ScrollArea viewportRef={viewport}>
        <p>Content</p>
      </ScrollArea>,
    );
    const root = container.querySelector<HTMLElement>("[data-slot=scroll-area]")!;
    fireEvent.touchMove(viewport.current!);
    fireEvent.touchEnd(viewport.current!);
    now += 2000;
    fireEvent.scroll(viewport.current!);
    expect(root.dataset.scrolling).toBe("");
    clock.mockRestore();
  });

  it("stops counting scrolls as the person's a second after a key", () => {
    let now = 10_000;
    const clock = rs.spyOn(performance, "now").mockImplementation(() => now);
    const viewport = createRef<HTMLDivElement>();
    const { container } = render(
      <ScrollArea viewportRef={viewport}>
        <p>Content</p>
      </ScrollArea>,
    );
    const root = container.querySelector<HTMLElement>("[data-slot=scroll-area]")!;
    fireEvent.keyDown(viewport.current!, { key: "End" });
    now += 1500;
    fireEvent.scroll(viewport.current!);
    expect(root.dataset.scrolling).toBeUndefined();
    clock.mockRestore();
  });

  it("does not count a tap as a scroll the person makes", () => {
    const viewport = createRef<HTMLDivElement>();
    const { container } = render(
      <ScrollArea viewportRef={viewport}>
        <p>Content</p>
      </ScrollArea>,
    );
    const root = container.querySelector<HTMLElement>("[data-slot=scroll-area]")!;
    fireEvent.touchEnd(viewport.current!);
    fireEvent.scroll(viewport.current!);
    expect(root.dataset.scrolling).toBeUndefined();
  });
});

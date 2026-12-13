// @rstest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from "@rstest/core";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import i18n from "@/i18n";
import type { ConciergeActivity } from "@rome/api-types/concierge-activity";
import { ConciergeHeaderStatus } from "./ConciergeHeaderStatus";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});
afterEach(() => cleanup());

const mascot = (container: HTMLElement) => container.querySelector<SVGElement>(".rome-mascot")!;

describe("ConciergeHeaderStatus", () => {
  it("shows the name alone and a still mascot when idle, with the status read but not drawn", () => {
    const { container } = render(<ConciergeHeaderStatus name="Milo" activity={{ kind: "idle" }} />);
    expect(screen.getByText("Milo")).toBeTruthy();
    const capsule = container.querySelector<HTMLElement>("[data-concierge-header-activity]")!;
    expect(capsule.className).toContain("sr-only");
    expect(capsule.getAttribute("aria-live")).toBe("polite");
    expect(capsule.textContent).toBe("Idle");
    expect(mascot(container).hasAttribute("data-alive")).toBe(false);
  });

  it("puts the name in its own tag under the mascot, and the status in a capsule below it", () => {
    const { container } = render(
      <ConciergeHeaderStatus
        name="Yo"
        activity={{ kind: "tasks", title: "Summarise every meeting this week", more: 0 }}
      />,
    );
    const tag = container.querySelector<HTMLElement>("[data-concierge-header-name]")!;
    const capsule = container.querySelector<HTMLElement>("[data-concierge-header-activity]")!;
    expect(tag.textContent).toBe("Yo");
    expect(tag.contains(capsule)).toBe(false);
    // The tag sits in the column under the mascot; the status spans the header.
    expect(tag.className).toContain("row-start-2");
    expect(tag.className).toContain("col-start-2");
    expect(capsule.className).toContain("row-start-3");
    expect(capsule.className).toContain("col-span-3");
    expect(capsule.className).not.toContain("sr-only");
    // A long name ends in an ellipsis rather than widening the tag without end.
    expect(tag.querySelector("span")!.className).toEqual(expect.stringContaining("truncate"));
  });

  it("is no button: the badge and the name tag open nothing", () => {
    const { container } = render(<ConciergeHeaderStatus name="Milo" activity={{ kind: "idle" }} />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(container.querySelector("[data-concierge-header-badge]")?.tagName).toBe("DIV");
    expect(container.querySelector("[data-concierge-header-name]")?.tagName).toBe("DIV");
  });

  it("lifts the name tag and the status a row when the badge is left out", () => {
    const { container } = render(
      <ConciergeHeaderStatus name="Milo" activity={{ kind: "working" }} badge={false} />,
    );
    expect(container.querySelector("[data-concierge-header-badge]")).toBeNull();
    expect(container.querySelector("[data-concierge-header-name]")!.className).toContain(
      "row-start-1",
    );
    expect(container.querySelector("[data-concierge-header-activity]")!.className).toContain(
      "row-start-2",
    );
  });

  it("draws an app's icon whole in place of the badge, with the name tag under it", () => {
    const { container } = render(
      <ConciergeHeaderStatus
        name="Weather"
        activity={{ kind: "working" }}
        tile={<img src="/icon.png" alt="" data-testid="icon" />}
      />,
    );
    expect(container.querySelector("[data-concierge-header-tile] img")).toBeTruthy();
    expect(container.querySelector("[data-concierge-header-badge]")).toBeNull();
    const tag = container.querySelector<HTMLElement>("[data-concierge-header-name]")!;
    expect(tag.textContent).toBe("Weather");
    expect(tag.className).toContain("row-start-2");
    const capsule = container.querySelector<HTMLElement>("[data-concierge-header-activity]")!;
    expect(capsule.className).toContain("row-start-3");
  });

  it("says a running task chat's title, and how many more run", () => {
    const { container } = render(
      <ConciergeHeaderStatus
        name="Milo"
        activity={{ kind: "tasks", title: "Book the flight", more: 2 }}
      />,
    );
    expect(screen.getByText("Book the flight +2")).toBeTruthy();
    expect(mascot(container).hasAttribute("data-alive")).toBe(true);
  });

  it("says the tool the Concierge is in", () => {
    render(<ConciergeHeaderStatus name="Milo" activity={{ kind: "tool", tool: "startingTask" }} />);
    expect(
      screen.getByText("Starting a task").closest("[aria-live]")?.getAttribute("aria-live"),
    ).toBe("polite");
  });

  it("says it waits on the guardian in the muted colour of every status, still and unshimmered", () => {
    const { container } = render(
      <ConciergeHeaderStatus name="Milo" activity={{ kind: "needsYou" }} />,
    );
    const line = screen.getByText("Waiting for your answer");
    expect(line.className).toContain("text-muted-foreground");
    expect(line.className).not.toContain("warning");
    expect(line.className).not.toContain("shimmer");
    expect(mascot(container).hasAttribute("data-alive")).toBe(false);
  });

  // jsdom has no AnimationEvent, so React never hears the squash end there.
  it("says a lone running task by its title alone", () => {
    render(
      <ConciergeHeaderStatus
        name="Milo"
        activity={{ kind: "tasks", title: "Tokyo time", more: 0 }}
      />,
    );
    expect(screen.getByText("Tokyo time")).toBeTruthy();
  });

  it("uses the same short form in Chinese", async () => {
    await i18n.changeLanguage("zh-CN");
    try {
      const { rerender } = render(
        <ConciergeHeaderStatus
          name="Milo"
          activity={{ kind: "tasks", title: "东京时间", more: 0 }}
        />,
      );
      expect(screen.getByText("东京时间")).toBeTruthy();
      rerender(
        <ConciergeHeaderStatus
          name="Milo"
          activity={{ kind: "tasks", title: "东京时间", more: 2 }}
        />,
      );
      expect(screen.getByText("东京时间 +2")).toBeTruthy();
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it("shimmers the status line while work is under way, and only then", () => {
    const line = (activity: ConciergeActivity) => {
      const { container, unmount } = render(
        <ConciergeHeaderStatus name="Milo" activity={activity} />,
      );
      const span = container.querySelector<HTMLElement>("[aria-live] > span")!;
      const shimmers = span.classList.contains("shimmer");
      unmount();
      return shimmers;
    };
    expect(line({ kind: "working" })).toBe(true);
    expect(line({ kind: "tool", tool: "startingTask" })).toBe(true);
    expect(line({ kind: "tasks", title: "Tokyo time", more: 0 })).toBe(true);
    expect(line({ kind: "needsYou" })).toBe(false);
    expect(line({ kind: "idle" })).toBe(false);
  });

  it("squashes the mascot on a press", () => {
    const { container } = render(<ConciergeHeaderStatus name="Milo" activity={{ kind: "idle" }} />);
    expect(mascot(container).hasAttribute("data-poked")).toBe(false);
    fireEvent.pointerDown(mascot(container));
    expect(mascot(container).hasAttribute("data-poked")).toBe(true);
  });
});

describe("ConciergeHeaderStatus in an ordinary chat", () => {
  it("shows the mascot and a longer title, with no activity capsule", () => {
    const { container } = render(
      <ConciergeHeaderStatus name="Plan the whole lake trip" showsActivity={false} />,
    );
    expect(container.querySelector("[data-concierge-header-badge] .rome-mascot")).not.toBeNull();
    expect(container.querySelector("[data-concierge-header-activity]")).toBeNull();
    const title = container.querySelector("[data-concierge-header-name] span")!;
    expect(title.className).toContain("max-w-[min(16em,calc(100cqw-16rem))]");
  });
});

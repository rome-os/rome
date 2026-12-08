// @rstest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "@rstest/core";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BrowserRouter, Link, useLocation } from "react-router-dom";
import i18n from "@/i18n";
import { SlotContent, SlotProvider } from "@/components/slot";
import { CONCIERGE_TITLEBAR_SLOT } from "@/components/concierge/ConciergeHeaderStatus";
import { DesktopTitlebar, TITLEBAR_END_SLOT, TITLEBAR_SLOT } from "./DesktopTitlebar";

function Where() {
  return <output data-testid="where">{useLocation().pathname}</output>;
}

function renderBar(page: React.ReactNode = null) {
  render(
    <SlotProvider>
      <BrowserRouter>
        <DesktopTitlebar leadingWidth="4rem" />
        <Link to="/next">Next</Link>
        <Where />
        {page}
      </BrowserRouter>
    </SlotProvider>,
  );
  return document.querySelector<HTMLElement>("[data-app-titlebar]");
}

const platform = Object.getOwnPropertyDescriptor(Navigator.prototype, "platform");

beforeAll(async () => {
  await i18n.changeLanguage("en");
});
beforeEach(() => {
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  if (platform) Object.defineProperty(Navigator.prototype, "platform", platform);
});

describe("DesktopTitlebar", () => {
  it("draws the page's bar and its panel's header inside itself", () => {
    const bar = renderBar(
      <>
        <SlotContent name={TITLEBAR_SLOT}>
          <h1>Apps</h1>
        </SlotContent>
        <SlotContent name={TITLEBAR_END_SLOT}>
          <span>Browser tab</span>
        </SlotContent>
      </>,
    );

    expect(bar).not.toBeNull();
    expect(within(bar!).getByRole("heading", { name: "Apps" })).toBeTruthy();
    expect(within(bar!).getByText("Browser tab")).toBeTruthy();
  });

  it("hangs a Concierge chat's mascot from the bar, outside the page bar's clip", () => {
    const bar = renderBar(
      <>
        <SlotContent name={TITLEBAR_SLOT}>
          <button type="button">More</button>
        </SlotContent>
        <SlotContent name={CONCIERGE_TITLEBAR_SLOT}>
          <div data-testid="mascot" />
        </SlotContent>
      </>,
    );

    const mascot = within(bar!).getByTestId("mascot");
    const pageBar = within(bar!).getByRole("button", { name: "More" }).parentElement!;
    expect(pageBar.className).toContain("overflow-hidden");
    expect(pageBar.contains(mascot)).toBe(false);
    // Over the page, level with the traffic lights, and painted above it.
    const layer = mascot.parentElement!.parentElement!;
    expect(layer.className).toContain("absolute");
    expect(layer.className).toContain("top-[18px]");
    expect(layer.style.left).toBe("4rem");
    expect(bar!.className).toContain("z-30");
  });

  it("keeps back and forward shut until there is somewhere to go", async () => {
    const user = userEvent.setup();
    const bar = renderBar();
    const back = within(bar!).getByRole("button", { name: "Back" }) as HTMLButtonElement;
    const forward = within(bar!).getByRole("button", { name: "Forward" }) as HTMLButtonElement;
    expect(back.disabled).toBe(true);
    expect(forward.disabled).toBe(true);

    await user.click(screen.getByRole("link", { name: "Next" }));
    expect(back.disabled).toBe(false);

    await user.click(back);
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe("/"));
    expect(forward.disabled).toBe(false);
  });

  it("goes back and forward on ⌘[ and ⌘] on a Mac", async () => {
    Object.defineProperty(Navigator.prototype, "platform", {
      configurable: true,
      get: () => "MacIntel",
    });
    const user = userEvent.setup();
    renderBar();
    await user.click(screen.getByRole("link", { name: "Next" }));

    fireEvent.keyDown(window, { key: "[", metaKey: true });
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe("/"));

    fireEvent.keyDown(window, { key: "]", metaKey: true });
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe("/next"));
  });

  it("keeps ⌘] pressed the moment the page has gone back", async () => {
    Object.defineProperty(Navigator.prototype, "platform", {
      configurable: true,
      get: () => "MacIntel",
    });
    const user = userEvent.setup();
    renderBar();
    await user.click(screen.getByRole("link", { name: "Next" }));
    const where = screen.getByTestId("where");
    // Press ⌘] as soon as the page shows "/", before React's effects run.
    const pressed = new Promise<void>((resolve) => {
      const observer = new MutationObserver(() => {
        if (where.textContent !== "/") return;
        observer.disconnect();
        fireEvent.keyDown(window, { key: "]", metaKey: true });
        resolve();
      });
      observer.observe(where, { childList: true, characterData: true, subtree: true });
    });

    fireEvent.keyDown(window, { key: "[", metaKey: true });
    await pressed;
    await waitFor(() => expect(where.textContent).toBe("/next"));
  });
});

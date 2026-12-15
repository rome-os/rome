// @rstest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "@rstest/core";
import "@/i18n";
import { WidgetCard } from "./WidgetCard";

afterEach(cleanup);

const ui = {
  components: [
    { id: "root", component: "Column", children: ["title"] },
    { id: "title", component: "Text", text: "Health summary", variant: "h3" },
  ],
};

function card(toolUseId: string) {
  return (
    <WidgetCard
      widgetId={`m-${toolUseId}`}
      toolUseId={toolUseId}
      appId="core"
      ui={ui}
      text="Health summary."
    />
  );
}

describe("a card while the renderer loads", () => {
  it("holds the card's place until the renderer loads, then draws later cards in their first frame", async () => {
    const first = render(card("w-1"));
    // The renderer has not loaded: a card-shaped frame, not an empty row.
    expect(first.container.querySelector("[data-widget-placeholder]")).not.toBeNull();
    expect(screen.queryByText("Health summary")).toBeNull();

    await screen.findByText("Health summary");
    expect(first.container.querySelector("[data-widget-placeholder]")).toBeNull();
    cleanup();

    // Loaded: the card draws with no frame in between.
    const second = render(card("w-2"));
    expect(second.container.querySelector("[data-widget-placeholder]")).toBeNull();
    expect(screen.getByText("Health summary")).toBeTruthy();
  });
});

// @rstest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "@rstest/core";
import { serviceIconUrls } from "@rome/api-types/service-icons";
import { ConnectorIcon } from "./connector-icon";

afterEach(cleanup);

const marks = (ui: React.ReactElement) => {
  const { container } = render(ui);
  return { container, images: [...container.querySelectorAll("img")] };
};

describe("ConnectorIcon", () => {
  it("shows the PNG at the URL the entry gives, and its dark twin in dark mode", () => {
    const { images } = marks(
      <ConnectorIcon
        icon="brand:github"
        iconUrl="/a.png"
        iconDarkUrl="/a-dark.png"
        label="GitHub"
      />,
    );
    expect(images.map((img) => img.getAttribute("src"))).toEqual(["/a.png", "/a-dark.png"]);
    expect(images[0].className).toContain("dark:hidden");
    expect(images[1].className).toContain("hidden dark:block");
    expect(images[0].className).toContain("h-9 w-9");
  });

  it("shows one PNG for a mark that is the same in both modes", () => {
    const { images } = marks(<ConnectorIcon iconUrl="/t.png" label="Telegram" />);
    expect(images.map((img) => img.getAttribute("src"))).toEqual(["/t.png"]);
    expect(images[0].className).not.toContain("hidden");
  });

  it("finds the URLs of a card stored with only the mark's id", () => {
    const { images } = marks(<ConnectorIcon icon="brand:slack_app" label="Slack" />);
    const slack = serviceIconUrls("brand:slack");
    expect(images.map((img) => img.getAttribute("src"))).toEqual([
      slack.iconUrl,
      slack.iconDarkUrl,
    ]);
  });

  it("falls back to the initial when the PNG does not load", () => {
    const { container, images } = marks(<ConnectorIcon iconUrl="/gone.png" label="linear" />);
    fireEvent.error(images[0]);
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe("L");
  });

  it.each([
    ["a null URL", { iconUrl: null }],
    ["no id", { icon: null }],
    ["no id at all", {}],
    ["an id this instance has no mark for", { icon: "brand:fax" }],
    ["a glyph it has no mark for", { icon: "glyph:fax" }],
    ["an id with no source", { icon: "gmail" }],
  ])("falls back to a tile with the initial for %s", (_, props) => {
    const { container } = render(<ConnectorIcon {...props} label="linear" />);
    const el = container.firstElementChild as HTMLElement;
    expect(el.tagName).toBe("DIV");
    expect(el.textContent).toBe("L");
    expect(el.className).toContain("h-9 w-9");
  });
});

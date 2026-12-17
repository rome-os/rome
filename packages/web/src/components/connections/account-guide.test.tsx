// @rstest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from "@rstest/core";
import { cleanup, render, screen } from "@testing-library/react";
import i18n from "@/i18n";
import { AccountGuide } from "@/components/connections/account-guide";
import type { Account } from "@/lib/connections-api";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(cleanup);

const ACCOUNT: Account = {
  id: "l1",
  name: "Rome Assistant",
  handle: "@rome",
  status: { state: "working" },
};

describe("AccountGuide", () => {
  it("lists the settings to check under the kind's name, each linked where its text names the page", () => {
    render(
      <AccountGuide
        kindName="LINE"
        account={{
          ...ACCOUNT,
          settingsToCheck: [
            {
              id: "line.groups",
              params: {},
              text: "In Account settings, make sure the account can join group chats",
              page: "Account settings",
              url: "https://manager.line.biz/account/@rome/setting",
            },
          ],
        }}
      />,
    );
    expect(screen.getByRole("heading", { name: "Also in LINE" })).toBeTruthy();
    expect(screen.getByRole("listitem").textContent).toBe(
      "In Account settings, make sure the account can join group chats",
    );
    expect(screen.getByRole("link", { name: "Account settings" }).getAttribute("href")).toBe(
      "https://manager.line.biz/account/@rome/setting",
    );
  });

  it("shows the chat link's QR code, which opens the chat too", () => {
    render(
      <AccountGuide
        kindName="LINE"
        account={{
          ...ACCOUNT,
          chatLink: { url: "https://line.me/R/ti/p/@rome", qr: "data:image/png;base64,AA" },
        }}
      />,
    );
    const link = screen.getByRole("link", { name: "Open a chat with the account" });
    expect(link.getAttribute("href")).toBe("https://line.me/R/ti/p/@rome");
    expect(link.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,AA");
    expect(screen.queryByRole("heading")).toBeNull();
  });

  it("links the chat when core could not draw its QR code", () => {
    render(
      <AccountGuide
        kindName="LINE"
        account={{ ...ACCOUNT, chatLink: { url: "https://line.me/R/ti/p/@rome" } }}
      />,
    );
    expect(
      screen.getByRole("link", { name: "Open a chat with the account" }).getAttribute("href"),
    ).toBe("https://line.me/R/ti/p/@rome");
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("shows nothing when core names neither", () => {
    const { container } = render(<AccountGuide kindName="LINE" account={ACCOUNT} />);
    expect(container.innerHTML).toBe("");
  });
});

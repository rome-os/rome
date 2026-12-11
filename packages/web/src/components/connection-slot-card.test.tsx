// @rstest-environment jsdom
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import "@/i18n";
import {
  AvailableToAddLabel,
  ConnectionSlotCard,
  SlotCeremonyFrame,
  SoleSlotScope,
} from "@/components/connection-slot-card";
import type { ConnectionAccountType, ConnectionSlot } from "@/lib/connection-cards";
import type { GrantState } from "@/lib/connections-api";
import { stateOfGrants, statusOfState } from "@/test/connection-state";

const slot = (
  key: ConnectionSlot["key"],
  state: GrantState,
  identity: string | null = null,
  accountType?: ConnectionAccountType,
): ConnectionSlot => ({
  key,
  connectionId: "conn-1",
  grant: key === "session" ? "session" : "bot",
  state: stateOfGrants({ [key]: state }),
  status: statusOfState(stateOfGrants({ [key]: state })),
  accountType,
  display: null,
  identity,
  activeSetupCid: null,
  link: null,
});

afterEach(() => {
  rs.unstubAllGlobals();
  cleanup();
});

describe("ConnectionSlotCard", () => {
  it.each([
    ["personal", "user"],
    ["bot", "bot"],
    ["officialApp", "app-window"],
    ["agentInbox", "mail"],
    ["store", "store"],
    ["agent", "cpu"],
    [undefined, "link2"],
  ] as const)("uses a neutral connected avatar for account type %s", (accountType, glyph) => {
    const { container } = render(
      <ConnectionSlotCard
        service="telegram"
        slot={slot("bot", "authorized", "Rome", accountType)}
        state="connected"
        role="primary"
        identityTitle="Rome"
        icon={<span data-testid="setup-icon" />}
      />,
    );

    const avatar = container.querySelector("[data-slot=avatar]");
    const fallback = avatar?.querySelector("[data-slot=avatar-fallback]");
    expect(avatar?.classList.contains("size-9")).toBe(true);
    expect(fallback?.classList.contains("rounded-full")).toBe(true);
    expect(fallback?.classList.contains("bg-surface-muted")).toBe(true);
    expect(fallback?.classList.contains("text-surface-muted-foreground")).toBe(true);
    expect(fallback?.classList.contains("bg-muted")).toBe(false);
    expect(fallback?.classList.contains("text-muted-foreground")).toBe(false);
    expect(fallback?.querySelector(`svg.lucide-${glyph}.size-4[aria-hidden="true"]`)).toBeTruthy();
    expect(screen.queryByTestId("setup-icon")).toBeNull();
  });

  it.each([
    null,
    "",
    "   ",
  ] as const)("restores the fallback icon when a loaded avatarUrl changes to %j", (clearedUrl) => {
    const avatarUrl = "https://example.com/avatar.png";
    const image = new window.Image();
    rs.stubGlobal("Image", function () {
      return image;
    });

    const baseSlot = slot("bot", "authorized", "Rome", "personal");
    const { container, rerender } = render(
      <ConnectionSlotCard
        service="github"
        slot={{
          ...baseSlot,
          display: { displayName: "Rome", handle: "rome", email: null, avatarUrl },
        }}
        state="connected"
        role="primary"
        identityTitle="Rome"
        icon={<span />}
      />,
    );

    fireEvent.load(image);
    expect(container.querySelector("img[data-slot=avatar-image]")).toBeTruthy();
    expect(container.querySelector("[data-slot=avatar-fallback]")).toBeNull();

    rerender(
      <ConnectionSlotCard
        service="github"
        slot={{
          ...baseSlot,
          display: { displayName: "Rome", handle: "rome", email: null, avatarUrl: clearedUrl },
        }}
        state="connected"
        role="primary"
        identityTitle="Rome"
        icon={<span />}
      />,
    );

    expect(container.querySelector("img[data-slot=avatar-image]")).toBeNull();
    expect(
      container.querySelector("[data-slot=avatar-fallback] svg.lucide-user.size-4"),
    ).toBeTruthy();
  });

  it("connected slot: solid border, ✓ heading, identity title, and the action node", () => {
    const { container } = render(
      <ConnectionSlotCard
        service="telegram"
        slot={slot("bot", "authorized", "@fujian_helper_bot", "bot")}
        state="connected"
        role="primary"
        icon={<span data-testid="icon" />}
        identityTitle="@fujian_helper_bot"
        action={<button type="button">Disconnect</button>}
      />,
    );

    // Connected identity is the title (copy yields the title to it).
    expect(screen.getByText("@fujian_helper_bot")).toBeTruthy();
    // Connected heading + ✓ bullet interpolating the identity.
    expect(screen.getByText("This connection lets your agent")).toBeTruthy();
    expect(screen.getByText("Reply when people message @fujian_helper_bot")).toBeTruthy();
    // The action node renders.
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
    // Setup guidance yields to the connected-state line once connected.
    expect(screen.queryByText("Create the account with @BotFather.")).toBeNull();
    // No identity detail means no subtitle; the dialog header already carries
    // the connected status.
    expect(screen.queryByText("Connected")).toBeNull();
    // Solid (non-dashed) border for a held credential.
    const section = container.querySelector("section");
    expect(section?.className).toContain("border-border");
    expect(screen.getByText("Bot").closest(".border-border")).toBe(section);
    expect(section?.querySelector(".border-border")).toBeNull();
    expect(section?.className).not.toContain("border-dashed");
  });

  it("unconnected primary slot: dashed border, + heading, fallback copy title, no action", () => {
    const { container } = render(
      <ConnectionSlotCard
        service="telegram"
        slot={slot("bot", "unauthorized")}
        state="unconnected"
        role="primary"
        icon={<span data-testid="icon" />}
      >
        <div data-testid="ceremony">connect controls</div>
      </ConnectionSlotCard>,
    );

    // No identity yet: falls back to the copy title and the identity-free bullets.
    expect(screen.getByText("Your agent's Telegram account")).toBeTruthy();
    expect(screen.getByText("This connection will let your agent")).toBeTruthy();
    expect(screen.getByText("Reply when people message this account")).toBeTruthy();
    // Ceremony children render inside the card.
    expect(screen.getByTestId("ceremony")).toBeTruthy();
    // No action node when none is supplied.
    expect(screen.queryByRole("button")).toBeNull();
    // Dashed border for an unheld credential.
    expect(container.querySelector("section")?.className).toContain("border-dashed");
  });

  it("unconnected secondary slot: 'Adding it lets your agent also' heading", () => {
    render(
      <ConnectionSlotCard
        service="telegram"
        slot={slot("session", "unauthorized")}
        state="unconnected"
        role="secondary"
        icon={<span data-testid="icon" />}
      />,
    );

    expect(screen.getByText("Adding it lets your agent also")).toBeTruthy();
    // Secondary session slot carries subtitle + bullets.
    expect(screen.getByText("Sign in with your phone number.")).toBeTruthy();
    expect(
      screen.getByText("Send messages from your account — reach suppliers and customers as you"),
    ).toBeTruthy();
  });

  it("keeps the caller's setup icon on an unconnected secondary slot", () => {
    const { container } = render(
      <ConnectionSlotCard
        service="telegram"
        slot={slot("session", "unauthorized", null, "personal")}
        state="unconnected"
        role="secondary"
        icon={<span data-testid="setup-icon" />}
      />,
    );

    expect(screen.getByTestId("setup-icon")).toBeTruthy();
    expect(container.querySelector("[data-slot=avatar]")).toBeNull();
  });

  it("renders the privacy lock box only for slots that warrant one", () => {
    const { rerender } = render(
      <ConnectionSlotCard
        service="telegram"
        slot={slot("session", "unauthorized")}
        state="unconnected"
        role="secondary"
        icon={<span />}
      />,
    );

    // The session slot carries a privacyNote lock box.
    expect(
      screen.getByText(
        "Encrypted, stored only on your instance, visible in Telegram's active sessions. Disconnect anytime.",
      ),
    ).toBeTruthy();

    // The bot slot does not.
    rerender(
      <ConnectionSlotCard
        service="telegram"
        slot={slot("bot", "unauthorized")}
        state="unconnected"
        role="primary"
        icon={<span />}
      />,
    );
    expect(
      screen.queryByText(
        "Encrypted, stored only on your instance, visible in Telegram's active sessions. Disconnect anytime.",
      ),
    ).toBeNull();
  });

  it("AvailableToAddLabel renders the muted section label", () => {
    render(<AvailableToAddLabel />);
    expect(screen.getByText("Available to add")).toBeTruthy();
  });
});

describe("ConnectionSlotCard inside SoleSlotScope (single-slot connection)", () => {
  it("unconnected: drops the card chrome — no border box, no icon, no title, no setup subtitle", () => {
    const { container } = render(
      <SoleSlotScope>
        <ConnectionSlotCard
          service="telegram"
          slot={slot("bot", "unauthorized", null, "bot")}
          state="unconnected"
          role="primary"
          icon={<span data-testid="icon" />}
        >
          <div data-testid="ceremony">connect controls</div>
        </ConnectionSlotCard>
      </SoleSlotScope>,
    );

    // No inner card box, no duplicate brand icon, no "Your agent's Telegram account" title
    // echo — the dialog header already carries brand + name — and no setup
    // subtitle: the ceremony below carries the how-to. Telegram is the service
    // under test because it is the only one that carries a subtitle to drop.
    const section = container.querySelector("section");
    expect(section?.className).not.toContain("border");
    expect(screen.queryByTestId("icon")).toBeNull();
    expect(screen.queryByText("Bot")).toBeNull();
    expect(screen.queryByText("Your agent's Telegram account")).toBeNull();
    expect(screen.queryByText("Create the account with @BotFather.")).toBeNull();
    // Bullets and ceremony are unchanged.
    expect(screen.getByText("This connection will let your agent")).toBeTruthy();
    expect(screen.getByTestId("ceremony")).toBeTruthy();
  });

  it("connected: the compact card contains the leading account avatar, identity, badge and action", () => {
    render(
      <SoleSlotScope>
        <ConnectionSlotCard
          service="whatsapp"
          slot={slot("bot", "authorized", "rome_user", "personal")}
          state="connected"
          role="primary"
          icon={<span data-testid="icon" />}
          identityTitle="rome_user"
          action={<button type="button">Disconnect</button>}
        />
      </SoleSlotScope>,
    );

    const summary = screen.getByText("rome_user").closest("[data-slot=card]");
    expect(summary?.classList.contains("w-full")).toBe(true);
    expect(summary?.classList.contains("max-w-md")).toBe(true);
    expect(summary?.querySelector("[data-slot=avatar] svg.lucide-user")).toBeTruthy();
    expect(screen.queryByTestId("icon")).toBeNull();
    const badge = screen.getByText("Personal account");
    expect(summary?.contains(badge)).toBe(true);
    expect(badge.classList.contains("text-surface-muted-foreground")).toBe(true);
    expect(badge.classList.contains("bg-surface-muted")).toBe(true);
    expect(badge.classList.contains("text-muted-foreground")).toBe(false);
    expect(screen.queryByText("Connected")).toBeNull();
    expect(summary?.contains(screen.getByRole("button", { name: "Disconnect" }))).toBe(true);
    expect(summary?.contains(screen.getByText("This connection lets your agent"))).toBe(false);
  });

  it("outside the scope the full card frame is unchanged", () => {
    const { container } = render(
      <ConnectionSlotCard
        service="whatsapp"
        slot={slot("bot", "unauthorized")}
        state="unconnected"
        role="primary"
        icon={<span data-testid="icon" />}
      />,
    );

    expect(container.querySelector("section")?.className).toContain("border-dashed");
    expect(screen.getByTestId("icon")).toBeTruthy();
    expect(screen.getByText("Your WhatsApp")).toBeTruthy();
  });

  it("lets a broken slot's long identity and action group wrap independently", () => {
    const identity = `${"account".repeat(12)}@example.com`;
    render(
      <SoleSlotScope>
        <ConnectionSlotCard
          service="email"
          slot={slot("bot", "degraded", identity, "agentInbox")}
          state="connected"
          role="primary"
          icon={<span />}
          identityTitle={identity}
          action={
            <>
              <button type="button">Reconnect</button>
              <button type="button">Disconnect</button>
            </>
          }
        >
          <SlotCeremonyFrame>Reconnect setup</SlotCeremonyFrame>
        </ConnectionSlotCard>
      </SoleSlotScope>,
    );

    const title = screen.getByText(identity);
    const summary = title.closest("[data-slot=card]");
    const badge = screen.getByText("Agent inbox");
    const actionGroup = screen.getByRole("button", { name: "Reconnect" }).parentElement;
    expect(title.classList.contains("wrap-anywhere")).toBe(true);
    expect(badge.classList.contains("shrink-0")).toBe(true);
    expect(actionGroup?.parentElement?.classList.contains("flex-wrap")).toBe(true);
    expect(actionGroup?.contains(screen.getByRole("button", { name: "Disconnect" }))).toBe(true);
    expect(summary?.contains(actionGroup)).toBe(true);
    expect(summary?.contains(screen.getByText("Reconnect setup"))).toBe(false);
  });

  it("SlotCeremonyFrame wraps children in a bordered surface only inside SoleSlotScope", () => {
    const { unmount } = render(
      <SoleSlotScope>
        <SlotCeremonyFrame>
          <div data-testid="framed-child">ceremony</div>
        </SlotCeremonyFrame>
      </SoleSlotScope>,
    );

    const framed = screen.getByTestId("framed-child");
    expect(framed.parentElement?.className).toContain("rounded-12");
    expect(framed.parentElement?.className).toContain("border-border");
    expect(framed.parentElement?.className).toContain("bg-surface");
    unmount();

    const { container } = render(
      <SlotCeremonyFrame>
        <div data-testid="bare-child">ceremony</div>
      </SlotCeremonyFrame>,
    );
    const bare = screen.getByTestId("bare-child");
    expect(bare.parentElement).toBe(container);
  });
});

// @rstest-environment jsdom
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import "@/i18n";
import {
  AvailableToAddLabel,
  ConnectionSlotCard,
  SoleSlotScope,
} from "@/components/connection-slot-card";
import { CommunityCard } from "@/components/connections/community-card";
import type { ConnectionSlot } from "@/lib/connection-cards";
import type { GrantState } from "@/lib/connections-api";
import { prepareSettingsPrerender } from "@/lib/settings-prerender";
import { stateOfGrants, statusOfState } from "@/test/connection-state";
import { aboutOf } from "@/test/kinds";

const slot = (
  key: ConnectionSlot["key"],
  state: GrantState,
  identity: string | null = null,
  service?: string,
): ConnectionSlot => ({
  ...(service ? { about: aboutOf(service, identity) } : {}),
  key,
  connectionId: "conn-1",
  grant: "bot",
  state: stateOfGrants({ [key]: state }),
  status: statusOfState(stateOfGrants({ [key]: state })),
  display: null,
  identity,
  activeSetupCid: null,
  link: null,
});

const originalLocation = window.location.href;

afterEach(() => {
  cleanup();
  window.dispatchEvent(new Event("rome:settings-open"));
  window.history.replaceState(null, "", originalLocation);
  delete document.documentElement.dataset.romeSettingsPrerender;
  delete document.documentElement.dataset.romeSettingsPrerenderRouting;
  rs.restoreAllMocks();
  rs.unstubAllGlobals();
});

describe("ConnectionSlotCard", () => {
  it("requests account and community images when the prepared connection becomes visible", () => {
    const avatarUrl = "https://example.com/account.png";
    const iconUrl = "https://example.com/community.png";
    const requested: string[] = [];
    class LoadedImage extends EventTarget {
      complete = true;
      naturalWidth = 32;
      set src(value: string) {
        requested.push(value);
      }
    }
    rs.stubGlobal("Image", LoadedImage);
    rs.spyOn(navigator, "userAgent", "get").mockReturnValue("WebView RomeAndroid/1");
    window.history.replaceState(null, "", "/settings/general?romePrerender=1");
    prepareSettingsPrerender();

    const { container } = render(
      <>
        <ConnectionSlotCard
          service="github"
          slot={{
            ...slot("bot", "authorized", "Rome"),
            display: { displayName: "Rome", handle: "rome", email: null, avatarUrl },
          }}
          state="connected"
          role="primary"
          identityTitle="Rome"
          icon={<span />}
        />
        <CommunityCard name="Rome Team" icon={iconUrl} />
      </>,
    );

    expect(requested).toEqual([]);
    expect(container.querySelectorAll('[data-slot="avatar-fallback"]')).toHaveLength(2);
    act(() => window.dispatchEvent(new Event("rome:settings-open")));
    expect(new Set(requested)).toEqual(new Set([avatarUrl, iconUrl]));
    expect(container.querySelectorAll('img[data-slot="avatar-image"]')).toHaveLength(2);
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

    const baseSlot = slot("bot", "authorized", "Rome");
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
      container.querySelector("[data-slot=avatar-fallback] svg.lucide-link2.size-4"),
    ).toBeTruthy();
  });

  it("connected slot: ✓ heading, identity title, and the action node", () => {
    render(
      <ConnectionSlotCard
        service="telegram"
        slot={slot("bot", "authorized", "@fujian_helper_bot", "telegram")}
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
  });

  it("unconnected primary slot: + heading, fallback copy title, no action", () => {
    render(
      <ConnectionSlotCard
        service="telegram"
        slot={slot("bot", "unauthorized", null, "telegram")}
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
  });

  it("unconnected secondary slot: 'Adding it lets your agent also' heading", () => {
    render(
      <ConnectionSlotCard
        service="telegram_user"
        slot={slot("bot", "unauthorized", null, "telegram_user")}
        state="unconnected"
        role="secondary"
        icon={<span data-testid="icon" />}
      />,
    );

    expect(screen.getByText("Adding it lets your agent also")).toBeTruthy();
    expect(
      screen.getByText("Send messages from your account — reach suppliers and customers as you"),
    ).toBeTruthy();
  });

  it("keeps the caller's setup icon on an unconnected secondary slot", () => {
    const { container } = render(
      <ConnectionSlotCard
        service="telegram_user"
        slot={slot("bot", "unauthorized", null, "telegram_user")}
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
        service="telegram_user"
        slot={slot("bot", "unauthorized", null, "telegram_user")}
        state="unconnected"
        role="secondary"
        icon={<span />}
      />,
    );

    // The guardian's own account carries a privacyNote lock box.
    expect(
      screen.getByText(
        "Encrypted, stored only on your instance, visible in Telegram's active sessions. Disconnect anytime.",
      ),
    ).toBeTruthy();

    // The bot slot does not.
    rerender(
      <ConnectionSlotCard
        service="telegram"
        slot={slot("bot", "unauthorized", null, "telegram")}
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

  it("AvailableToAddLabel renders the section label", () => {
    render(<AvailableToAddLabel />);
    expect(screen.getByText("Available to add")).toBeTruthy();
  });
});

describe("ConnectionSlotCard inside SoleSlotScope (single-slot connection)", () => {
  it("unconnected: drops the card chrome — no icon, no title, no setup subtitle", () => {
    render(
      <SoleSlotScope>
        <ConnectionSlotCard
          service="telegram"
          slot={slot("bot", "unauthorized", null, "telegram")}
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
    expect(screen.queryByTestId("icon")).toBeNull();
    expect(screen.queryByText("Your agent's Telegram account")).toBeNull();
    expect(screen.queryByText("Create the account with @BotFather.")).toBeNull();
    // Bullets and ceremony are unchanged.
    expect(screen.getByText("This connection will let your agent")).toBeTruthy();
    expect(screen.getByTestId("ceremony")).toBeTruthy();
  });

  it("connected: the compact card contains the leading account avatar, identity and action", () => {
    render(
      <SoleSlotScope>
        <ConnectionSlotCard
          service="whatsapp"
          slot={slot("bot", "authorized", "rome_user", "whatsapp")}
          state="connected"
          role="primary"
          icon={<span data-testid="icon" />}
          identityTitle="rome_user"
          action={<button type="button">Disconnect</button>}
        />
      </SoleSlotScope>,
    );

    const summary = screen.getByText("rome_user").closest("[data-slot=card]");
    expect(summary?.querySelector("[data-slot=avatar] svg.lucide-link2")).toBeTruthy();
    expect(screen.queryByTestId("icon")).toBeNull();
    expect(screen.queryByText("Connected")).toBeNull();
    expect(summary?.contains(screen.getByRole("button", { name: "Disconnect" }))).toBe(true);
    expect(summary?.contains(screen.getByText("This connection lets your agent"))).toBe(false);
  });
});

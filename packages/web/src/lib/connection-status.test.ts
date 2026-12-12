import { describe, expect, it } from "@rstest/core";
import { buildConnectionCards } from "@/lib/connection-cards";
import type { ConnectionCard, ConnectionSlot } from "@/lib/connection-cards";
import { connectionStatus } from "@/lib/connection-status";
import type { ApiConnection, ApiConnectionStatus, GrantState } from "@/lib/connections-api";
import { stateOfGrants, statusOfState } from "@/test/connection-state";

/**
 * The status vocabulary the guardian reads on a row. The row and the detail
 * header both go through `connectionStatus`, which only words the status core
 * answered on each slot.
 */

function slot(
  status: ApiConnectionStatus | null,
  overrides: Partial<ConnectionSlot> = {},
): ConnectionSlot {
  return {
    key: "bot",
    connectionId: "conn-1",
    grant: "bot",
    state: status === null ? null : status.state === "broken" ? "broken" : "working",
    status,
    display: null,
    identity: null,
    activeSetupCid: null,
    link: null,
    ...overrides,
  };
}

function card(overrides: Partial<ConnectionCard> = {}): ConnectionCard {
  return {
    route: "telegram",
    service: "telegram",
    label: "Telegram",
    kind: "channel",
    slots: [],
    connect: null,
    agent: null,
    linkReported: false,
    link: null,
    severalAccounts: false,
    ...overrides,
  };
}

const WORKING: ApiConnectionStatus = { state: "working" };
const REFUSED: ApiConnectionStatus = { state: "broken", reason: "access-refused" };

describe("connectionStatus — status vocabulary", () => {
  it("working ⇒ green Working", () => {
    expect(connectionStatus(card({ slots: [slot(WORKING)] }))).toEqual({
      label: "Working",
      tone: "success",
    });
  });

  it("needs setup ⇒ amber Needs setup, each setting in the tooltip", () => {
    const status = connectionStatus(
      card({
        service: "github_app",
        slots: [
          slot({
            state: "needs-setup",
            settings: [
              {
                id: "github-app.permissions-organization",
                params: { login: "acme" },
                text: "Approve the new permissions for acme",
                url: "https://github.com/organizations/acme/settings/installations/1",
              },
              {
                id: "github-app.permissions-personal",
                params: { login: "ouou" },
                text: "Approve the new permissions for ouou",
                url: null,
              },
            ],
          }),
        ],
      }),
    );
    expect(status).toEqual({
      label: "Needs setup",
      tone: "attention",
      title: "Approve the new permissions for acme\nApprove the new permissions for ouou",
    });
  });

  it("broken ⇒ amber Broken, with the step its reason calls for", () => {
    expect(connectionStatus(card({ slots: [slot(REFUSED)] }))).toEqual({
      label: "Broken",
      tone: "attention",
      title: "The platform stopped accepting Rome's access. Give access again.",
    });
    expect(
      connectionStatus(card({ slots: [slot({ state: "broken", reason: "account-unknown" })] })),
    ).toEqual({
      label: "Broken",
      tone: "attention",
      title:
        "Rome doesn't know which account this is, so it hears and sends nothing. Give access again.",
    });
  });

  it("no status ⇒ muted Not connected, also for a kept disconnect", () => {
    expect(connectionStatus(card({ slots: [slot(null)] }))).toEqual({
      label: "Not connected",
      tone: "muted",
    });
    expect(connectionStatus(card({ slots: [slot(null, { connectionId: "conn-1" })] }))).toEqual({
      label: "Not connected",
      tone: "muted",
    });
  });

  it("no status + unavailable connect hint ⇒ muted Unavailable, carrying the reason", () => {
    expect(
      connectionStatus(
        card({
          service: "github",
          kind: "oauth",
          slots: [slot(null, { key: "user", connectionId: null, grant: "user" })],
          connect: {
            url: null,
            available: false,
            unavailableReason: "Not configured on this host",
          },
        }),
      ),
    ).toEqual({ label: "Unavailable", tone: "muted", title: "Not configured on this host" });
  });

  it("a status wins over an unavailable connect hint", () => {
    expect(
      connectionStatus(
        card({
          slots: [slot(WORKING)],
          connect: { url: null, available: false, unavailableReason: "down" },
        }),
      ),
    ).toEqual({ label: "Working", tone: "success" });
  });
});

/**
 * The Telegram fold's row status, driven end-to-end from the registry
 * connections through `buildConnectionCards` → `connectionStatus`. A working
 * bot with no personal account is fully "Working" (no "1 of 2" nagging), and
 * the account that needs the guardian more decides the row.
 */
describe("connectionStatus — Telegram fold row states", () => {
  function telegramConn(state: GrantState): ApiConnection {
    return {
      id: "conn-tg",
      connectionKind: "telegram",
      label: "Telegram",
      state: stateOfGrants({ bot: state }),
      status: statusOfState(stateOfGrants({ bot: state })),
      grants: { bot: state },
      display: {
        bot: { displayName: null, handle: "mybot", email: null, avatarUrl: null },
      },
      capabilities: {
        chat: { state: "unlocked" },
        act: { state: "unsupported" },
        watch: { state: "unsupported" },
      },
      connect: null,
      setups: {},
      channel: null,
      agent: null,
      severalAccounts: false,
    };
  }

  function telegramUserConn(state: GrantState): ApiConnection {
    return {
      id: "conn-tg-user",
      connectionKind: "telegram_user",
      label: "Telegram personal account",
      state: stateOfGrants({ session: state }),
      status: statusOfState(stateOfGrants({ session: state })),
      grants: { session: state },
      display: {
        session: { displayName: "My Name", handle: "me", email: null, avatarUrl: null },
      },
      capabilities: {
        chat: { state: "unlocked" },
        act: { state: "unsupported" },
        watch: { state: "unsupported" },
      },
      connect: null,
      setups: {},
      channel: null,
      agent: null,
      severalAccounts: false,
    };
  }

  function telegramStatus(connections: ApiConnection[]) {
    const telegram = buildConnectionCards(connections).find((c) => c.service === "telegram");
    if (!telegram) throw new Error("no telegram card");
    return connectionStatus(telegram);
  }

  it("neither granted ⇒ Not connected", () => {
    expect(telegramStatus([telegramConn("unauthorized")])).toEqual({
      label: "Not connected",
      tone: "muted",
    });
  });

  it("bot-only: bot working, no personal account ⇒ Working (no 1-of-2 nagging)", () => {
    expect(telegramStatus([telegramConn("authorized")])).toEqual({
      label: "Working",
      tone: "success",
    });
  });

  it("account-only: personal account working, no bot connection ⇒ Working", () => {
    expect(telegramStatus([telegramUserConn("authorized")])).toEqual({
      label: "Working",
      tone: "success",
    });
  });

  it("both working ⇒ Working", () => {
    expect(telegramStatus([telegramConn("authorized"), telegramUserConn("authorized")])).toEqual({
      label: "Working",
      tone: "success",
    });
  });

  it("bot working + personal account broken ⇒ attention override (Broken)", () => {
    expect(telegramStatus([telegramConn("authorized"), telegramUserConn("degraded")])).toEqual({
      label: "Broken",
      tone: "attention",
      title: "The platform stopped accepting Rome's access. Give access again.",
    });
  });
});

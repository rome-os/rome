import { describe, expect, it } from "@rstest/core";
import { inviteEmail, readInvites, teamInviteDelivery, newInvite } from "./team-invites.js";

const MAIL = { to: "lin@example.com", subject: "s", text: "t", html: "h" };

function failure(code: string): Error {
  return Object.assign(new Error(code), { code });
}

describe("teamInviteDelivery", () => {
  it("sends from the mailbox", async () => {
    const sent: unknown[] = [];
    const delivery = teamInviteDelivery({
      send: async (mail) => void sent.push(mail),
      provision: async () => {},
      notify: async () => {},
    });
    expect(await delivery.email(MAIL)).toBe("sent");
    expect(sent).toEqual([{ ...MAIL, to: ["lin@example.com"] }]);
  });

  it("makes the mailbox once when Rome Cloud has none yet, then sends", async () => {
    let made = false;
    const delivery = teamInviteDelivery({
      send: async () => {
        if (!made) throw failure("inbox_not_provisioned");
      },
      provision: async () => {
        made = true;
      },
      notify: async () => {},
    });
    expect(await delivery.email(MAIL)).toBe("sent");
    expect(made).toBe(true);
  });

  it("answers unavailable on a Rome not linked to Rome Cloud, failed otherwise", async () => {
    const failingWith = (code: string) =>
      teamInviteDelivery({
        send: async () => {
          throw failure(code);
        },
        provision: async () => {},
        notify: async () => {},
      });
    expect(await failingWith("no_token").email(MAIL)).toBe("unavailable");
    expect(await failingWith("unreachable").email(MAIL)).toBe("failed");
  });

  it("tells the guardian who joined", async () => {
    const pushed: string[] = [];
    const delivery = teamInviteDelivery({
      send: async () => {},
      provision: async () => {},
      notify: async (body) => void pushed.push(body),
    });
    await delivery.joined("lin@example.com");
    expect(pushed).toEqual(["lin@example.com joined your Rome."]);
  });
});

describe("inviteEmail", () => {
  it("names the inviter, the link and the day it ends, and escapes the HTML", () => {
    const mail = inviteEmail({
      inviter: "Ray <script>",
      url: "https://team.example/join/abc",
      expiresAt: Date.UTC(2026, 11, 9, 12),
    });
    expect(mail.subject).toBe("Ray <script> invited you to their Rome");
    expect(mail.text).toContain("https://team.example/join/abc");
    expect(mail.text).toContain("expires on December 9, 2026");
    expect(mail.html).not.toContain("<script>");
    expect(mail.html).toContain('href="https://team.example/join/abc"');
  });
});

describe("readInvites", () => {
  it("keeps the working links and drops expired or malformed ones", () => {
    const now = Date.now();
    const live = newInvite(null, now);
    const expired = { ...newInvite(null, now), expiresAt: now - 1 };
    const record = { invites: [live, expired, { id: "x", token: "bad" }, null] };
    expect(readInvites(record, now)).toEqual([live]);
    expect(readInvites(null, now)).toEqual([]);
  });
});

it("reads older recipients from delivery records only when the invite lacks an email field", () => {
  const old = { ...newInvite(null, 1), email: undefined };
  const invites = [
    { ...old, sentTo: "a@example.com" },
    { ...old, failedTo: "b@example.com" },
    { ...old, email: null, failedTo: "c@example.com" },
  ];
  expect(readInvites({ invites }, 2).map((i) => i.email)).toEqual([
    "a@example.com",
    "b@example.com",
    null,
  ]);
});

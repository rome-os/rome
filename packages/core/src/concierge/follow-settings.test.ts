import { describe, expect, it } from "@rstest/core";
import {
  timezoneOfOwner,
  CONCIERGE_FOLLOWING_SETTING_KEY,
  createFollowStore,
  FOLLOW_SETTINGS_KEY,
  settingOfItem,
  settingsOfLegacyFollows,
} from "./follow-settings.js";

/** A mailbox followed before settings were kept per source. */
const mailbox = (over: Record<string, unknown> = {}) => ({
  source: "google",
  target: "me@example.com",
  account: "me@example.com",
  kinds: ["new_mail"],
  options: { recipients: "to_and_cc", vipSenders: [] },
  preference: "Not the newsletters.",
  chat: null,
  owner: "guardian",
  createdAt: 1_000,
  delivery: { now: true, digest: true },
  ...over,
});
const migrated = (...follows: unknown[]) => settingsOfLegacyFollows({ follows }, null);

describe("follows of the older form", () => {
  it("keep their words, chat, delivery and mailbox, with the default option as guidance", () => {
    expect(migrated(mailbox())).toEqual({
      guardian: {
        google: {
          now: true,
          digest: true,
          preference: "Not the newsletters.",
          guidance: ["Mail sent to: Me, or with me in cc"],
          target: "me@example.com",
          chat: null,
          createdAt: 1_000,
        },
      },
    });
  });

  it("say a mailbox's chosen options in the person's words", () => {
    const options = { recipients: "to", vipSenders: ["bank.example", "ann@example.com"] };
    const { google } = migrated(mailbox({ options })).guardian!;
    expect(google!.preference).toBe(
      "Not the newsletters.\nMail sent to: Me directly\nAlways tell me about these senders: bank.example, ann@example.com",
    );
    expect(google!.guidance).toBeUndefined();
  });

  it("stay off, told only in the digest, or in a chat of their own", () => {
    expect(
      migrated(mailbox({ kinds: [], delivery: { now: false, digest: true }, chat: "topic" }))
        .guardian!.google,
    ).toMatchObject({ off: true, now: false, digest: true, chat: "topic" });
  });

  it("keep each person's own, one without an owner being the guardian's", () => {
    const settings = migrated(
      mailbox({ owner: undefined }),
      mailbox({ owner: "visitor:ann", preference: null }),
    );
    expect(settings.guardian!.google!.preference).toBe("Not the newsletters.");
    expect(settings["visitor:ann"]!.google!.preference).toBeNull();
  });

  it("keep two mailboxes of one source apart, whichever is connected", () => {
    const settings = migrated(
      mailbox({ target: "new@example.com", account: "new@example.com", createdAt: 2_000 }),
      mailbox({ preference: "The old one." }),
    );
    const of = (target: string) =>
      settingOfItem(settings, "guardian", { source: "google", target });
    expect(of("new@example.com")!.preference).toBe("Not the newsletters.");
    expect(of("ME@example.com")!.preference).toBe("The old one.");
    expect(of("me@example.com")!.preference).toBe("The old one.");
    expect(of("third@example.com")).toBeUndefined();
  });

  it("keep the last words of a mailbox followed twice, its address in another case", () => {
    const settings = migrated(
      mailbox({ target: "ME@example.com", chat: "old", createdAt: 1 }),
      mailbox({ target: "work@example.com", createdAt: 2 }),
      mailbox({ kinds: [], createdAt: 3 }),
    );
    expect(Object.keys(settings.guardian!).sort()).toEqual(["google", "google:work@example.com"]);
    expect(
      settingOfItem(settings, "guardian", { source: "google", target: "me@example.com" }),
    ).toMatchObject({ off: true, chat: null });
  });

  it("keep an ended mailbox under its own address, so the next follow takes nothing of it", () => {
    const settings = settingsOfLegacyFollows(
      {},
      { follows: [mailbox({ target: "ME@example.com" })] },
    );
    expect(settings.guardian).toMatchObject({
      "google:me@example.com": { ended: true, target: "me@example.com" },
    });
    expect(settings.guardian).not.toHaveProperty("google");
  });

  it("keep one setting per target, and the ended ones for what they still owe", () => {
    const repo = (target: string) => ({
      ...mailbox({ source: "github", target, account: "octo" }),
      kinds: ["ci_failed"],
      options: { scope: "all" },
    });
    const settings = settingsOfLegacyFollows(
      { follows: [repo("acme/a")] },
      { follows: [repo("acme/a"), repo("acme/b")] },
    );
    expect(settings.guardian!["github:acme/a"]).toMatchObject({
      target: "acme/a",
      service: { account: "octo", kinds: ["ci_failed"], options: { scope: "all" } },
    });
    expect(settings.guardian!["github:acme/a"]!.ended).toBeUndefined();
    expect(settings.guardian!["github:acme/b"]!.ended).toBe(true);
  });

  it("keep a service's follow beside an ended one whose account has its target's name", () => {
    const team = (account: string) => mailbox({ source: "custom", target: "team", account });
    const settings = settingsOfLegacyFollows(
      { follows: [team("alice")] },
      { follows: [team("team")] },
    );
    expect(settings.guardian!["custom:team"]!.ended).toBeUndefined();
  });

  it("keep the ended ones of several accounts apart", () => {
    const account = (name: string) => ({
      ...mailbox({ source: "linear", target: name, account: name }),
      preference: name,
    });
    const settings = settingsOfLegacyFollows(
      { follows: [] },
      { follows: [account("a"), account("b")] },
    );
    for (const target of ["a", "b"])
      expect(settingOfItem(settings, "guardian", { source: "linear", target })).toMatchObject({
        ended: true,
        preference: target,
      });
  });
});

describe("the follow store", () => {
  const storeOf = (values: Record<string, unknown>) =>
    createFollowStore({
      get: async <T>(key: string) => (values[key] ?? null) as T | null,
      set: async (key, value) => void (values[key] = structuredClone(value)),
    });

  it("reads the older form until the first change, which writes the new one beside it", async () => {
    const quietHours = { start: "22:00", end: "08:00" };
    const older = { digestTimes: ["08:00"], quietHours: null, follows: [mailbox()] };
    const values: Record<string, unknown> = { [CONCIERGE_FOLLOWING_SETTING_KEY]: older };
    const store = storeOf(values);
    const read = await store.read();
    expect(read.follows).toEqual(migrated(mailbox()));
    expect(values[FOLLOW_SETTINGS_KEY]).toBeUndefined();

    await store.write({ ...read, quietHours });
    expect(values[FOLLOW_SETTINGS_KEY]).toEqual(migrated(mailbox()));
    // An older Rome still finds its follows.
    expect(values[CONCIERGE_FOLLOWING_SETTING_KEY]).toEqual({ ...older, quietHours });
    expect(await store.read()).toEqual({ ...read, quietHours });
  });

  it("does not bring an unfollowed source back from the older form", async () => {
    const store = storeOf({ [CONCIERGE_FOLLOWING_SETTING_KEY]: { follows: [mailbox()] } });
    await store.write({ ...(await store.read()), follows: { guardian: {} } });
    expect((await store.read()).follows).toEqual({ guardian: {} });
  });
});

it("knows a person's zone from what is stored alone, as boot reads it before following starts", async () => {
  const stored: Record<string, unknown> = {
    guardianTimezone: "America/Los_Angeles",
    conciergeFollowing: { people: { "visitor:ann": { timezone: "Asia/Tokyo" } } },
  };
  const settings = { get: (async (key: string) => stored[key] ?? null) as never };
  expect(await timezoneOfOwner(settings, "visitor:ann")).toBe("Asia/Tokyo");
  expect(await timezoneOfOwner(settings, "visitor:new")).toBe("America/Los_Angeles");
  expect(await timezoneOfOwner(settings, "guardian")).toBe("America/Los_Angeles");
});

import { platformOf } from "@rome/api-types/platform";
import { describe, it, expect, beforeEach, afterEach } from "@rstest/core";
import { createTestDb, type TestDb } from "../../test/db.js";
import { LinkedInStoreRepository } from "../../db/repositories/linkedin-store.js";
import { SentinelLogRepository } from "../../db/repositories/sentinel-log.js";
import { WhatsAppStoreRepository } from "../../db/repositories/whatsapp-store.js";
import { AccountNames, createAccountNames } from "./account-names.js";
import type { Account } from "@rome-os/app-runtime";
import type { AccountId } from "./accounts.js";
import { LinkedInAccounts } from "./linkedin.js";
import { channelList } from "../connected-accounts/connected-account-list.js";
import { WhatsAppAccounts } from "./whatsapp.js";

const PHONE = "15550007777@s.whatsapp.net";
const LID = "88817260077@lid";
const NAMELESS = "15550001111@s.whatsapp.net";
const MEMBER = "ACoAAAda0001";

const sentinelMessage = (
  channel: string,
  channelUserId: string,
  displayName: string | undefined,
) => ({
  messageId: `${channel}-${channelUserId}-${displayName ?? "anon"}`,
  channel,
  channelUserId,
  displayName,
  text: "hello",
  action: "escalated" as const,
});

describe("AccountNames", () => {
  let testDb: TestDb;
  let whatsAppStore: WhatsAppStoreRepository;
  let linkedInStore: LinkedInStoreRepository;
  let sentinelLogRepo: SentinelLogRepository;
  let names: AccountNames;

  beforeEach(async () => {
    testDb = createTestDb();
    whatsAppStore = new WhatsAppStoreRepository(testDb.db);
    linkedInStore = new LinkedInStoreRepository(testDb.db);
    sentinelLogRepo = new SentinelLogRepository(testDb.db, platformOf);
    names = createAccountNames({
      channels: channelList({
        db: testDb.db,
        whatsAppAccounts: new WhatsAppAccounts(whatsAppStore),
        linkedInAccounts: new LinkedInAccounts(linkedInStore),
      }),
      sentinelLogRepo,
    });

    await whatsAppStore.mirrorOf("me@s.whatsapp.net").upsertContacts([
      { jid: PHONE, phoneNumber: "15550007777", name: "Ada Lovelace" },
      { jid: LID, phoneNumber: "15550007777" },
      { jid: NAMELESS, phoneNumber: "15550001111", name: "", notify: "", verifiedName: "" },
    ]);
    await linkedInStore.mirrorOf("me").upsertThreads([
      {
        threadId: "t1",
        threadUrl: "https://www.linkedin.com/messaging/thread/t1/",
        personName: "Grace Hopper",
        unread: false,
      },
    ]);
    await linkedInStore.mirrorOf("me").upsertThreadParticipants("t1", [
      {
        participantId: MEMBER,
        name: "Grace Hopper",
        headline: "Rear Admiral",
        type: "member",
        isSelf: false,
      },
    ]);
    await sentinelLogRepo.create(sentinelMessage("telegram", "5512345", "Alan T"));
  });

  afterEach(() => testDb.close());

  it("names an account on every channel through one call", async () => {
    expect(await names.displayName({ platform: "whatsapp", id: PHONE })).toBe("Ada Lovelace");
    expect(await names.displayName({ platform: "linkedin", id: MEMBER })).toBe("Grace Hopper");
    expect(await names.displayName({ platform: "telegram", id: "5512345" })).toBe("Alan T");
  });

  it("answers the same name to every address the channel folds together", async () => {
    expect(await names.displayName({ platform: "whatsapp", id: LID })).toBe("Ada Lovelace");
  });

  it("falls back to the raw identifier when nothing holds a name", async () => {
    expect(await names.displayName({ platform: "whatsapp", id: NAMELESS })).toBe(NAMELESS);
    expect(
      await names.displayName({ platform: "whatsapp", id: "15559999999@s.whatsapp.net" }),
    ).toBe("15559999999@s.whatsapp.net");
    expect(await names.displayName({ platform: "telegram", id: "5599999" })).toBe("5599999");
  });

  it("takes the name a sender sent when the mirror holds none, and never over one", async () => {
    await sentinelLogRepo.create(sentinelMessage("whatsapp", NAMELESS, "Bobby"));
    await sentinelLogRepo.create(sentinelMessage("whatsapp", PHONE, "Ada on her phone"));

    expect(await names.displayName({ platform: "whatsapp", id: NAMELESS })).toBe("Bobby");
    expect(await names.displayName({ platform: "whatsapp", id: PHONE })).toBe("Ada Lovelace");
  });

  it("reads a sender's name as the account's on its channel's platform", async () => {
    // The signed-in Telegram account's sender is the same Telegram account the
    // bot hears.
    await sentinelLogRepo.create(sentinelMessage("telegram_user", "5512346", "Alan U"));

    expect(await names.displayName({ platform: "telegram", id: "5512346" })).toBe("Alan U");
  });

  it("keeps the last name a sender gave when a later message carried none", async () => {
    await sentinelLogRepo.create(sentinelMessage("telegram", "5512345", undefined));

    expect(await names.displayName({ platform: "telegram", id: "5512345" })).toBe("Alan T");
  });

  it("names a listing in the order asked", async () => {
    expect(
      await names.displayNames([
        { platform: "telegram", id: "5512345" },
        { platform: "whatsapp", id: LID },
        { platform: "whatsapp", id: NAMELESS },
      ]),
    ).toEqual(["Alan T", "Ada Lovelace", NAMELESS]);
  });

  it("takes a new provider as one address book, with no change to the call", async () => {
    const matrix = {
      resolve: async (identifier: string) =>
        identifier === "@ada:matrix.org"
          ? {
              id: identifier as AccountId,
              addresses: [identifier],
              name: "Ada on Matrix",
              identifiers: {},
            }
          : null,
    };
    const withMatrix = new AccountNames({ matrix }, { listLatestDisplayNames: async () => [] });

    expect(await withMatrix.displayName({ platform: "matrix", id: "@ada:matrix.org" })).toBe(
      "Ada on Matrix",
    );
    expect(await withMatrix.displayName({ platform: "matrix", id: "@grace:matrix.org" })).toBe(
      "@grace:matrix.org",
    );
  });
  it("reads the profile cache after the mirror and before what the sentinel log kept", async () => {
    const cache = {
      displayNames: async (accounts: readonly Account[]) =>
        accounts.map((account) =>
          account.id === "5512345" || account.id === PHONE ? "From the cache" : null,
        ),
    };
    const withCache = new AccountNames(
      { whatsapp: new WhatsAppAccounts(whatsAppStore) },
      sentinelLogRepo,
      cache,
    );

    expect(
      await withCache.displayNames([
        { platform: "whatsapp", id: PHONE },
        { platform: "telegram", id: "5512345" },
        { platform: "telegram", id: "5599999" },
      ]),
    ).toEqual(["Ada Lovelace", "From the cache", "5599999"]);
  });
});

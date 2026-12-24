import { expect, it } from "@rstest/core";
import { saidByOwnOtherAccount } from "./own-accounts-talking.js";

/** The connected channels of one platform, by name, with each one's account. */
const accounts: Record<string, string> = { home: "1001", work: "1002", bot: "1003" };
const said = (channel: string, senderId: string) =>
  saidByOwnOtherAccount(
    {
      platformOf: () => "telegram",
      sendersOn: () => Object.keys(accounts),
      accountOf: (name) => ({ platform: "telegram", id: accounts[name] }),
    },
    (name) => name === "bot",
    { channel, senderId },
  );

it.each([
  { to: "work", from: "1001", between: true },
  // Notes to oneself, and someone else.
  { to: "work", from: "1002", between: false },
  { to: "work", from: "2000", between: false },
  // A bot answers its person, and may write to them.
  { to: "bot", from: "1001", between: false },
  { to: "work", from: "1003", between: false },
])("$from writes to $to: $between", ({ to, from, between }) => {
  expect(said(to, from)).toBe(between);
});

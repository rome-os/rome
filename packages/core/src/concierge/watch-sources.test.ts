import { expect, it } from "@rstest/core";
import { createWatchSources, type MailSource, type MailStatus } from "./watch-sources.js";

it("keeps the later read of the mailboxes when an earlier one ends after it", async () => {
  const ends: ((status: MailStatus) => void)[] = [];
  const mailbox = (connectionId: string): MailSource => ({
    kind: "google",
    label: "Gmail",
    connectionId,
    status: () => new Promise((resolve) => ends.push(resolve)),
    listen: async () => ({ ok: true, release: async () => {} }),
  });
  let mailboxes = [mailbox("c1")];
  const sources = createWatchSources(() => mailboxes);
  const earlier = sources.read(true);
  mailboxes = [mailbox("c1"), mailbox("c2")];
  const later = sources.read(true);
  const [slow, ...others] = ends;
  for (const end of others) end({ status: "ready", account: "me@example.com" });
  expect(await later).toHaveLength(2);
  slow!({ status: "ready", account: "me@example.com" });
  expect(await earlier).toHaveLength(2);
  expect(sources.last()).toHaveLength(2);
});

import { expect, it } from "@rstest/core";
import { gmailMessage, outlookMessage, type GmailMessage } from "./mail-events.js";

type GmailInput = Parameters<typeof gmailMessage.encode>[0];
type OutlookInput = Parameters<typeof outlookMessage.encode>[0];

// tsconfig includes this test so widening either writer or reader fails typecheck.
it("checks the same mail fields at compile time and after JSON transport", () => {
  const data: GmailMessage = { emailAddress: "a@example.org", messageId: "m" };
  expect(gmailMessage.schema.parse(JSON.parse(gmailMessage.encode(data).payloadJson))).toEqual(
    data,
  );
  // @ts-expect-error Outlook also requires a stable mailbox id.
  const missingMailbox = data satisfies OutlookInput;
  expect(outlookMessage.schema.safeParse(missingMailbox).success).toBe(false);
  // @ts-expect-error The producer must include a message id.
  const missingMessage = { emailAddress: "a@example.org" } satisfies GmailInput;
  expect(gmailMessage.schema.safeParse(missingMessage).success).toBe(false);
  // @ts-expect-error Labels are strings.
  const invalidLabels = { ...data, labelIds: [1] } satisfies GmailInput;
  expect(gmailMessage.schema.safeParse(invalidLabels).success).toBe(false);
  // @ts-expect-error Gmail readers cannot use Graph's mailbox id.
  expect(data.mailboxId).toBeUndefined();
});

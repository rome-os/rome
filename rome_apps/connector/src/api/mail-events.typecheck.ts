import type { gmailMessage, outlookMessage, GmailMessage } from "./mail-events.js";

// Checked by the app's tsc run, which excludes *.test.ts.
export function checkMailContracts(
  gmail: typeof gmailMessage,
  outlook: typeof outlookMessage,
  data: GmailMessage,
) {
  gmail.encode(data);
  // @ts-expect-error Outlook also requires a stable mailbox id.
  outlook.encode(data);
  // @ts-expect-error The producer must include a message id.
  gmail.encode({ emailAddress: "a@example.org" });
  // @ts-expect-error Labels are strings.
  gmail.encode({ ...data, labelIds: [1] });
  // @ts-expect-error Gmail readers cannot use Graph's mailbox id.
  data.mailboxId;
}

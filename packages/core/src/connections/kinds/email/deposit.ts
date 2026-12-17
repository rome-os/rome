// Rome Cloud's mail service posts each mail that reaches this instance's inbox
// to the instance's relay mailbox, signed with the inbox's secret. It must
// match what rome-cloud packages/pantheon/src/lib/mail/rome-mail.ts
// `depositInbound` sends.

import { headerOf } from "../../mailbox.js";

export const EMAIL_KIND = "email";

const MAIL_SOURCE_HEADER = "x-rome-mail-source";
export const MAIL_SIGNATURE_HEADER = "x-rome-mail-signature";

/** Whether a request on the mailbox's URL with no name came from Rome Cloud's
 *  mail service. The header only routes the request; the signature is checked
 *  by the email connection that reads it. */
export function isMailFrame(headers: Record<string, string>): boolean {
  return headerOf(headers, MAIL_SOURCE_HEADER) === "agentmail";
}

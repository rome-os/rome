// The ways the WhatsApp connection's calls fail, each its own type, so a
// caller's type says which it must handle.

import { Data } from "effect";

/** WhatsApp unlinked this device: only linking it again helps. */
export class WhatsAppLoggedOut extends Data.TaggedError("WhatsAppLoggedOut")<{
  readonly message: string;
  readonly cause: unknown;
}> {}

/** No socket could be opened, or the kept session could not be read. */
export class WhatsAppUnavailable extends Data.TaggedError("WhatsAppUnavailable")<{
  readonly message: string;
  readonly cause: unknown;
}> {}

/** The session's keys were not saved. The next save carries them again. */
export class WhatsAppSessionUnsaved extends Data.TaggedError("WhatsAppSessionUnsaved")<{
  readonly message: string;
  readonly cause: unknown;
}> {}

/** A message did not go out, or only its first parts did. */
export class WhatsAppSendFailed extends Data.TaggedError("WhatsAppSendFailed")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** How a link to WhatsApp ends by itself. A dropped socket is opened again and
 *  never ends it. */
export type WhatsAppLinkError = WhatsAppLoggedOut | WhatsAppUnavailable;

/** `cause` as a log line or a failure's message names it. */
export function describeCause(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

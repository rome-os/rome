// LinkedIn: the guardian's signed-in LinkedIn, through Rome's server-side
// browser. Nothing in Connections imports it, so leaving it out of the wiring
// leaves every other kind working. Vocabulary: docs/design/connections.md.

import { join } from "node:path";
import { getProfileDir } from "../../../paths.js";
import type { KindMount } from "../../kind-mount.js";
import {
  createLinkedInDescriptor,
  type LinkedInDescriptorDeps,
  linkedinMessaging,
} from "./descriptor.js";
import { makeLinkedInBrowsers } from "./linkedin-browsers.js";

export type { LinkedInDescriptorDeps } from "./descriptor.js";
export {
  linkedInMemberIdFromProfileUrl,
  type LinkedInHistoryMessage,
  type LinkedInMessageInput,
  type LinkedInParticipantInput,
  type LinkedInParticipantProfileSyncState,
  type LinkedInParticipantRow,
  type LinkedInReplyTarget,
  type LinkedInSyncSink,
  type LinkedInThreadCursor,
  type LinkedInThreadInput,
  type LinkedInThreadParticipantInput,
} from "./linkedin-sync.js";

export function linkedin(given: Omit<LinkedInDescriptorDeps, "browsers">): KindMount {
  // One set, so the sign-in and the messaging hold the same browsers.
  const browsers = makeLinkedInBrowsers({ dir: join(getProfileDir(), "linkedin-browsers") });
  const deps = { ...given, browsers };
  return { descriptor: createLinkedInDescriptor(deps), messaging: linkedinMessaging(deps) };
}

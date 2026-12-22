// The names Gmail's tools had while Rome held one mailbox. Each stands for the
// same tool of the one connected mailbox, and refuses when there are several
// and the call does not say which.

import type { OldTool } from "../connectors/old-names.js";

export const GMAIL_READ_ACTION = "core:gmail_read";
export const GMAIL_DOWNLOAD_ACTION = "core:gmail_download_attachment";
export const GMAIL_SEND_ACTION = "core:gmail_send";

const service = { kind: "google", label: "Gmail" };

export const GMAIL_OLD_NAMES: readonly OldTool[] = [
  { ...service, name: GMAIL_READ_ACTION, tool: "read", dropped: [] },
  { ...service, name: GMAIL_DOWNLOAD_ACTION, tool: "download", dropped: ["connectionId"] },
  { ...service, name: GMAIL_SEND_ACTION, tool: "send", dropped: ["connectionId", "from"] },
];

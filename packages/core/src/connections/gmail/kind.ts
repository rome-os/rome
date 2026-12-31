import type { OAuthKind } from "../oauth/oauth-kind.js";
import { gmail, gmailReader } from "./adapter.js";
import { GMAIL_ADDRESS } from "./api.js";

export const gmailKind: OAuthKind = {
  id: "gmail",
  agentSummary:
    "Reads mail and downloads attachments. Sends mail, each message approved by the guardian. It cannot change, delete or label mail, and has no drafts.",
  works: gmail,
  mailReader: gmailReader,
};

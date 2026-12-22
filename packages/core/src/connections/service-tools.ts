// Every tool the services declare. Main and the workers register this one list,
// so a tool added here is callable from both.

import { GMAIL_TOOLS } from "./gmail/actions.js";
import { GITHUB_TOOLS } from "./github/actions.js";
import { NOTION_TOOLS } from "./notion/actions.js";
import { OUTLOOK_TOOLS } from "./outlook/actions.js";
import { SHOPIFY_TOOLS } from "./shopify/actions.js";
import type { ConnectionTool } from "./tool.js";

export const SERVICE_TOOLS: readonly ConnectionTool[] = [
  ...GMAIL_TOOLS,
  ...OUTLOOK_TOOLS,
  ...NOTION_TOOLS,
  ...SHOPIFY_TOOLS,
  ...GITHUB_TOOLS,
];

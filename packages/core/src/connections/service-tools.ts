// Every tool the services declare. Main and the workers register this one list,
// so a tool added here is callable from both.

import { GITHUB_TOOLS } from "./github/actions.js";
import type { ConnectionTool } from "./tool.js";

export const SERVICE_TOOLS: readonly ConnectionTool[] = GITHUB_TOOLS;

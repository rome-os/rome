import { z } from "zod";
import { connectionRequiredError } from "../connection-required.js";
import { type HttpCall, httpCallSchema } from "../http-call.js";
import { type ConnectionTool, parseWith } from "../tool.js";
import { githubEndpoint } from "./api.js";

export const GITHUB_CALL_TOOL: ConnectionTool<HttpCall> = {
  service: {
    kind: "github",
    alsoKind: "github_app",
    label: "GitHub",
    code: "github",
    notConnected: connectionRequiredError("github_not_connected", {
      kind: "github",
      service: "GitHub",
      state: "not_connected",
      connect: "connect_service",
    }),
    ambiguous:
      "github_connection_ambiguous: More than one GitHub account is connected. Keep one in Settings → Connections.",
  },
  name: "system:call_github",
  description:
    "Call GitHub's REST or GraphQL API as the connected account. Answers with GitHub's status, data and headers, also when GitHub refuses the call.",
  annotations: { readOnlyHint: false },
  // Agents reach it through connector:connector_proxy.
  visibility: "explicit",
  // A webhook's body carries its signing secret.
  secretArgs: ["body"],
  operation: "call",
  inputSchema: z.toJSONSchema(httpCallSchema),
  parse: parseWith(httpCallSchema, "Invalid GitHub call."),
  forAccount(call) {
    const endpoint = githubEndpoint(call);
    return endpoint.ok
      ? { ok: true, input: call }
      : { ok: false, error: `Refusing to proxy: ${endpoint.error}` };
  },
  reply: (result) => ({ status: "ok", data: result }),
  failed(error) {
    if (error instanceof Error && error.name === "TimeoutError")
      return "GitHub proxy call failed: GitHub did not answer within 60 seconds. A write's outcome is unknown: check GitHub before retrying.";
    return `GitHub proxy call failed: ${error instanceof Error ? error.message : String(error)}`;
  },
};

export const GITHUB_TOOLS: readonly ConnectionTool[] = [GITHUB_CALL_TOOL];

export const GITHUB_CALL_ACTION = GITHUB_CALL_TOOL.name;

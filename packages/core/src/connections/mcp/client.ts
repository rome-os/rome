// A remote MCP server as an Actor: its tools, called over Streamable HTTP with
// the one credential the connection holds.

import {
  Client,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type Tool,
} from "@modelcontextprotocol/client";
import { createLogger } from "../../logger.js";
import { CALL_TIMEOUT_MS, type ConnectorTool, type ToolResult } from "../connectors/tool.js";
import { CredentialRejected } from "../errors.js";
import type { Actor } from "../types.js";

const log = createLogger("mcp");

const CLIENT_INFO = { name: "rome", title: "Rome", version: "1.0.0" };

/** How long a server may take to answer while Rome connects to it. */
const CONNECT_TIMEOUT_MS = 20_000;

export interface McpServer {
  url: string;
  /** Sent as a bearer token. Absent, the server needs no sign-in. */
  token?: string;
}

const toolOf = ({ name, title, description, inputSchema, annotations }: Tool): ConnectorTool => ({
  name,
  description: description ?? annotations?.title ?? title,
  inputSchema,
  ...(annotations?.readOnlyHint !== undefined
    ? { annotations: { readOnlyHint: annotations.readOnlyHint } }
    : {}),
});

/** Connects, and answers the client with the tools it lists. Throws
 *  `UnauthorizedError` when the server wants a sign-in, or another one. */
export async function openMcp(
  { url, token }: McpServer,
  onTools?: (tools: ConnectorTool[]) => void,
): Promise<{ client: Client; tools: ConnectorTool[] }> {
  const client = new Client(CLIENT_INFO, {
    ...(onTools
      ? {
          listChanged: {
            tools: { onChanged: (_error, tools) => tools && onTools(tools.map(toolOf)) },
          },
        }
      : {}),
  });
  const timeout = { timeout: CONNECT_TIMEOUT_MS };
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        authProvider: { token: async () => token },
      }),
      timeout,
    );
    const { tools } = await client.listTools(undefined, timeout);
    return { client, tools: tools.map(toolOf) };
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
}

/** The server forgot the session, so it did not run the call either. */
const sessionGone = (error: unknown) => error instanceof SdkHttpError && error.status === 404;

/** `onTools` hears the server's tools each time Rome learns them. */
export function createMcpActor(
  server: McpServer,
  onTools: (tools: ConnectorTool[]) => void,
): Actor {
  let stopped = false;
  let opening: Promise<Client> | undefined;
  const open = () =>
    (opening ??= openMcp(server, onTools).then(
      ({ client, tools }) => {
        if (stopped) void client.close();
        else onTools(tools);
        return client;
      },
      (error) => {
        opening = undefined;
        throw error;
      },
    ));
  const drop = () => {
    const held = opening;
    opening = undefined;
    void held?.then((client) => client.close()).catch(() => undefined);
  };
  void open().catch((error) => log.warn("tools not read", { error }));

  const call = async (
    name: string,
    args: Record<string, unknown>,
    again = true,
  ): Promise<ToolResult> => {
    try {
      const client = await open();
      const result = await client.callTool(
        { name, arguments: args },
        { timeout: CALL_TIMEOUT_MS - 5_000 },
      );
      return result as ToolResult;
    } catch (error) {
      if (error instanceof UnauthorizedError) throw new CredentialRejected({ cause: error });
      drop();
      if (again && sessionGone(error)) return call(name, args, false);
      throw error;
    }
  };

  return {
    operations: () => [],
    invoke: async () => {
      throw new Error("A remote MCP server is called through its tools.");
    },
    callTool: (name, args) => call(name, args),
    stop: () => {
      stopped = true;
      drop();
    },
  };
}

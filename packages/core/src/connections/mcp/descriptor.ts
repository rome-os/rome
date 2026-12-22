// A remote MCP server as a kind of connection. The guardian pastes its address;
// what the server asks for decides whether they sign in on its page, paste a
// key, or neither.

import { UnauthorizedError } from "@modelcontextprotocol/client";
import { z } from "zod";
import type { ConnectorTool } from "../connectors/tool.js";
import type { SetupFn } from "../setup/types.js";
import type { ConnectionDescriptor, Credential, ProfileRecord } from "../types.js";
import { createMcpActor, openMcp } from "./client.js";
import { mcpSignIn, renewMcp } from "./sign-in.js";

export const MCP_KIND = "mcp";

const profileSchema = z.object({
  url: z.string(),
  /** The server's name for itself. */
  service: z.string(),
  /** What Rome calls this account. A server does not say who is signed in, so
   *  a second one reads `Linear 2`. */
  name: z.string(),
  /** The tools as the server listed them when it was connected. */
  tools: z.array(z.custom<ConnectorTool>()),
});

export interface McpDeps {
  /** Where a sign-in page sends the guardian back to. */
  callbackUrl(): string;
  /** The names other connected servers have. */
  names(): Promise<readonly string[]>;
  /** The server of a connection lists other tools than before. */
  toolsChanged(): void;
}

/** The address of a server, or null when it is not one Rome may send a key to. */
function serverUrl(text: string): string | null {
  const trimmed = text.trim();
  try {
    const url = new URL(/^[a-z]+:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return null;
    if (url.username || url.password) return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

function unused(name: string, taken: readonly string[]): string {
  if (!taken.includes(name)) return name;
  for (let n = 2; ; n++) if (!taken.includes(`${name} ${n}`)) return `${name} ${n}`;
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function mcpSetup(deps: McpDeps): SetupFn {
  return async (interact, ctx) => {
    let url = "";
    let wantsSignIn = false;
    for (let error: string | undefined; ; ) {
      const answers = await interact.prompt({
        id: "mcp.address",
        instructions: "Paste the address of the MCP server, such as https://mcp.linear.app/mcp.",
        instructionsNeeded: true,
        fields: [{ name: "url", label: "Server address", secret: false }],
        ...(error ? { error } : {}),
      });
      const given = serverUrl(answers.url ?? "");
      if (!given) {
        error = "Enter a full address that starts with https://.";
        continue;
      }
      url = given;
      interact.show({ body: ["Connecting…"], progress: true });
      try {
        await ctx.step("mcp-open", () => probe({ url }));
        break;
      } catch (thrown) {
        ctx.signal.throwIfAborted();
        if (thrown instanceof UnauthorizedError) {
          wantsSignIn = true;
          break;
        }
        error = `No MCP server answered at this address. ${reason(thrown)}`;
      }
    }

    const credential: Credential = wantsSignIn
      ? await signIn(url, deps, interact, ctx)
      : { material: { url }, expiresAt: "never" };
    interact.show({ body: ["Reading its tools…"], progress: true });
    const { service, tools } = await ctx.step("mcp-tools", () => probe(credential.material));
    const name = unused(service, await deps.names());
    return {
      credential,
      profile: { url, service, name, tools },
      summary: { title: `${name} connected`, body: [`Rome can use its ${tools.length} tools.`] },
    };
  };
}

/** What a server says of itself, read once. */
async function probe(server: { url?: string; token?: string }) {
  const url = server.url ?? "";
  const { client, tools } = await openMcp({ ...server, url });
  const info = client.getServerVersion();
  await client.close();
  return { service: info?.title ?? info?.name ?? new URL(url).hostname, tools };
}

async function signIn(
  url: string,
  deps: McpDeps,
  interact: Parameters<SetupFn>[0],
  ctx: Parameters<SetupFn>[1],
): Promise<Credential> {
  const flow = mcpSignIn(url, deps.callbackUrl());
  let page: string;
  try {
    page = await ctx.step("mcp-sign-in", () => flow.begin());
  } catch {
    // The server has no sign-in page Rome can use by itself. Many of these
    // give out keys.
    ctx.signal.throwIfAborted();
    return pasteKey(url, interact, ctx);
  }
  const { code, error, iss } = await interact.redirect(page);
  if (error || !code)
    throw new Error(
      error === "access_denied" || !error
        ? "Sign-in was declined."
        : `The server refused the sign-in: ${error}`,
    );
  return ctx.step("mcp-code", () => flow.finish(code, iss));
}

async function pasteKey(
  url: string,
  interact: Parameters<SetupFn>[0],
  ctx: Parameters<SetupFn>[1],
): Promise<Credential> {
  for (let error: string | undefined; ; ) {
    const { key = "" } = await interact.prompt({
      id: "mcp.key",
      instructions:
        "This server does not let Rome open its sign-in page. If it gives out access keys, paste one here.",
      instructionsNeeded: true,
      fields: [{ name: "key", label: "Access key", secret: true }],
      ...(error ? { error } : {}),
    });
    const token = key.trim();
    interact.show({ body: ["Checking the key…"], progress: true });
    try {
      await ctx.step("mcp-key", () => probe({ url, token }));
      return { material: { url, token }, expiresAt: "never" };
    } catch (thrown) {
      ctx.signal.throwIfAborted();
      error =
        thrown instanceof UnauthorizedError
          ? "The server did not accept this key."
          : `The server did not answer. ${reason(thrown)}`;
    }
  }
}

export function mcpDescriptor(deps: McpDeps): ConnectionDescriptor {
  /** By connection, once its server answered in this run of Rome. */
  const listed = new Map<string, ConnectorTool[]>();
  const read = (profile: ProfileRecord) => profileSchema.parse(profile);
  return {
    connectionKind: MCP_KIND,
    label: "MCP server",
    serviceOf: (profile) => read(profile).service,
    grant: "server",
    severalAccounts: true,
    auth: { setup: mcpSetup(deps), renew: renewMcp },
    reviveProfile: (profile) => ({
      displayName: read(profile).name,
      handle: undefined,
      email: undefined,
      avatarUrl: undefined,
    }),
    capabilities: {
      actor: {
        tools: ({ connectionId, profile }) => listed.get(connectionId) ?? read(profile).tools,
        build: ({ material }, { connectionId }) =>
          createMcpActor({ url: material.url ?? "", token: material.token }, (tools) => {
            if (JSON.stringify(listed.get(connectionId)) === JSON.stringify(tools)) return;
            listed.set(connectionId, tools);
            deps.toolsChanged();
          }),
      },
    },
  };
}

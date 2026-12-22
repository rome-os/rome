import { z } from "zod";
import { type HttpCall, httpCallSchema, type HttpResponse, sendHttpCall } from "../http-call.js";
import { promised } from "../promised.js";
import type { Actor, Credential } from "../types.js";

// Under the 65 seconds an action worker waits for main.
const REQUEST_TIMEOUT_MS = 60_000;

/** Where a call goes, or why it may not: GitHub's token goes only to github.com
 *  and its subdomains. */
export function githubEndpoint(
  call: HttpCall,
): { ok: true; url: URL } | { ok: false; error: string } {
  if (!call.path.startsWith("/"))
    return { ok: false, error: `path must begin with "/"; got "${call.path}".` };
  const host = call.host ?? "api.github.com";
  const text = `https://${host}${call.path}`;
  if (!URL.canParse(text)) return { ok: false, error: `"${text}" is not a valid URL.` };
  const url = new URL(text);
  if (url.hostname !== "github.com" && !url.hostname.endsWith(".github.com"))
    return { ok: false, error: `"${url.hostname}" is not a GitHub host.` };
  return { ok: true, url };
}

/** The Actor of both GitHub connections, whose tokens act for the same user. */
export function createGithubActor(credential: Credential): Actor {
  const request = async (call: HttpCall): Promise<HttpResponse> => {
    const endpoint = githubEndpoint(call);
    if (!endpoint.ok) throw new Error(endpoint.error);
    const token = credential.material.accessToken?.trim();
    if (!token) throw new Error("GitHub access token is unavailable.");
    return sendHttpCall(endpoint.url, call, {
      defaults: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "rome-connector",
      },
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
  };
  return {
    operations: () => [
      {
        name: "call",
        description: "Call GitHub's REST or GraphQL API.",
        inputSchema: z.toJSONSchema(httpCallSchema),
      },
    ],
    invoke: ({ operation, input }) =>
      promised(async () => {
        if (operation === "call") return request(httpCallSchema.parse(input));
        throw new Error("Unsupported GitHub operation.");
      }),
  };
}

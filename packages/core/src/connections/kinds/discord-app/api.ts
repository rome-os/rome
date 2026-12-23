// Calls to Discord's REST API as Rome's own bot, for agents and the `discord`
// CLI (api/routes/discord-cli.ts).

import {
  DISCORD_BROKER_METHODS,
  DISCORD_BROKER_VERSION,
  DISCORD_DEFAULT_TIMEOUT_MS,
  DISCORD_MAX_TIMEOUT_MS,
  DISCORD_MIN_TIMEOUT_MS,
  validateDiscordBrokerRequest,
} from "@rome/api-types/discord-broker";
import { Effect } from "effect";
import { z } from "zod";
import { callerOf, defineTool, toolData, toolError } from "../../built-in-tool.js";
import { CredentialRejected } from "../../errors.js";
import { httpCallSchema } from "../../http-call.js";
import { followNothing, type ServiceAdapter } from "../../service-adapter.js";
import type { DiscordAppCloud } from "./worker.js";

const queryValue = z.union([z.string(), z.number(), z.boolean()]);

const call = defineTool({
  name: "call",
  description:
    "Call Discord's REST API v10 as this bot, such as GET /channels/<channel id>/messages with query { limit: 20 }. It reaches only the servers and direct messages the bot is in. Leave the version out of path, and give query parameters in query. An answer that is not 2xx is an error.",
  annotations: { readOnlyHint: false },
  input: httpCallSchema.omit({ host: true }).extend({
    method: z.enum(DISCORD_BROKER_METHODS),
    query: z
      .union([
        z.record(z.string(), z.union([queryValue, z.array(queryValue)])),
        z.array(z.array(z.string()).length(2)),
      ])
      .describe("Parameters by name, where a list repeats one, or [name, value] pairs in order.")
      .optional(),
    timeoutMs: z.number().int().min(DISCORD_MIN_TIMEOUT_MS).max(DISCORD_MAX_TIMEOUT_MS).optional(),
  }),
  rome: { timeoutMs: DISCORD_MAX_TIMEOUT_MS },
  run: Effect.fnUntraced(function* (
    { address, api }: Pick<DiscordAppCloud, "api"> & { address: string },
    input,
  ) {
    // Keeps the path inside Discord's API: this Rome's token also opens the
    // Worker's own routes.
    const request = yield* Effect.try({
      try: () =>
        validateDiscordBrokerRequest({
          version: DISCORD_BROKER_VERSION,
          method: input.method,
          endpoint: input.path,
          query: Array.isArray(input.query)
            ? input.query
            : Object.entries(input.query ?? {}).flatMap(([name, value]) =>
                [value].flat().map((each) => [name, String(each)]),
              ),
          headers: input.headers ?? {},
          body: input.body ?? null,
          timeoutMs: input.timeoutMs ?? DISCORD_DEFAULT_TIMEOUT_MS,
        }),
      catch: (error) => (error as Error).message,
    }).pipe(Effect.catch((invalid) => Effect.succeed({ invalid })));
    if ("invalid" in request)
      return toolError(`Invalid arguments. ${request.invalid}.`, { reason: "invalid_input" });
    return yield* api(address, request).pipe(
      Effect.map((answer) =>
        answer.status >= 200 && answer.status < 300
          ? toolData(answer)
          : {
              ...toolError(
                `Discord answered ${answer.status} for ${request.method} ${request.endpoint}: ${JSON.stringify(answer.data)}`,
              ),
              structuredContent: answer,
            },
      ),
      Effect.catchTags({
        NotSent: ({ message }) =>
          Effect.succeed(toolError(`The call was not sent to Discord: ${message}.`)),
        DiscordAppCredentialRefused: (cause) =>
          Effect.fail(new CredentialRejected({ grant: "bot", cause })),
      }),
    );
  }),
});

const tools = [call];

/** Rome's bot, which acts with this Rome's own token: Discord's service knows
 *  by it which servers and direct messages the bot may reach. */
export const discordAppServiceAdapter = (
  access: Pick<ServiceAdapter, "requestAccess" | "renewAccess" | "revokeAccess">,
  cloud: DiscordAppCloud,
): ServiceAdapter => ({
  ...access,
  tools: () => tools,
  events: () => [],
  createClient: (address) => ({
    callTool: callerOf(tools, { address, api: cloud.api }),
    followEvents: followNothing,
    close: Effect.void,
  }),
});

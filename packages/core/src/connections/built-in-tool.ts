// How a service Rome builds in writes its tools (service-adapter.ts): `defineTool` keeps
// a tool's name, arguments and code in one place.

import { Effect } from "effect";
import { z } from "zod";
import type { ServiceClient, ServiceTool, ToolResult } from "./service-adapter.js";

type Answer = ReturnType<ServiceClient["callTool"]>;

/** Why a tool failed, for code that calls it. */
export interface ToolFailure {
  /** `invalid_input`, or one of `ProviderOperationError`'s. */
  reason: string;
  retryable?: boolean;
}

/** A tool with its code. `Client` is what the adapter holds for a client it created. */
export interface BuiltInTool<Client> extends ServiceTool {
  run(client: Client, args: Record<string, unknown>): Answer;
}

/** `details` is what code reads of the failure, as an app's call does
 *  (app-connections.ts). */
export const toolError = (text: string, details?: ToolFailure): ToolResult => ({
  content: [{ type: "text", text }],
  ...(details ? { structuredContent: details } : {}),
  isError: true,
});

export const toolData = (data: unknown): ToolResult => ({
  content: [],
  structuredContent: data,
});

export function defineTool<Client, Input>({
  input,
  run,
  ...tool
}: Omit<ServiceTool, "inputSchema"> & {
  input: z.ZodType<Input>;
  run(client: Client, input: Input): Answer;
}): BuiltInTool<Client> {
  // What a caller gives: a field with a default may be left out.
  const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(input, { io: "input" });
  return {
    ...tool,
    inputSchema,
    run(client, args) {
      const parsed = input.safeParse(args);
      return parsed.success
        ? run(client, parsed.data)
        : Effect.succeed(
            toolError(`Invalid arguments. ${z.prettifyError(parsed.error)}`, {
              reason: "invalid_input",
            }),
          );
    },
  };
}

/** The `callTool` of a client whose tools run on `client`. */
export const callerOf =
  <Open>(tools: readonly BuiltInTool<Open>[], client: Open): ServiceClient["callTool"] =>
  (name, args) =>
    tools.find((tool) => tool.name === name)?.run(client, args) ??
    Effect.succeed(toolError(`There is no tool "${name}".`));

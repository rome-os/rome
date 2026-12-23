// How a service Rome builds in writes its tools (service.ts): `defineTool` keeps
// a tool's name, arguments and code in one place.

import { Effect } from "effect";
import { z } from "zod";
import type { AccountSession, ServiceTool, ToolResult } from "./service.js";

type Answer = ReturnType<AccountSession["callTool"]>;

/** Why a tool failed, for code that calls it. */
export interface ToolFailure {
  /** `invalid_input`, or one of `ProviderOperationError`'s. */
  reason: string;
  retryable?: boolean;
}

/** A tool with its code. `Session` is what the service holds for an open account. */
export interface BuiltInTool<Session> extends ServiceTool {
  run(session: Session, args: Record<string, unknown>): Answer;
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

export function defineTool<Session, Input>({
  input,
  run,
  ...tool
}: Omit<ServiceTool, "inputSchema"> & {
  input: z.ZodType<Input>;
  run(session: Session, input: Input): Answer;
}): BuiltInTool<Session> {
  // What a caller gives: a field with a default may be left out.
  const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(input, { io: "input" });
  return {
    ...tool,
    inputSchema,
    run(session, args) {
      const parsed = input.safeParse(args);
      return parsed.success
        ? run(session, parsed.data)
        : Effect.succeed(
            toolError(`Invalid arguments. ${z.prettifyError(parsed.error)}`, {
              reason: "invalid_input",
            }),
          );
    },
  };
}

/** The `callTool` of an open account whose tools run on `session`. */
export const callerOf =
  <Session>(tools: readonly BuiltInTool<Session>[], session: Session): AccountSession["callTool"] =>
  (name, args) =>
    tools.find((tool) => tool.name === name)?.run(session, args) ??
    Effect.succeed(toolError(`There is no tool "${name}".`));

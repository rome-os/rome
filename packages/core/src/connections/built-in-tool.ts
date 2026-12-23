// How a service Rome builds in writes its tools (service.ts): `defineTool` keeps
// a tool's name, arguments and code in one place.

import { Effect } from "effect";
import { z } from "zod";
import type { AccountSession, ServiceTool, ToolResult } from "./service.js";

type Answer = ReturnType<AccountSession["callTool"]>;

/** A tool with its code. `Session` is what the service holds for an open account. */
export interface BuiltInTool<Session> extends ServiceTool {
  run(session: Session, args: Record<string, unknown>): Answer;
}

export const toolError = (text: string): ToolResult => ({
  content: [{ type: "text", text }],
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
  return {
    ...tool,
    inputSchema: z.toJSONSchema(input),
    run(session, args) {
      const parsed = input.safeParse(args);
      return parsed.success
        ? run(session, parsed.data)
        : Effect.succeed(toolError(`Invalid arguments. ${z.prettifyError(parsed.error)}`));
    },
  };
}

/** The `callTool` of an open account whose tools run on `session`. */
export const callerOf =
  <Session>(tools: readonly BuiltInTool<Session>[], session: Session): AccountSession["callTool"] =>
  (name, args) =>
    tools.find((tool) => tool.name === name)?.run(session, args) ??
    Effect.succeed(toolError(`There is no tool "${name}".`));

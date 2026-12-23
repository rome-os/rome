// What a service gives Rome for one signed-in account, in the shape of MCP's
// tools: a list, and one call. A service Rome builds in writes each tool with
// `defineTool`, its name, arguments and code in one place.

import { Effect } from "effect";
import { z } from "zod";
import type { CredentialRejected, NoAnswer } from "../errors.js";

/** An MCP tool, with what Rome reads beyond MCP. A server that does not know
 *  Rome leaves every optional field out. */
export interface ConnectorTool {
  /** Unique within its connector, such as `send`. */
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
  /** The permission it needs. Absent, a working connection is enough. */
  permission?: {
    granted(scopes: readonly unknown[]): boolean;
    /** Ends the error when it is missing. */
    detail?: string;
  };
  /** Present, every call needs the guardian's approval of its exact arguments. */
  approval?: {
    /** Ends every error given before the service was called, such as `Nothing was sent.` */
    untouched: string;
    card(
      args: Record<string, unknown>,
      account: string,
    ): { title: string; summary: string; fields?: { label: string; value: string }[] };
  };
  /** Arguments that may carry a secret: no execution record keeps them. */
  secretArgs?: readonly string[];
  /** How long a call may take at most. Absent, {@link CALL_TIMEOUT_MS}. */
  timeoutMs?: number;
}

/** A tool may read before it writes: two 30-second requests. */
export const CALL_TIMEOUT_MS = 65_000;

/** What a call answers: MCP's `CallToolResult`. */
export interface ToolResult {
  content: readonly ({ type: "text"; text: string } | { type: string; [field: string]: unknown })[];
  structuredContent?: unknown;
  isError?: boolean;
}

export const toolError = (text: string): ToolResult => ({
  content: [{ type: "text", text }],
  isError: true,
});

export const toolData = (data: unknown): ToolResult => ({
  content: [],
  structuredContent: data,
});

/** How a call ends without a result. A failure Rome knows did nothing, such as
 *  one before the request left, is a result: {@link toolError}. */
export type CallFailure = CredentialRejected | NoAnswer;

/** A built-in service's tool. `Session` is what its Actor holds for the account. */
export interface ServiceTool<Session> extends ConnectorTool {
  run(session: Session, args: Record<string, unknown>): Effect.Effect<ToolResult, CallFailure>;
}

export function defineTool<Session, Input>({
  input,
  run,
  ...tool
}: Omit<ConnectorTool, "inputSchema"> & {
  input: z.ZodType<Input>;
  run(session: Session, input: Input): Effect.Effect<ToolResult, CallFailure>;
}): ServiceTool<Session> {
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

/** The `callTool` of an Actor that holds `session`. */
export const callerOf =
  <Session>(tools: readonly ServiceTool<Session>[], session: Session) =>
  (name: string, args: Record<string, unknown>): Effect.Effect<ToolResult, CallFailure> =>
    tools.find((tool) => tool.name === name)?.run(session, args) ??
    Effect.succeed(toolError(`There is no tool "${name}".`));

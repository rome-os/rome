// What a service gives Rome for one signed-in account, in the shape of MCP's
// tools: a list, and one call. A built-in service declares it in code, and a
// remote MCP server answers it over the wire. Nothing above this file can tell
// the two apart.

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
  /** How long a call may take at most. Absent, {@link CALL_TIMEOUT_MS}. */
  timeoutMs?: number;
}

/** An event a service can raise, in the shape MCP's events extension lists them. */
export interface ConnectorEventType {
  name: string;
  description: string;
  /** The topic Rome publishes it on, which reminders and routines name. */
  topic: string;
}

/** Something that happened in the account. */
export interface ConnectorEvent {
  /** One of the service's event types. */
  name: string;
  /** The same each time the service tells of it. */
  id: string;
  data: Record<string, unknown>;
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

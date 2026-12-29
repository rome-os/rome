import { isDeepStrictEqual } from "node:util";
import { Ajv2020 } from "ajv/dist/2020.js";
import { Mutex } from "async-mutex";
import { z } from "zod";
import {
  ROME_TOOL_GROUPS,
  type RomeToolGroup,
  type RomeToolResult,
  type RomeTools,
} from "../../../domain/rome-tools.js";

const id = z.string().min(1).max(256);
const invocation = z.strictObject({
  sessionID: id,
  inputID: id,
  messageID: id,
  callID: id,
  name: id,
  input: z.record(z.string(), z.json()),
});
type Call = z.infer<typeof invocation>;

interface Grant {
  sessionID: string;
  inputID: string;
  tools: RomeTools;
  signal: AbortSignal;
  /** Thread-wide. Seed with all past calls before granting a resumed turn. */
  usedIDs: Set<string>;
  /** Read the running turn and tier again at dispatch, not just at discovery. */
  allowed(group: RomeToolGroup, name: string): boolean;
}

function suspended(result: RomeToolResult) {
  // The same waiting cards as toolResultSuspendsTurn, in RomeTools' text envelope.
  return result.content.some((block) => {
    try {
      const value = JSON.parse(block.text);
      return (
        value?.pendingInteraction === true ||
        value?.pendingApproval === true ||
        (value?.showWidget === true && value?.waits === true)
      );
    } catch {
      return false;
    }
  });
}

function denied(): never {
  throw new Error("OpenCode tool call not authorized");
}

export function openCodeToolCatalog({
  tools,
  signal,
  allowed,
}: Pick<Grant, "tools" | "signal" | "allowed">) {
  const catalog = new Map<
    string,
    {
      name: string;
      group: RomeToolGroup;
      validate: (input: unknown) => boolean;
    }
  >();
  const schemas = new Ajv2020({
    ownProperties: true,
    strictSchema: true,
    strictTypes: false,
    addUsedSchema: false,
  });
  const definitions = [];
  for (const group of ROME_TOOL_GROUPS) {
    for (const tool of tools.listTools(group)) {
      if (signal.aborted || !allowed(group, tool.name)) continue;
      const name = "rome_" + group + "_" + tool.name;
      // Match the worker's open command before it claims the thread's idle marker.
      if (
        catalog.size >= 128 ||
        !tool.name ||
        !/^[a-zA-Z0-9_-]{1,64}$/.test(name) ||
        catalog.has(name) ||
        typeof tool.description !== "string" ||
        tool.description.length > 32_768
      )
        denied();
      const input = structuredClone(tool.inputSchema);
      // Rome subagent schemas imply an object. The SDK adds that type on the wire.
      if (input.type === undefined && input.properties) input.type = "object";
      const validate = schemas.compile(input);
      if ("$async" in validate) denied();
      catalog.set(name, { group, name: tool.name, validate });
      definitions.push({ name, description: tool.description, input });
    }
  }
  return { catalog, definitions };
}

/** Parent only. Revoke before handing control to another input, even on failure. */
export function openCodeToolGrant(grant: Grant) {
  const { sessionID, inputID, tools, signal, usedIDs, allowed } = grant;
  const mutex = new Mutex();
  const calls = new Map<string, { call: Call; result: RomeToolResult }>();
  let paused = false;
  let failed = false;
  const { catalog, definitions } = openCodeToolCatalog({ tools, signal, allowed });
  const active = () => !paused && !failed && !signal.aborted;
  async function execute(raw: unknown, stop?: AbortSignal) {
    const parsed = invocation.safeParse(raw);
    if (!parsed.success) denied();
    const call = parsed.data;
    if (call.sessionID !== sessionID || call.inputID !== inputID) denied();
    return mutex.runExclusive(async () => {
      const tool = catalog.get(call.name);
      if (!tool || !active() || !allowed(tool.group, tool.name)) denied();
      const prior = calls.get(call.callID);
      if (prior) {
        if (!isDeepStrictEqual(prior.call, call)) denied();
        return structuredClone(prior.result);
      }
      if (usedIDs.has(call.callID)) denied();
      // The mutex yields even when uncontended. Stop may have won that gap.
      // Do not revoke the lifetime signal of an already dispatched effect.
      if (stop?.aborted)
        return { isError: true, content: [{ type: "text" as const, text: "Turn stopped" }] };
      // Reserve before the first await. A lost reply is not permission to repeat a write.
      usedIDs.add(call.callID);
      try {
        const result: RomeToolResult = tool.validate(call.input)
          ? await tools.callTool(tool.group, tool.name, structuredClone(call.input), {
              toolUseId: call.callID,
            })
          : {
              isError: true,
              content: [{ type: "text", text: "Invalid arguments for " + tool.name }],
            };
        calls.set(call.callID, { call, result: structuredClone(result) });
        paused = suspended(result);
        if (signal.aborted) denied();
        return result;
      } catch {
        failed = true;
        throw new Error("OpenCode tool outcome uncertain");
      }
    });
  }
  return {
    definitions,
    execute,
    canRequest: () => active() && !mutex.isLocked(),
    get paused() {
      return paused;
    },
    get settled() {
      return !failed && !mutex.isLocked();
    },
  };
}

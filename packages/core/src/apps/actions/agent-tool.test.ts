import { describe, expect, it } from "@rstest/core";
import { z } from "zod";
import { approvalOf, callTool, GUARDIAN_TURN, guardianOwnGate } from "./agent-tool-contract.js";
import { agentToolsOf, type GuardianOwnGate, toolError } from "./agent-tool.js";
import { decidesApprovalPerCall } from "./types.js";

interface Deps {
  names: Map<string, string>;
  guardianOwn: GuardianOwnGate;
}

const agentTool = agentToolsOf<Deps>();

const renameThing = agentTool({
  name: "system:rename_thing",
  description: "Rename a thing",
  sideEffects: "write",
  input: z.object({
    thingId: z.string().describe("The thing's id."),
    name: z.string().min(1).describe("Its new name."),
  }),
  approval: ({ thingId, name }, { deps }) => ({
    title: `Rename ${deps.names.get(thingId) ?? thingId}`,
    summary: `It is called ${name} from now on.`,
  }),
  run: async ({ thingId, name }, { deps }) => {
    if (!deps.names.has(thingId)) return toolError(`No thing "${thingId}".`);
    deps.names.set(thingId, name);
    return { thingId, name };
  },
});

const showThing = agentTool({
  name: "system:show_thing",
  description: "Show a thing",
  sideEffects: "read-only",
  input: z.object({ thingId: z.string() }),
  run: async ({ thingId }) => ({ thingId }),
});

// Of the dashboard chats, only the guardian's own is private to them.
const deps = (): Deps => ({
  names: new Map([["t-1", "Old"]]),
  guardianOwn: guardianOwnGate(GUARDIAN_TURN.channelContext!.threadId!),
});

describe("an agent tool's action", () => {
  it("carries the declaration's name, description and side effects", () => {
    const action = renameThing.action(deps());

    expect(action.config).toMatchObject({
      name: "system:rename_thing",
      description: "Rename a thing",
      sideEffects: "write",
      requiresApproval: true,
    });
    expect(action.inputSchema).toMatchObject({
      properties: { thingId: { description: "The thing's id." } },
      required: ["thingId", "name"],
    });
  });

  it("asks for no approval when the tool declares none", () => {
    expect(showThing.action(deps()).config.requiresApproval).toBeUndefined();
  });

  it("has the engine decide each call from its approval", () => {
    expect(decidesApprovalPerCall(renameThing.action(deps()))).toBe(true);
  });

  it("returns what run returns as the agent's data", async () => {
    const d = deps();

    expect(await callTool(renameThing, d, { thingId: "t-1", name: "New" })).toEqual({
      status: "ok",
      data: { thingId: "t-1", name: "New" },
    });
    expect(d.names.get("t-1")).toBe("New");
  });

  it("returns a tool error as an error the agent reads", async () => {
    expect(await callTool(renameThing, deps(), { thingId: "t-9", name: "New" })).toEqual({
      status: "error",
      error: 'No thing "t-9".',
    });
  });

  it("answers an input that does not fit with what is wrong, and does not run", async () => {
    const d = deps();

    const result = await callTool(renameThing, d, { thingId: "t-1", name: "" });

    expect(result).toMatchObject({ status: "error", error: expect.stringContaining("name") });
    expect(d.names.get("t-1")).toBe("Old");
  });

  it("words the approval card from the input and the deps", async () => {
    expect(await approvalOf(renameThing, deps(), { thingId: "t-1", name: "New" })).toEqual({
      kind: "generic",
      title: "Rename Old",
      summary: "It is called New from now on.",
    });
  });

  it("words no card for an input its approval returns nothing for", async () => {
    const renameUnlessSame = agentTool({
      name: "system:rename_thing",
      description: "Rename a thing",
      sideEffects: "write",
      input: z.object({ thingId: z.string(), name: z.string() }),
      approval: ({ thingId, name }, { deps }) =>
        deps.names.get(thingId) === name ? undefined : { title: "Rename", summary: name },
      run: async (input) => input,
    });

    expect(await approvalOf(renameUnlessSame, deps(), { thingId: "t-1", name: "Old" })).toBe(
      undefined,
    );
    expect(await approvalOf(renameUnlessSame, deps(), { thingId: "t-1", name: "New" })).toEqual({
      kind: "generic",
      title: "Rename",
      summary: "New",
    });
  });

  it("words no card for an input that does not fit, which execute answers with an error", async () => {
    expect(await approvalOf(renameThing, deps(), { thingId: "t-1" })).toBe(undefined);
  });

  it("passes on an approval that throws, so the engine does not run the call", async () => {
    const broken = agentTool({
      name: "system:rename_thing",
      description: "Rename a thing",
      sideEffects: "write",
      input: z.object({ thingId: z.string() }),
      approval: () => {
        throw new Error("no such thing");
      },
      run: async (input) => input,
    });

    await expect(approvalOf(broken, deps(), { thingId: "t-1" })).rejects.toThrow("no such thing");
  });
});

describe("a guardian-only agent tool", () => {
  const runs: string[] = [];
  const renameOwnThing = agentTool({
    name: "system:rename_own_thing",
    description: "Rename one of the guardian's things",
    sideEffects: "write",
    guardianOnly: (deps) => deps.guardianOwn,
    input: z.object({ thingId: z.string(), name: z.string() }),
    approval: ({ name }) => ({ title: "Rename", summary: name }),
    run: async (input) => {
      runs.push(input.thingId);
      return input;
    },
  });
  const input = { thingId: "t-1", name: "New" };
  const card = { kind: "generic", title: "Rename", summary: "New" };

  // A turn with more than one person's input acts for no one, as work no
  // person started does: only where no one but the guardian reads it.
  const shared = { channel: "webchat", threadId: "team-chat" };
  it.each([
    ["the guardian's turn", GUARDIAN_TURN],
    ["the guardian's turn in a shared chat", { ...GUARDIAN_TURN, channelContext: shared }],
    ["work no person started, with no chat", {}],
    [
      "a turn for no one in the guardian's private chat",
      { channelContext: GUARDIAN_TURN.channelContext },
    ],
  ] as const)("runs for %s and shows its card", async (_, turn) => {
    runs.length = 0;

    expect(await approvalOf(renameOwnThing, deps(), input, turn)).toEqual(card);
    expect(await callTool(renameOwnThing, deps(), input, turn)).toEqual({
      status: "ok",
      data: input,
    });
    expect(runs).toEqual(["t-1"]);
  });

  it.each([
    [
      "a member",
      { ...GUARDIAN_TURN, actor: { kind: "visitor", accountId: "lin", email: "l@x.test" } },
    ],
    ["someone signed in as no one", { ...GUARDIAN_TURN, actor: { kind: "anonymous" } }],
    ["more than one person, in a shared chat", { channelContext: shared }],
    ["no one, in a connection's thread", { channelContext: { channel: "slack", threadId: "C1" } }],
  ] as const)("refuses a turn for %s, with no card, and runs nothing", async (_, turn) => {
    runs.length = 0;

    expect(await approvalOf(renameOwnThing, deps(), input, turn)).toBeUndefined();
    expect(await callTool(renameOwnThing, deps(), input, turn)).toEqual({
      status: "error",
      error: expect.stringMatching(/^guardian_only:/),
    });
    expect(runs).toEqual([]);
  });
});

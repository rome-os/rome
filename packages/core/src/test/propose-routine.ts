import type { TurnFacts } from "../agent/index.js";
import { romeToolPorts } from "../core/rome-tool-ports.js";
import type { TestRome } from "./kit/index.js";

/** What an agent is told when it proposes a routine on `actionName`, and
 *  whether a card is refused. */
export async function proposeRoutine(
  rome: TestRome,
  actionName: string,
  account?: string,
  args = {},
) {
  const { sessionTools } = romeToolPorts({
    actionRegistry: rome.actionRegistry,
    actionEngine: rome.actionEngine,
  });
  const turn = {
    widgets: "card",
    turnId: () => "turn",
    threadContext: () => undefined,
  } as unknown as TurnFacts;
  const tools = await sessionTools.forTurn(turn, true);
  const { content, isError } = await tools
    .find(({ name }) => name === "propose_routine")!
    .handler({
      sentence: "s",
      name: "n",
      watchLabel: "w",
      thenSummary: "t",
      kind: "manual",
      actionName,
      args,
      ...(account ? { account } : {}),
    });
  return { refused: isError === true, text: String(content[0]!.text) };
}

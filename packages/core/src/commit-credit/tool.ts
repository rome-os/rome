// `commit_credit`: what the agent reads before its first commit in a turn,
// whose name the turn's commits carry and what a pull request says about who
// asked; and, when a member's work would be committed without their name and
// they never said never, how the agent asks them. `ask_commit_credit` shows the
// card that asks, once in each chat, where cards show. Rule:
// docs/adrs/commit-author-follows-who-asked.md.

import type { RomeTool, RomeToolResult, WidgetDrawing } from "../agent/index.js";
import type { ThreadContext } from "../core/types.js";
import { ASK_COMMIT_CREDIT_TOOL, commitCreditCardOutput } from "./card.js";
import type { CommitCreditChoices } from "./choices.js";
import type { CommitAuthor } from "./git-identity.js";
import { TEAM_SETTINGS_PATH } from "./routes.js";

export const COMMIT_CREDIT_TOOL = "commit_credit";

export interface CommitCreditToolDeps {
  /** Who the running turn's commits name. */
  authorOf: () => Promise<CommitAuthor>;
  choices: Pick<CommitCreditChoices, "markAsked" | "declined" | "removed">;
  /** Whether the card asked member `personId` in this chat already, and
   *  remembers that it did: "Not this time" holds for the rest of the chat. */
  askedHere: { has(personId: string): boolean; add(personId: string): void };
  /** People who sent this turn's inputs, not the whole team. */
  participants: () => Promise<string[]>;
  /** A linked login can stand in for a missing display name. */
  loginOf: (personId: string) => Promise<string | null>;
  /** The name Rome knows a person by, or null. */
  nameOf: (personId: string) => Promise<string | null>;
  /** This Rome's own origin, or null. */
  origin: () => string | null;
  widgets: WidgetDrawing;
  threadContext: () => ThreadContext | undefined;
}

const DESCRIPTION =
  "Before your first git commit in a turn, call this. Check again before opening a pull request in case someone joined. It says whose name the turn's commits carry, " +
  "which Rome sets for you, and what to write in a pull request about who asked. " +
  "When a team member's work would be committed without their name, it also says how to ask them first.";

const ASK_DESCRIPTION =
  "Show the person who asked for this work the card that asks whether its commits carry their GitHub name: link their GitHub account, go on without their name this time, or never use their name. " +
  "Call it only when commit_credit says to, before you commit. Their answer comes back as the next turn.";

/** Where the card shows: the agent asks with it before it commits. */
const ASK_FIRST =
  " Before you commit, call ask_commit_credit, which asks them in a card, and wait for their answer. " +
  "If no one can answer now, as in a scheduled run, do not call it: commit as Rome.";

/** How the agent tells the member, where no card shows. */
function askWords(deps: CommitCreditToolDeps): string {
  const origin = deps.origin();
  if (!origin)
    return " Tell them once that they can keep their name off pull requests in Settings → Team.";
  const url = new URL(TEAM_SETTINGS_PATH, origin).toString();
  if (deps.threadContext()?.threadType === "private") {
    return ` This is the first time: tell them once, in a sentence, that commits you make for them are signed by Rome until they connect their GitHub account at ${url}.`;
  }
  return " This is the first time: tell them once, in a sentence, that commits you make for them are signed by Rome until they connect their GitHub account in Rome, under Settings → Team. Post no link: this chat is not theirs alone.";
}

const ROME_IS_AUTHOR = "Leave out a Co-Authored-By line for Rome OS: Rome is the author.";

const ASSIGN =
  "Do not request them as a reviewer. If GitHub refuses the assignee, open the pull request without one.";

function textResult(text: string): RomeToolResult {
  return { content: [{ type: "text", text }] };
}

export function commitCreditTools(deps: CommitCreditToolDeps): RomeTool[] {
  const tools: RomeTool[] = [
    {
      name: COMMIT_CREDIT_TOOL,
      description: DESCRIPTION,
      inputSchema: { type: "object", properties: {} },
      handler: async () => textResult(await answer(await deps.authorOf(), deps)),
    },
  ];
  if (deps.widgets !== "card") return tools;
  tools.push({
    name: ASK_COMMIT_CREDIT_TOOL,
    description: ASK_DESCRIPTION,
    // The turn waits on the card.
    endsTurn: true,
    inputSchema: { type: "object", properties: {} },
    handler: async () => {
      const author = await deps.authorOf();
      // The turn's author is read when it starts: the member may have
      // linked or said never since.
      if (
        !asksFirst(author, deps) ||
        (await deps.choices.declined(author.personId)) ||
        (await deps.loginOf(author.personId))
      ) {
        return textResult(`No card is needed. ${await answer(author, deps)}`);
      }
      // Asked once in each chat, whatever they answer.
      if (deps.askedHere.has(author.personId)) {
        return textResult(`They were asked in this chat. ${await answer(author, deps)}`);
      }
      deps.askedHere.add(author.personId);
      const removed = await deps.choices.removed(author.personId);
      return textResult(commitCreditCardOutput(author.personId, removed));
    },
  });
  return tools;
}

/** Whether the card asks `author` before the commit: an undecided member,
 *  where cards show and GitHub can call back. */
function asksFirst(
  author: CommitAuthor,
  deps: CommitCreditToolDeps,
): author is Extract<CommitAuthor, { kind: "rome" }> & { personId: string } {
  return (
    deps.widgets === "card" &&
    deps.origin() !== null &&
    author.kind === "rome" &&
    author.why === "undecided" &&
    !!author.personId
  );
}

/** Dashboard chat labels can be login emails. Never ask the model to guess a name. */
function publicName(name: string | null): string | null {
  const value = name?.trim();
  return value && !/[@\r\n]/.test(value) ? value : null;
}

async function answer(author: CommitAuthor, deps: CommitCreditToolDeps): Promise<string> {
  // Someone may have opted out, or removed the account this turn names, since it started.
  if (
    (author.kind !== "guardian" &&
      author.personId &&
      (await deps.choices.declined(author.personId))) ||
    (author.kind === "person" && (await deps.loginOf(author.personId)) !== author.login)
  ) {
    return 'In a pull request, write only "Requested through Rome." Do not name or assign anyone.';
  }
  switch (author.kind) {
    case "guardian":
      return "Commits in this turn carry this Rome's own git identity. Write nothing about who asked in a pull request.";
    case "person":
      return `Commits in this turn name @${author.login} as author, with Rome as committer. In a pull request you open for this work, write "Requested by @${author.login} through Rome." in its description and assign them (\`gh pr create --assignee ${author.login}\`). ${ASSIGN}`;
    case "rome": {
      if (author.why === "several_people") {
        // Filter by person before reading names. Never show the agent a
        // list of who opted out or ask it to match chat aliases.
        const names: string[] = [];
        for (const id of new Set(await deps.participants())) {
          if (await deps.choices.declined(id)) continue;
          const name = publicName(await deps.nameOf(id)) ?? publicName(await deps.loginOf(id));
          if (name) names.push(name);
        }
        const line = names.length
          ? `Requested by ${names.join(", ")} through Rome.`
          : "Requested through Rome.";
        return `Commits in this turn name Rome as author: the turn holds several people's messages. ${ROME_IS_AUTHOR} In a pull request, write only ${JSON.stringify(line)} for attribution. Do not add any other names.`;
      }
      const undecided = author.why === "undecided" && author.personId;
      const name = undecided ? publicName(await deps.nameOf(undecided)) : null;
      const line = name ? `Requested by ${name} through Rome.` : "Requested through Rome.";
      const base = `Commits in this turn name Rome as author. ${ROME_IS_AUTHOR} In a pull request, write only ${JSON.stringify(line)} for attribution. Do not infer names from the chat.`;
      if (!undecided) return base;
      // Where the card asks, it asks in each chat until they link or say never.
      if (asksFirst(author, deps)) {
        return deps.askedHere.has(undecided) || (await deps.loginOf(undecided))
          ? base
          : base + ASK_FIRST;
      }
      const asked = await deps.choices.markAsked(undecided);
      return asked ? base : base + askWords(deps);
    }
  }
}

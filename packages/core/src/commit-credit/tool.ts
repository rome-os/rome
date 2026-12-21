// `commit_credit`: what the agent reads before its first commit in a turn,
// whose name the turn's commits carry and what a pull request says about who
// asked; and, the first time a member's work is committed without their name,
// how the agent shows them where to add it. Rule:
// docs/adrs/commit-author-follows-who-asked.md.

import type { RomeTool, WidgetDrawing } from "../agent/index.js";
import type { ThreadContext } from "../core/types.js";
import type { CommitCreditChoices } from "./choices.js";
import type { CommitAuthor } from "./git-identity.js";
import { TEAM_SETTINGS_PATH } from "./routes.js";

export const COMMIT_CREDIT_TOOL = "commit_credit";

export interface CommitCreditToolDeps {
  /** Who the running turn's commits name. */
  authorOf: () => Promise<CommitAuthor>;
  choices: Pick<CommitCreditChoices, "markAsked" | "declined">;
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
  "The first time a team member's work is committed without their name, it also says how to show them where to add it.";

/** The card that shows a member where to put their name on commits. */
function askCard(url: string | null) {
  const components: Record<string, unknown>[] = [
    { id: "root", component: "Column", children: ["title", "note", ...(url ? ["open"] : [])] },
    {
      id: "title",
      component: "Text",
      text: "Put your GitHub name on these commits?",
      variant: "h4",
    },
    {
      id: "note",
      component: "Text",
      text: "Commits Rome makes for you are signed by Rome until you connect your GitHub account in Settings → Team. Rome only reads which account is yours.",
      variant: "body",
    },
  ];
  if (url) {
    components.push(
      { id: "open", component: "Row", href: url, children: ["open-text"] },
      { id: "open-text", component: "Text", text: "Open Settings → Team" },
    );
  }
  return {
    ui: { components },
    text: `Commits Rome makes for you are signed by Rome until you connect your GitHub account in Settings → Team${url ? `: ${url}` : ""}.`,
  };
}

/** How the agent asks the member, where the turn is. */
function askWords(deps: CommitCreditToolDeps): string {
  const origin = deps.origin();
  if (!origin)
    return " Tell them once that they can keep their name off pull requests in Settings → Team.";
  const url = new URL(TEAM_SETTINGS_PATH, origin).toString();
  if (deps.widgets === "card") {
    const card = askCard(url.startsWith("https://") ? url : null);
    return ` This is the first time: show them this card once with show_card, as it is: ${JSON.stringify(card)}`;
  }
  if (deps.threadContext()?.threadType === "private") {
    return ` This is the first time: tell them once, in a sentence, that commits you make for them are signed by Rome until they connect their GitHub account at ${url}.`;
  }
  return " This is the first time: tell them once, in a sentence, that commits you make for them are signed by Rome until they connect their GitHub account in Rome, under Settings → Team. Post no link: this chat is not theirs alone.";
}

const ROME_IS_AUTHOR = "Leave out a Co-Authored-By line for Rome OS: Rome is the author.";

const ASSIGN =
  "Do not request them as a reviewer. If GitHub refuses the assignee, open the pull request without one.";

export function commitCreditTools(deps: CommitCreditToolDeps): RomeTool[] {
  return [
    {
      name: COMMIT_CREDIT_TOOL,
      description: DESCRIPTION,
      inputSchema: { type: "object", properties: {} },
      handler: async () => {
        const author = await deps.authorOf();
        const text = await answer(author, deps);
        return { content: [{ type: "text", text }] };
      },
    },
  ];
}

/** Dashboard chat labels can be login emails. Never ask the model to guess a name. */
function publicName(name: string | null): string | null {
  const value = name?.trim();
  return value && !/[@\r\n]/.test(value) ? value : null;
}

async function answer(author: CommitAuthor, deps: CommitCreditToolDeps): Promise<string> {
  // Someone may have opted out since this turn started.
  if (
    author.kind !== "guardian" &&
    author.personId &&
    (await deps.choices.declined(author.personId))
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
      const asked = await deps.choices.markAsked(undecided);
      return asked ? base : base + askWords(deps);
    }
  }
}

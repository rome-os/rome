// The card that asks a member, before a commit of their work, whether it
// carries their GitHub name: Link GitHub opens the page Settings → Team opens,
// and Rome answers the card once the member is back from it, so the agent goes
// on by itself. Not this time signs this work as Rome; Never says their name
// never goes on commits, so Rome stops asking. A member who took their account
// away is asked again, and the card says so. Rule:
// docs/adrs/commit-author-follows-who-asked.md.

import type { WidgetUi } from "@rome-os/app-runtime";

export const COMMIT_CREDIT_CARD_ID = "commit-credit-card";

/** The tool that shows the card, the only one that may. */
export const ASK_COMMIT_CREDIT_TOOL = "ask_commit_credit";

/** What a press on the card comes to, for the widget route. */
export type CommitCreditCardStart =
  | { url: string }
  | { linked: true }
  | { error: string; status: 403 | 409 | 502 };

/** What the card's events read. Only the member the card asks answers it. */
export interface CommitCreditCardPort {
  /** The member whose own browser pressed the card, or null. */
  presser(): Promise<string | null>;
  /** GitHub's page, through Rome Cloud, for member `personId`, and remembers
   *  that the card in `widgetId` waits on it. */
  start(personId: string, widgetId: string): Promise<CommitCreditCardStart>;
  /** Settings → Team on this Rome's own address, for a press from a phone
   *  app, and remembers that the card in `widgetId` waits on the link made
   *  there. Null when this Rome has no address another browser can open. */
  settings(personId: string, widgetId: string): string | null;
  /** Whether member `personId` has shown their account. */
  linked(personId: string): Promise<boolean>;
  /** Records that member `personId` said their name never goes on commits. */
  decline(personId: string): Promise<void>;
}

/** The answers the agent reads when the turn after the card starts. */
export const LINKED_ANSWER = { github: "linked" } as const;
export const NOT_THIS_TIME_ANSWER = { github: "not_this_time" } as const;
export const NEVER_ANSWER = { github: "never" } as const;

/** Whether the card asks a member who took their GitHub account away. */
function removedIn(props: unknown): boolean {
  return (props as { removed?: unknown } | null | undefined)?.removed === true;
}

/** The card described as data, from the props core stored with it. Core
 *  builds it, so no tool can supply one. */
export function commitCreditCardUi(props?: unknown): WidgetUi {
  const removed = removedIn(props);
  return {
    components: [
      { id: "root", component: "Column", children: ["title", "note", "actions"] },
      {
        id: "title",
        component: "Text",
        text: removed
          ? "You removed your GitHub account. How should this work's commits be signed?"
          : "Put your GitHub name on this work?",
        variant: "h4",
      },
      {
        id: "note",
        component: "Text",
        text: "Commits Rome makes for you carry your name once you link your GitHub account; Rome only reads which account is yours. Not this time asks again next time. Never stops asking until you change it in Settings → Team.",
        variant: "caption",
      },
      {
        id: "actions",
        component: "Row",
        children: ["never", "dismiss", "connect"],
        justify: "end",
      },
      {
        id: "dismiss",
        component: "Button",
        child: "dismiss-label",
        variant: "borderless",
        action: { event: { name: "dismiss", context: {} } },
      },
      { id: "dismiss-label", component: "Text", text: "Not this time" },
      {
        id: "never",
        component: "Button",
        child: "never-label",
        variant: "borderless",
        action: { event: { name: "never", context: {} } },
      },
      { id: "never-label", component: "Text", text: "Never use my name" },
      {
        id: "connect",
        component: "Button",
        child: "connect-label",
        variant: "primary",
        action: { event: { name: "connect", context: {} } },
      },
      {
        id: "connect-label",
        component: "Text",
        text: removed ? "Link GitHub again" : "Link GitHub",
      },
    ],
  };
}

/** The tool result that parks the turn on the card that asks member
 *  `personId`, who `removed` their GitHub account or never chose. */
export function commitCreditCardOutput(personId: string, removed: boolean): string {
  return JSON.stringify({
    pendingInteraction: true,
    appId: "core",
    render: {
      kind: "inline",
      componentId: COMMIT_CREDIT_CARD_ID,
      props: removed ? { personId, removed: true } : { personId },
      builtin: true,
    },
    message:
      "The card has been shown. Their answer arrives as the next turn's prompt: do not call any further tools or send another message until then. " +
      `${JSON.stringify(LINKED_ANSWER)}: call commit_credit again, then commit. ` +
      `${JSON.stringify(NOT_THIS_TIME_ANSWER)} or ${JSON.stringify(NEVER_ANSWER)}: commit now; Rome is the author.`,
  });
}

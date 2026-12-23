// Read-only views of a stored chat transcript, in the shapes Concierge's task
// events hand the model. Cards are not on a message's body until widgets land,
// so a task chat's open question is read off its rows.

import { COMMIT_CREDIT_CARD_ID } from "../commit-credit/card.js";
import { CONNECT_CARD_ID } from "../connections/connect-card.js";
import { connectCardLabel, isOAuthProvider } from "../connections/oauth/oauth-providers.js";

interface StoredRow {
  id?: string;
  role: string;
  content: string;
}

interface StoredPart {
  type?: unknown;
  appId?: unknown;
  render?: { builtin?: unknown; componentId?: unknown; props?: unknown; bind?: unknown };
}

/**
 * The toolkit the Connector's own connect card (`connector:connector_connect`)
 * connects, read from the path its card binds, or null for any other card.
 */
function connectorToolkit(part: StoredPart): string | null {
  if (part.appId !== "connector") return null;
  const card = (part.render?.bind as Record<string, unknown> | undefined)?.["/card"];
  const match = typeof card === "string" ? /^connect-card\/([\w.-]+)$/.exec(card) : null;
  return match ? match[1] : null;
}

function parts(content: string): StoredPart[] {
  try {
    const parsed: unknown = JSON.parse(content);
    return Array.isArray(parsed) ? (parsed as StoredPart[]) : [];
  } catch {
    return [];
  }
}

export interface OpenQuestion {
  /** The message that holds the card: the id `card_forward` takes. */
  messageId: string;
  /** Its questions in one line, each with its options, or what a connect card connects. */
  line: string;
  /** A question card, or a connect card (`connect_service`'s). */
  kind: "question" | "connect";
}

/** What a connect card's props connect, by name, or null when they name nothing. */
function connectLine(props: unknown): string | null {
  const { kind, label } = (props ?? {}) as { kind?: unknown; label?: unknown };
  if (typeof kind !== "string" || !kind) return null;
  const name =
    typeof label === "string" && label
      ? label
      : isOAuthProvider(kind)
        ? connectCardLabel(kind)
        : kind;
  return `Connect ${name} (kind ${kind})`;
}

/**
 * A card in these rows the guardian answers, a question card or a connect
 * card, as one line with the message that holds it, or null when there is none.
 */
export function openQuestion(rows: StoredRow[]): OpenQuestion | null {
  for (const row of rows) {
    if (row.role !== "assistant" || !row.id) continue;
    for (const part of parts(row.content)) {
      if (part.type !== "pending_interaction") continue;
      const toolkit = connectorToolkit(part);
      if (toolkit) {
        return {
          messageId: row.id,
          line: `Connect ${toolkit} (connector toolkit)`,
          kind: "connect",
        };
      }
      if (part.render?.builtin !== true) continue;
      if (part.render.componentId === CONNECT_CARD_ID) {
        const line = connectLine(part.render.props);
        if (line) return { messageId: row.id, line, kind: "connect" };
        continue;
      }
      if (part.render.componentId === COMMIT_CREDIT_CARD_ID) {
        const removed = (part.render.props as { removed?: unknown } | undefined)?.removed === true;
        return {
          messageId: row.id,
          line: removed
            ? "The requester removed their GitHub account: how should this work's commits be signed? (Link GitHub again | Not this time | Never use my name)"
            : "Put the requester's GitHub name on this work's commits? (Link GitHub | Not this time | Never use my name)",
          kind: "connect",
        };
      }
      if (part.render.componentId !== "question-card") continue;
      const questions = (part.render.props as { questions?: unknown } | undefined)?.questions;
      const asked = (Array.isArray(questions) ? questions : []).flatMap((q) => {
        const { question, options } = (q ?? {}) as { question?: unknown; options?: unknown };
        if (typeof question !== "string") return [];
        const choices = Array.isArray(options)
          ? options.filter((option): option is string => typeof option === "string")
          : [];
        return [choices.length ? `${question} (options: ${choices.join(" | ")})` : question];
      });
      if (asked.length) return { messageId: row.id, line: asked.join(" · "), kind: "question" };
    }
  }
  return null;
}

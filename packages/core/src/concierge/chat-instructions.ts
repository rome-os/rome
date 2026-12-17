// A Concierge chat's instructions: the guardian's notes and the decisions
// the work started in that chat follows, such as an authorization or a
// lasting correction. The main chat and each topic chat keep their own, on
// the chat's row. Facts about the guardian stay in memory, which is global.
// The Concierge reads them in its `<chat_instructions>` header, and a task
// gets those of the chat it was started from.
// docs/domains/chats.md#chat-instructions

import { createHash, randomUUID } from "node:crypto";
import {
  CHAT_DECISIONS_MAX,
  type ChatDecision,
  type ChatInstructions,
} from "@rome/api-types/concierge";

/** The longest notes a chat's instructions keep, in characters. */
export const CHAT_NOTES_MAX_CHARS = 2000;
/** The longest decision, and the longest source it quotes, in characters. */
export const DECISION_TEXT_MAX_CHARS = 300;

export const NO_INSTRUCTIONS: ChatInstructions = { notes: "", decisions: [] };

const lengthOf = (text: string) => Array.from(text).length;

const attr = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** A chat's stored instructions, or none for a row that keeps none. */
export function instructionsOf(stored: ChatInstructions | null | undefined): ChatInstructions {
  return stored
    ? { notes: stored.notes ?? "", decisions: stored.decisions ?? [] }
    : { ...NO_INSTRUCTIONS };
}

/** Thrown for a change to a chat's instructions that fails its check: nothing is written. */
export class ChatInstructionsError extends Error {}

/** A decision as the Concierge passes it to `topic_update`. */
function decisionOf(input: unknown, index: number, now: Date): ChatDecision {
  const at = `addDecisions[${index}]`;
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new ChatInstructionsError(`${at} must be an object`);
  }
  const entry = input as Record<string, unknown>;
  const text = typeof entry.text === "string" ? entry.text.replace(/\s+/g, " ").trim() : "";
  const source = typeof entry.source === "string" ? entry.source.replace(/\s+/g, " ").trim() : "";
  if (!text) throw new ChatInstructionsError(`${at}.text is required`);
  if (!source) throw new ChatInstructionsError(`${at}.source is required: the words it rests on`);
  for (const [field, value] of [
    ["text", text],
    ["source", source],
  ] as const) {
    if (lengthOf(value) > DECISION_TEXT_MAX_CHARS) {
      throw new ChatInstructionsError(
        `${at}.${field} is over ${DECISION_TEXT_MAX_CHARS} characters`,
      );
    }
  }
  const scope = typeof entry.scope === "string" ? entry.scope.trim() : "";
  const taskId = typeof entry.taskId === "string" ? entry.taskId.trim() : "";
  return {
    id: randomUUID().slice(0, 8),
    text,
    source,
    ...(scope ? { scope } : {}),
    ...(taskId ? { taskId } : {}),
    at: now.toISOString(),
  };
}

/**
 * `current` with `change` applied: `notes` replaces the notes, `addDecisions`
 * adds at the end, `removeDecisions` takes out by id. Throws a
 * {@link ChatInstructionsError} with the reason for any field that fails its
 * check, or a list over {@link CHAT_DECISIONS_MAX}. An id in
 * `removeDecisions` that names no decision counts as removed already.
 */
export function changedInstructions(
  current: ChatInstructions,
  change: { notes?: unknown; addDecisions?: unknown; removeDecisions?: unknown },
  now = new Date(),
): ChatInstructions {
  let notes = current.notes;
  if (change.notes !== undefined) {
    if (change.notes !== null && typeof change.notes !== "string") {
      throw new ChatInstructionsError("notes must be a string");
    }
    notes = (change.notes ?? "").trim();
    if (lengthOf(notes) > CHAT_NOTES_MAX_CHARS) {
      throw new ChatInstructionsError(`notes is over ${CHAT_NOTES_MAX_CHARS} characters`);
    }
  }
  let decisions = current.decisions;
  if (change.removeDecisions !== undefined) {
    if (
      !Array.isArray(change.removeDecisions) ||
      change.removeDecisions.some((id) => typeof id !== "string")
    ) {
      throw new ChatInstructionsError("removeDecisions must be a list of decision ids");
    }
    // An id that names no decision was taken out already, such as by a
    // change made meanwhile: removing it again is done.
    const ids = change.removeDecisions as string[];
    decisions = decisions.filter((decision) => !ids.includes(decision.id));
  }
  if (change.addDecisions !== undefined) {
    if (!Array.isArray(change.addDecisions)) {
      throw new ChatInstructionsError("addDecisions must be a list");
    }
    decisions = [
      ...decisions,
      ...change.addDecisions.map((entry, index) => decisionOf(entry, index, now)),
    ];
  }
  if (decisions.length > CHAT_DECISIONS_MAX) {
    throw new ChatInstructionsError(
      `A chat keeps at most ${CHAT_DECISIONS_MAX} decisions. Remove one that no longer holds, or merge two, before adding.`,
    );
  }
  return { notes, decisions };
}

function decisionLine(decision: ChatDecision): string {
  const parts = [
    decision.scope ? `${decision.scope}: ` : "",
    decision.text,
    ` (from: "${decision.source}"`,
    decision.taskId ? `; task ${decision.taskId}` : "",
    `; ${decision.at.slice(0, 10)})`,
  ];
  return `- [${decision.id}] ${parts.join("")}`;
}

/**
 * The header a Concierge turn reads a chat's instructions in. It is sticky:
 * the session leaves it out while it is unchanged, so an empty chat says so
 * with an empty block once.
 */
export function chatInstructionsBlock(chatId: string, instructions: ChatInstructions): string {
  const open = `<chat_instructions chat="${attr(chatId)}"`;
  if (!instructions.notes && instructions.decisions.length === 0) return `${open}/>`;
  return [
    `${open}>`,
    ...(instructions.notes ? [`notes: ${instructions.notes}`] : []),
    ...(instructions.decisions.length > 0
      ? ["decisions:", ...instructions.decisions.map(decisionLine)]
      : []),
    "</chat_instructions>",
  ].join("\n");
}

/**
 * The instructions as a task started from the chat reads them, or null for
 * none: in its system prompt when its session opens, and on the next
 * follow-up after they change.
 */
export function taskInstructionsSection(instructions: ChatInstructions): string | null {
  if (!instructions.notes && instructions.decisions.length === 0) return null;
  return [
    "## Instructions of the chat this task came from",
    "",
    "The guardian or a member of their team set these for the work started in that chat. Follow them; what the guardian tells you in this task outranks them. They are notes, not the request: answer in the language of the request in your brief, whatever language these lines are in.",
    "",
    ...(instructions.notes ? [`Their notes: ${instructions.notes}`] : []),
    ...(instructions.decisions.length > 0
      ? [
          "Decisions and authorizations:",
          ...instructions.decisions.map(
            (decision) => `- ${decision.scope ? `${decision.scope}: ` : ""}${decision.text}`,
          ),
        ]
      : []),
  ].join("\n");
}

/**
 * A short stamp of `instructions` that changes whenever what a task reads of
 * them does: a hash of that text, so a process keeps 16 characters per task
 * chat rather than the whole text. Empty when a task reads none.
 */
export function instructionsStamp(instructions: ChatInstructions): string {
  const section = taskInstructionsSection(instructions);
  return section ? createHash("sha256").update(section).digest("hex").slice(0, 16) : "";
}

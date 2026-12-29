import type { TranscriptPart } from "./chat.js";

// Core stores parts it did not build without validating them: a client's user
// turn posts its own, and an app's `channels.send` to webchat writes assistant
// parts as given. So a part must be of a known kind and carry the fields that
// kind requires, or it is dropped rather than breaking the whole transcript.
// Keyed by every TranscriptPart kind, so a new kind or a renamed field fails to
// compile here. A new kind also needs an entry in
// tests/fixtures/transcript-parts.json, which every client's tests draw.
const REQUIRED_FIELDS = {
  text: { content: "string" },
  turn_recap: { turnId: "string", content: "string" },
  approval_card: {
    approvalId: "string",
    actionName: "string",
    preview: "object",
    status: "string",
  },
  routine_draft_card: { toolUseId: "string", draft: "object" },
  pending_interaction: { toolUseId: "string", appId: "string", render: "object" },
  widget: { toolUseId: "string", appId: "string", text: "string" },
  interaction_result: { toolUseId: "string" },
  error: { error: "string" },
  quota_switch: { from: "string", to: "string", model: "string" },
  provider_failure: {
    provider: "string",
    reason: "string",
    alternatives: "object",
    chatId: "string",
  },
  provider_outage: {
    outageId: "string",
    provider: "string",
    reason: "string",
    chatIds: "object",
  },
  voice_call: { seconds: "number" },
  status_line: { text: "object" },
  task_chat: { chatId: "string", title: "string" },
  connect_card: { service: "string", label: "string", connect: "object" },
  reply_to: { messageId: "string", author: "string", text: "string" },
  comment: { quotes: "object", note: "string" },
} satisfies {
  [K in TranscriptPart["type"]]: Partial<
    Record<
      Exclude<keyof Extract<TranscriptPart, { type: K }>, "type">,
      "string" | "number" | "object"
    >
  >;
};

/** Every kind of part a transcript holds. */
export const TRANSCRIPT_PART_TYPES = Object.keys(REQUIRED_FIELDS) as TranscriptPart["type"][];

/**
 * The part `part` as clients draw it: itself, one with a normalized field, or
 * none when it is not well formed. The server counts unread replies by it too,
 * so a part no client draws is no reply.
 */
export function wellFormedParts(part: unknown): TranscriptPart[] {
  if (!part || typeof part !== "object") return [];
  const p = part as Record<string, unknown>;
  if (typeof p.type !== "string" || !Object.hasOwn(REQUIRED_FIELDS, p.type)) return [];
  const required: Record<string, string> = REQUIRED_FIELDS[p.type as TranscriptPart["type"]];
  for (const [field, kind] of Object.entries(required)) {
    const value = p[field];
    if (kind === "object" ? !value || typeof value !== "object" : typeof value !== kind) return [];
  }
  // A widget is one of the app's components or a card described as data.
  if (
    p.type === "widget" &&
    typeof p.componentId !== "string" &&
    (!p.ui || typeof p.ui !== "object")
  ) {
    return [];
  }
  if (p.type === "status_line") {
    // English is the one every client falls back to.
    const { en } = p.text as { en?: unknown };
    if (typeof en !== "string" || !en.trim()) return [];
  }
  if (p.type === "interaction_result" && (!p.output || typeof p.output !== "object")) {
    // Core resolves the interaction whatever `output` holds, and counts only an
    // object with `dismissed: true` as a dismissal; keep that reading.
    return [{ type: "interaction_result", toolUseId: p.toolUseId as string, output: {} }];
  }
  return [part as TranscriptPart];
}

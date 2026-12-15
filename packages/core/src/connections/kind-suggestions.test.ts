import { describe, expect, it } from "@rstest/core";
import {
  connectionIntroSchema,
  connectionSuggestionSchema,
  type SuggestionText,
} from "@rome/api-types/connection-suggestions";
import { KIND_SUGGESTIONS, type KindSuggestions } from "./kind-suggestions.js";

/**
 * What each example rests on: something Rome does today. An example with no
 * entry here fails, so a new one names its ground before it ships.
 */
const BASIS: Record<string, string> = {
  // Gmail's card
  // Gmail's card, in its note
  "only my boss's emails": "core:concierge_following_configure vipSenders, and preference",
  "Any important email today?": "a task reads the inbox with core:gmail_read",
  // Gmail's intro
  "Find the contract Alex emailed me last month": "a task searches with core:gmail_read",
  // GitHub
  "What's the status of rome-os/rome#3384?": "the Concierge reads it live with gh (rome#3376)",
  "Every morning at 9, sum up my PRs and issues": "chat_start with a schedule; the task runs gh",
  "This PR's CI failed, take a look: <link>": "a task reads the run with gh run view --log",
  // Telegram bot
  "Message your bot @{handle} in Telegram: that's talking to Rome":
    "the bot's chats are answered by the main agent",
  "In Telegram: remind me to pay rent tomorrow at 9":
    "a routine sends it back with system:send_message on telegram",
  // WhatsApp, LinkedIn
  "Who messaged me on WhatsApp today?": "system:fetch_channel_history",
  "Sum up my recent WhatsApp chat with Alex": "system:fetch_channel_history",
  "Who messaged me on LinkedIn lately?": "system:fetch_channel_history",
  "Sum up my LinkedIn conversation with Alex": "system:fetch_channel_history",
  // Feishu
  "Message the bot in Feishu: that's talking to Rome": "the bot's chats are answered",
  "Add the bot to a group and @ it with a question": "Feishu's chat rules answer a mention",
  // Discord, Slack: the Concierge answers there once connected
  "@Rome or DM it in Discord: that's talking to Rome": "startsWithConcierge",
  "Sum up what #general talked about today": "reads a channel the bot can see",
  "@Rome or DM it in Slack": "startsWithConcierge",
  "Add Rome to #channel and have it sum up today's talk":
    "conversations.history on a channel the app is in",
  // Agents
  "Tell my Dot …": "system:send_message on the agents channel",
  "Show me their talks with Rome on the Assistants page": "the dashboard's Assistants page",
};

const entries = Object.entries(KIND_SUGGESTIONS as Record<string, KindSuggestions>);

/** Every piece of text a declaration shows the guardian. */
function textsOf(declared: KindSuggestions): SuggestionText[] {
  const { suggestion, intro } = declared;
  return [
    ...(suggestion
      ? [
          suggestion.title,
          suggestion.note,
          ...(suggestion.follow?.choices ?? []).map((choice) => choice.label),
        ]
      : []),
    ...(intro ? [...(intro.lead ? [intro.lead] : []), ...intro.examples] : []),
  ];
}

describe("what each kind declares", () => {
  it("fits the schema a device's report is checked with too", () => {
    for (const [kind, declared] of entries) {
      if (declared.suggestion) {
        const parsed = connectionSuggestionSchema.safeParse(declared.suggestion);
        expect({ kind, ok: parsed.success }).toEqual({ kind, ok: true });
      }
      if (declared.intro) {
        const parsed = connectionIntroSchema.safeParse(declared.intro);
        expect({ kind, ok: parsed.success }).toEqual({ kind, ok: true });
      }
    }
  });

  it("says everything in English and Simplified Chinese", () => {
    for (const [kind, declared] of entries) {
      for (const text of textsOf(declared)) {
        expect({ kind, languages: Object.keys(text).sort() }).toEqual({
          kind,
          languages: ["en", "zh-CN"],
        });
      }
    }
  });

  it("names, for every example, what Rome does today that it rests on", () => {
    const examples = new Set(
      entries.flatMap(([, declared]) =>
        [
          ...(declared.intro?.examples ?? []).map((example) => example.en as string),
          // A card lists none of its own: its note may quote one.
          ...[...(declared.suggestion?.note.en ?? "").matchAll(/"([^"]+)"/g)].map(
            (match) => match[1] as string,
          ),
        ],
      ),
    );
    expect([...examples].filter((example) => !BASIS[example])).toEqual([]);
    // No basis outlives its example.
    expect(Object.keys(BASIS).filter((example) => !examples.has(example))).toEqual([]);
  });

  it("suggests a card only for Gmail this phase; the rest send an intro", () => {
    expect(entries.filter(([, d]) => d.suggestion).map(([kind]) => kind)).toEqual(["google"]);
    expect(
      entries
        .filter(([, d]) => d.intro)
        .map(([kind]) => kind)
        .sort(),
    ).toEqual([
      "agents",
      "discord_app",
      "feishu",
      "github",
      "github_app",
      "google",
      "linkedin",
      "slack_app",
      "telegram",
      "whatsapp",
    ]);
  });
});

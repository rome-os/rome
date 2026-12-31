import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ChatId } from "@rome-os/app-runtime";
import { describe, expect, it } from "@rstest/core";
import { Effect } from "effect";
import { fakeKit, heldAccount } from "../test-fixtures.js";
import { type MessagingAdapter, messagingAdapter } from "./adapter.js";

const base = {
  receive: () => Effect.never,
  send: (chatId: ChatId) => Effect.succeed({ messageId: "sent", chatId }),
};
const typing = { show: () => Effect.void };

// `pnpm typecheck` checks these: an expected error that is not one fails it.
describe("messagingAdapter", () => {
  it("compiles when the client has exactly the features named", () => {
    const adapter = messagingAdapter({
      whose: "rome",
      chatRules: { offers: [] },
      features: ["typing"],
      createClient: () => ({ ...base, typing }),
    });
    const client = adapter.createClient(
      heldAccount({ material: {}, expiresAt: "never" }),
      fakeKit().kit,
    );
    expect(client.typing).toBe(typing);
  });

  it("does not compile when a named feature is missing", () => {
    messagingAdapter({
      whose: "rome",
      chatRules: { offers: [] },
      features: ["typing"],
      // @ts-expect-error the client has no typing
      createClient: () => ({ ...base }),
    });
  });

  it("does not compile when the client has a feature that is not named", () => {
    messagingAdapter({
      whose: "rome",
      chatRules: { offers: [] },
      features: [],
      // @ts-expect-error typing is not named
      createClient: () => ({ ...base, typing }),
    });
  });

  it("is the only way to make an adapter", () => {
    // @ts-expect-error a plain object is not checked against its features
    const plain: MessagingAdapter = { whose: "rome", features: [], createClient: () => base };
    expect(plain.features).toEqual([]);
  });

  it("does not compile when a feature lacks a method", () => {
    messagingAdapter({
      whose: "rome",
      chatRules: { offers: [] },
      features: ["typing"],
      // @ts-expect-error typing has no show
      createClient: () => ({ ...base, typing: {} }),
    });
  });
});

describe("the shared adapter suite", () => {
  it("is run by every kind that has an adapter", () => {
    const kinds = join(import.meta.dirname, "..", "kinds");
    const text = (kind: string, file: string) => readFileSync(join(kinds, kind, file), "utf8");
    const adapted = readdirSync(kinds).filter((kind) =>
      readdirSync(join(kinds, kind), { recursive: true, encoding: "utf8" }).some(
        (file) =>
          file.endsWith(".ts") &&
          !file.endsWith(".test.ts") &&
          /\bmessagingAdapter\b/.test(text(kind, file)),
      ),
    );
    expect(adapted).not.toEqual([]);
    const skipping = adapted.filter(
      (kind) => !text(kind, "descriptor.test.ts").includes("\ndescribeMessagingAdapter("),
    );
    expect(skipping).toEqual([]);
  });
});

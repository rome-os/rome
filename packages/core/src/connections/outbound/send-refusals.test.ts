import { describe, expect, it } from "@rstest/core";
import { numericReplyTo, refuseAttachments, refuseReplies, textToSend } from "./send-refusals.js";

const refused = (reason: string) => ({ name: "ChannelSendRefused", reason });

describe("textToSend", () => {
  it("sends a widget it cannot draw as its plain-text line, and refuses a part with none", () => {
    const card = {
      type: "approval_card",
      approvalId: "a-1",
      actionName: "deploy",
      preview: { kind: "generic", title: "Deploy", summary: "Ship it to production" },
      status: "pending",
    } as const;
    const said = textToSend("telegram", { parts: [{ type: "text", content: "One thing:" }, card] });
    expect(said).toBe(
      "One thing:\n\nApproval needed: Deploy\nShip it to production\nThe guardian approves or denies it on Rome's dashboard.",
    );
    expect(
      textToSend("telegram", { text: "Look", parts: [{ type: "text", content: "x" }, card] }),
    ).toBe(
      "Look\n\nApproval needed: Deploy\nShip it to production\nThe guardian approves or denies it on Rome's dashboard.",
    );
    expect(() =>
      textToSend("telegram", { parts: [{ type: "turn_recap", turnId: "t", content: "Recap" }] }),
    ).toThrow(expect.objectContaining(refused("part_unsupported")));
  });

  it("sends the message's text, else its text parts", () => {
    expect(textToSend("telegram", { text: "Hi" })).toBe("Hi");
    expect(
      textToSend("telegram", {
        parts: [
          { type: "text", content: "One" },
          { type: "text", content: "Two" },
        ],
      }),
    ).toBe("One\n\nTwo");
    for (const blank of ["", "  "]) {
      expect(
        textToSend("telegram", { text: blank, parts: [{ type: "text", content: "Hello" }] }),
      ).toBe("Hello");
    }
  });

  it("sends an attachment with no text, or with only blank text", () => {
    const attachments = [{ type: "image" as const, source: "/tmp/a.png" }];
    expect(textToSend("telegram", { attachments })).toBe("");
    expect(textToSend("telegram", { attachments, parts: [{ type: "text", content: "   " }] })).toBe(
      "",
    );
    expect(
      textToSend("telegram", {
        attachments,
        parts: [
          { type: "text", content: "" },
          { type: "text", content: "" },
        ],
      }),
    ).toBe("");
  });

  it("refuses a part that is not text, even beside text", () => {
    expect(() =>
      textToSend("telegram", {
        text: "Recap",
        parts: [{ type: "turn_recap" } as never],
      }),
    ).toThrow(expect.objectContaining(refused("part_unsupported")));
  });

  it("refuses a message with no text and no attachment", () => {
    expect(() => textToSend("telegram", {})).toThrow(expect.objectContaining(refused("empty")));
    expect(() => textToSend("telegram", { text: "  " })).toThrow(
      expect.objectContaining(refused("empty")),
    );
  });

  it("opens a dashboard link on the public address, or keeps its text without one", () => {
    const message = { text: "[Flights](#rome-task=01a2): see [plan](/projects/demo/plan.md)" };
    const saved = { ...process.env };
    try {
      process.env.PANTHEON_INSTANCE_ORIGIN = "https://acme.romeos.cc";
      expect(textToSend("discord", message)).toBe(
        "[Flights](https://acme.romeos.cc/chat/01a2): see [plan](https://acme.romeos.cc/projects/demo/plan.md)",
      );
      for (const key of ["PANTHEON_INSTANCE_ORIGIN", "PANTHEON_DOMAIN", "ROME_INSTANCE_SLUG"]) {
        delete process.env[key];
      }
      expect(textToSend("slack", message)).toBe("Flights: see plan");
    } finally {
      process.env = saved;
    }
  });
});

describe("refusals on what a channel cannot carry", () => {
  it("refuses attachments, and replies, where the channel has neither", () => {
    expect(() =>
      refuseAttachments("slack", { attachments: [{ type: "image", source: "/tmp/a.png" }] }),
    ).toThrow(expect.objectContaining(refused("attachment_unsupported")));
    expect(() => refuseReplies("whatsapp", { text: "x", replyToMessageId: "m1" })).toThrow(
      expect.objectContaining(refused("reply_unaddressable")),
    );
    expect(() => refuseReplies("whatsapp", { text: "x" })).not.toThrow();
  });

  it("answers a numbered reply, and refuses one that names no number", () => {
    expect(numericReplyTo("telegram", "42")).toBe(42);
    expect(numericReplyTo("telegram", undefined)).toBeUndefined();
    expect(() => numericReplyTo("telegram", "rome:abc")).toThrow(
      expect.objectContaining(refused("reply_unaddressable")),
    );
  });
});

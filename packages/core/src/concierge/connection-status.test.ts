import { describe, expect, it } from "@rstest/core";
import { ConnectionStatusMarks, FAILED_NOTICE } from "./connection-status.js";

const chat = { id: "chat-1", channel: "discord_app", threadId: "900" };

function marks({
  known = true,
  reacts = true,
  refuses = false,
  keeps = false,
}: {
  known?: boolean;
  reacts?: boolean;
  refuses?: boolean;
  /** The platform will not take a reaction off. */
  keeps?: boolean;
} = {}) {
  const calls: string[] = [];
  const shown = new ConnectionStatusMarks({
    chatOf: async () => (known ? chat : null),
    add: async (_chat, key, emoji) => {
      if (refuses) throw new Error("Missing Permissions");
      if (!reacts) return false;
      calls.push(`+${emoji} ${key}`);
      return true;
    },
    remove: async (_chat, key, emoji) => {
      if (keeps) throw new Error("Unknown Message");
      calls.push(`-${emoji} ${key}`);
    },
    say: async (_chat, key, text) => {
      calls.push(`say ${key}: ${text}`);
    },
  });
  return { shown, calls };
}

describe("a message's status on a platform", () => {
  it("shows 👀 while it works, takes it off once it has none, and turns ⚠️ when it fails", async () => {
    const { shown, calls } = marks();
    await shown.statusChanged("chat-1", "m1", "working");
    await shown.statusChanged("chat-1", "m1", "working");
    await shown.statusChanged("chat-1", "m1", null);
    await shown.statusChanged("chat-1", "m2", "working");
    await shown.statusChanged("chat-1", "m2", "failed");
    expect(calls).toEqual(["+👀 m1", "-👀 m1", "+👀 m2", "-👀 m2", "+⚠️ m2"]);
  });

  it("keeps each message's changes in order, however fast they come", async () => {
    const { shown, calls } = marks();
    await Promise.all([
      shown.statusChanged("chat-1", "m1", "working"),
      shown.statusChanged("chat-1", "m1", null),
    ]);
    expect(calls).toEqual(["+👀 m1", "-👀 m1"]);
  });

  it("shows nothing for a chat that is not on a connection", async () => {
    const { shown, calls } = marks({ known: false });
    await shown.statusChanged("dashboard-chat", "m1", "working");
    expect(calls).toEqual([]);
  });

  it("says a failure once where the account takes no reaction, and shows no working", async () => {
    const { shown, calls } = marks({ reacts: false });
    await shown.statusChanged("chat-1", "m1", "working");
    await shown.statusChanged("chat-1", "m1", "failed");
    await shown.statusChanged("chat-1", "m1", "failed");
    expect(calls).toEqual([`say m1: ${FAILED_NOTICE}`]);
  });

  it("says a failure again once the message worked again in between", async () => {
    const { shown, calls } = marks({ reacts: false });
    await shown.statusChanged("chat-1", "m1", "failed");
    await shown.statusChanged("chat-1", "m1", "working");
    await shown.statusChanged("chat-1", "m1", "failed");
    expect(calls).toEqual([`say m1: ${FAILED_NOTICE}`, `say m1: ${FAILED_NOTICE}`]);
  });

  it("shows a failure even when the platform will not take its 👀 off", async () => {
    const { shown, calls } = marks({ keeps: true });
    await shown.statusChanged("chat-1", "m1", "working");
    await shown.statusChanged("chat-1", "m1", "failed");
    expect(calls).toEqual(["+👀 m1", "+⚠️ m1"]);
  });

  it("says a failure whose reaction the platform refused", async () => {
    const { shown, calls } = marks({ refuses: true });
    await shown.statusChanged("chat-1", "m1", "failed");
    expect(calls).toEqual([`say m1: ${FAILED_NOTICE}`]);
  });

  it("says a new failure of a message taken again after the last one", async () => {
    const { shown, calls } = marks({ reacts: false });
    await shown.statusChanged("chat-1", "m1", "failed");
    await shown.statusChanged("chat-1", "m1", null);
    await shown.statusChanged("chat-1", "m1", "failed");
    expect(calls).toEqual([`say m1: ${FAILED_NOTICE}`, `say m1: ${FAILED_NOTICE}`]);
  });
});

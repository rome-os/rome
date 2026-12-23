import { describe, expect, it } from "@rstest/core";

import { slackToolCall } from "./slack-app-proxy.js";

const post = (path: string, body: unknown) => slackToolCall({ method: "POST", path, body });
const get = (path: string, query: Record<string, unknown>) =>
  slackToolCall({ method: "GET", path, query });

describe("the tool a Slack Web API call is", () => {
  it("sends chat.postMessage, its text under either of Slack's names", () => {
    expect(
      post("/api/chat.postMessage", {
        channel: "C1",
        text: "re",
        thread_ts: "1.000002",
        mrkdwn: true,
      }),
    ).toEqual({
      tool: "send_message",
      args: { channel: "C1", text: "re", thread_ts: "1.000002" },
    });
    expect(post("/api/chat.postMessage", { channel: "C1", markdown_text: "hi" })).toEqual({
      tool: "send_message",
      args: { channel: "C1", text: "hi" },
    });
  });

  it("reads a channel, taking numbers and times as text or as numbers", () => {
    expect(
      get("/api/conversations.history", { channel: "D1", limit: "2", latest: 1700000000.5 }),
    ).toEqual({
      tool: "read_channel",
      args: { channel: "D1", limit: 2, latest: "1700000000.5" },
    });
  });

  it("bounds a read by an oldest finer than Slack's times, and not by one that is no time", () => {
    const oldestOf = (oldest: unknown) => {
      const call = get("/api/conversations.history", { channel: "D1", oldest });
      return "args" in call ? call.args.oldest : call;
    };
    expect(oldestOf("1700000000.000400")).toBe("1700000000.000400");
    expect(oldestOf("1700000000.1234567")).toBe("1700000000.123457");
    expect(oldestOf("yesterday")).toBeUndefined();
  });

  it("reads a thread on from its cursor, or from oldest", () => {
    const thread = { channel: "C1", ts: "1.000001" };
    expect(get("/api/conversations.replies", { ...thread, cursor: "1.2", oldest: "1.1" })).toEqual({
      tool: "read_thread",
      args: { ...thread, cursor: "1.2" },
    });
    expect(get("/api/conversations.replies", { ...thread, oldest: "1.1" })).toEqual({
      tool: "read_thread",
      args: { ...thread, cursor: "1.1" },
    });
  });

  it("lists channels, and leaves out what the tool does not take", () => {
    expect(
      get("/api/conversations.list", { limit: "20", query: "ne", types: "public_channel" }),
    ).toEqual({ tool: "list_channels", args: { limit: 20, query: "ne" } });
  });

  it("lets the body win over the query", () => {
    expect(
      slackToolCall({
        method: "POST",
        path: "/api/chat.postMessage",
        query: { channel: "D_QUERY", text: "hi" },
        body: { channel: "D_BODY" },
      }),
    ).toMatchObject({ args: { channel: "D_BODY", text: "hi" } });
  });

  it("refuses a verb Slack's method does not take", () => {
    for (const method of ["HEAD", "GET", "DELETE"]) {
      expect(slackToolCall({ method, path: "/api/chat.postMessage" })).toEqual({
        refused: `Slack "chat.postMessage" takes POST, not ${method}. Nothing was sent or read.`,
      });
    }
  });

  it("refuses any other method, naming what it offers", () => {
    for (const path of ["/api/auth.test", "/api/search.messages", "/api/constructor"]) {
      expect(post(path, {})).toEqual({
        refused: expect.stringContaining(
          "isn't offered on Rome's Slack app connection. It offers chat.postMessage (send), conversations.history and conversations.replies (read), and conversations.list",
        ),
      });
    }
  });
});

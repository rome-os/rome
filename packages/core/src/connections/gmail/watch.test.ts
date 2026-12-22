import { describe, expect, it, rs } from "@rstest/core";
import type { MailChanges } from "../mail-watch.js";
import { PullFailed } from "../pull.js";
import { gmailWatch } from "./watch.js";

const added = (id: string, labelIds = ["INBOX", "UNREAD"], at = "11") => ({
  id: at,
  messagesAdded: [{ message: { id, threadId: `t-${id}`, labelIds } }],
});

async function changes(answers: { status?: number; data?: Record<string, unknown> }[]) {
  const read = rs.fn(async (_path: string, _query?: Record<string, string | number>) => ({
    status: 200,
    data: {},
    ...answers.shift(),
  }));
  const pages: MailChanges<{ historyId: string }>[] = [];
  for await (const page of gmailWatch.changes(read, { historyId: "10" }, 0)) pages.push(page);
  return { pages, read };
}

describe("Gmail's changes", () => {
  it("are the messages added to the inbox since the place kept", async () => {
    const { pages, read } = await changes([
      {
        data: {
          history: [added("m1"), added("sent", ["SENT"]), added("m2", ["INBOX"], "12")],
          historyId: "15",
        },
      },
    ]);
    expect(read.mock.calls).toEqual([
      [
        "/gmail/v1/users/me/history",
        { startHistoryId: "10", historyTypes: "messageAdded", labelId: "INBOX", maxResults: 500 },
      ],
    ]);
    expect(pages).toEqual([
      {
        mails: [
          { messageId: "m1", threadId: "t-m1", labelIds: ["INBOX", "UNREAD"], historyId: "11" },
          { messageId: "m2", threadId: "t-m2", labelIds: ["INBOX"], historyId: "12" },
        ],
        position: { historyId: "15" },
      },
    ]);
  });

  it("move the place to the last record of a page, and to the mailbox's newest only at the end", async () => {
    const { pages, read } = await changes([
      { data: { history: [added("m1", ["INBOX"], "12")], historyId: "90", nextPageToken: "p2" } },
      // A page whose records are all of other labels.
      { data: { historyId: "90", nextPageToken: "p3" } },
      { data: { history: [added("m2", ["INBOX"], "40")], historyId: "90" } },
    ]);
    expect(pages.map(({ position }) => position.historyId)).toEqual(["12", "12", "90"]);
    expect(read.mock.calls.map(([, query]) => query?.pageToken)).toEqual([undefined, "p2", "p3"]);
    expect(read.mock.calls.every(([, query]) => query?.startHistoryId === "10")).toBe(true);
  });

  it("go on from now when Gmail keeps no history that old", async () => {
    const { pages } = await changes([{ status: 404 }, { data: { historyId: "900" } }]);
    expect(pages).toEqual([{ mails: [], position: { historyId: "900" } }]);
  });

  it("fail without a new place when Gmail cannot be read", async () => {
    await expect(changes([{ status: 503 }])).rejects.toBeInstanceOf(PullFailed);
    await expect(changes([{ status: 404 }, { status: 503 }])).rejects.toBeInstanceOf(PullFailed);
  });
});

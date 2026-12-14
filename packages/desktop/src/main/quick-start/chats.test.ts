import { describe, expect, it, rs } from "@rstest/core";
import { createSender, loadChats, RomeRequestError } from "./chats";

const ORIGIN = "https://ray.romeos.cc";

function romeFetch(routes: Record<string, unknown>) {
  return rs.fn(async (url: string, _init?: RequestInit) => {
    const path = url.slice(ORIGIN.length);
    if (!(path in routes)) return new Response("{}", { status: 404 });
    const value = routes[path];
    return typeof value === "number" ? new Response("{}", { status: value }) : Response.json(value);
  });
}

describe("loadChats", () => {
  it("lists the main chat, then pinned topic chats, then the latest active", async () => {
    const fetch = romeFetch({
      "/api/concierge/chats": {
        chats: [
          { id: "concierge", name: "Main chat", main: true, unread: 0 },
          { id: "old", name: "Taxes", main: false, unread: 0 },
          { id: "pinned", name: "Rome dev", main: false, unread: 2 },
          { id: "recent", name: "Travel", main: false, unread: 0 },
          { id: "brand-new", name: "Garden", main: false, unread: 0 },
        ],
      },
      "/api/chat/sessions?scope=mine": [
        { id: "old", activityAt: "2026-11-01T00:00:00Z", pinnedAt: null },
        { id: "pinned", activityAt: "2026-10-01T00:00:00Z", pinnedAt: "2026-12-01T00:00:00Z" },
        { id: "recent", activityAt: "2026-12-03T00:00:00Z", pinnedAt: null },
      ],
    });
    expect(await loadChats(fetch, ORIGIN)).toEqual([
      { id: "concierge", name: "Main chat", main: true },
      { id: "pinned", name: "Rome dev", main: false },
      // Not in the chat list yet: it was just started.
      { id: "brand-new", name: "Garden", main: false },
      { id: "recent", name: "Travel", main: false },
      { id: "old", name: "Taxes", main: false },
    ]);
    expect(fetch.mock.calls.every(([, init]) => init?.credentials === "include")).toBe(true);
  });

  it("says when the Rome no longer knows the session", async () => {
    const error = await loadChats(romeFetch({ "/api/concierge/chats": 401 }), ORIGIN).catch(
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(RomeRequestError);
    expect((error as RomeRequestError).signedOut).toBe(true);
  });
});

describe("createSender", () => {
  const posted = (fetch: ReturnType<typeof rs.fn>) =>
    fetch.mock.calls.map(([url, init]) => {
      const body = (init as RequestInit).body as FormData;
      return {
        url,
        text: body.get("text"),
        priority: body.get("priority"),
        inputId: body.get("inputId"),
      };
    });

  it("posts the text to the chat as its message box does", async () => {
    const fetch = rs.fn(async () => Response.json({ turnId: "t" }));
    await createSender(fetch)(ORIGIN, "topic 1", "Book a table");
    const [call] = posted(fetch);
    expect(call).toMatchObject({
      url: `${ORIGIN}/api/chat/sessions/topic%201/turns`,
      text: "Book a table",
      priority: "now",
    });
    expect(call.inputId).toBeTruthy();
  });

  it("sends a message again with its first inputId, so the Rome keeps one copy", async () => {
    const fetch = rs
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(new Response("{}", { status: 503 }))
      .mockResolvedValue(Response.json({ turnId: "t" }));
    const send = createSender(fetch);
    await expect(send(ORIGIN, "concierge", "hello")).rejects.toThrow("offline");
    await expect(send(ORIGIN, "concierge", "hello")).rejects.toBeInstanceOf(RomeRequestError);
    await send(ORIGIN, "concierge", "hello");
    // A new message after a success, or a changed one, gets its own.
    await send(ORIGIN, "concierge", "hello");
    const ids = posted(fetch).map((call) => call.inputId);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).toBe(ids[0]);
    expect(ids[3]).not.toBe(ids[0]);
  });

  it("attaches files as the message box does", async () => {
    const fetch = rs.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ turnId: "t" }),
    );
    const png = new File([Uint8Array.from([0x89, 0x50, 0x4e, 0x47])], "pick.png", {
      type: "image/png",
    });
    await createSender(fetch)(ORIGIN, "concierge", "What is this?", [png]);
    const body = fetch.mock.calls[0][1]?.body as FormData;
    const [file] = body.getAll("files") as File[];
    expect(file.name).toBe("pick.png");
    expect(file.type).toBe("image/png");
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });
});

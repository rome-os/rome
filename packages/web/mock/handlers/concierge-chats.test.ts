import { describe, expect, it } from "@rstest/core";
import { getResponse, RequestHandler } from "msw";
import { handlers } from "./index";

// Only the HTTP handlers: `getResponse` cannot run the websocket ones.
const http = handlers.filter((handler) => handler instanceof RequestHandler);

async function call(method: string, path: string): Promise<Response> {
  const response = await getResponse(http, new Request(`http://localhost${path}`, { method }), {
    baseUrl: "http://localhost",
  });
  if (!response) throw new Error(`No mock answers ${method} ${path}`);
  return response;
}

describe("mock Concierge chat list", () => {
  it("keeps another owner's topic out of My chats and shows it in All chats", async () => {
    const ids = async (query: string) => {
      const { chats } = (await (await call("GET", "/api/concierge/chats" + query)).json()) as {
        chats: { id: string }[];
      };
      return chats.map((chat) => chat.id);
    };
    expect(await ids("")).not.toContain("mock-other-owner-topic");
    expect(await ids("?scope=all")).toContain("mock-other-owner-topic");
  });

  it("lists a read topic chat with no unread messages", async () => {
    const unreadOf = async () => {
      const { chats } = (await (await call("GET", "/api/concierge/chats")).json()) as {
        chats: { id: string; unread: number }[];
      };
      return chats.find((chat) => chat.id === "mock-topic-travel")?.unread;
    };
    expect(await unreadOf()).toBe(2);
    expect((await call("POST", "/api/chat/sessions/mock-topic-travel/read")).status).toBe(200);
    expect(await unreadOf()).toBe(0);
  });
});

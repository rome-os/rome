// @rstest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import i18n from "@/i18n";
import { FormRows } from "@rome-os/ui/layout-form";
import { ChatListLayoutRow } from "./chat-list-layout-row";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

/** Serves `/api/settings` from `stored`; a PUT answers `putStatus` and, on 200, stores its body. */
function serve(stored: Record<string, unknown>, putStatus = 200) {
  const puts: unknown[] = [];
  rs.spyOn(globalThis, "fetch").mockImplementation((async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    if (String(input) !== "/api/settings") return new Response(null, { status: 404 });
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      puts.push(body);
      if (putStatus !== 200) return Response.json({ error: "nope" }, { status: putStatus });
      Object.assign(stored, body);
      return Response.json({ ok: true });
    }
    return Response.json(stored);
  }) as typeof fetch);
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <FormRows>
        <ChatListLayoutRow />
      </FormRows>
    </QueryClientProvider>,
  );
  return { puts, field: () => screen.getByRole("combobox", { name: "Chat list" }) };
}

describe("the chat list layout in Settings", () => {
  it("stays disabled with no value when the settings fail to load", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation((async () =>
      Response.json({ error: "down" }, { status: 500 })) as typeof fetch);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <FormRows>
          <ChatListLayoutRow />
        </FormRows>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(client.getQueryState(["settings"])?.status).toBe("error"));
    const field = screen.getByRole("combobox", { name: "Chat list" });
    expect(field.hasAttribute("disabled")).toBe(true);
    expect(field.textContent).toBe("");
  });

  it("shows Agent only on a Rome that stores no layout", async () => {
    const { field } = serve({});
    await waitFor(() => expect(field().textContent).toBe("Agent only"));
  });

  it("saves the layout the guardian picks", async () => {
    const { puts, field } = serve({ chatListLayout: "agent_only" });
    const user = userEvent.setup();
    await waitFor(() => expect(field().textContent).toBe("Agent only"));
    await user.click(field());
    await user.click(screen.getByRole("option", { name: "Chat and Agent" }));
    await waitFor(() => expect(puts).toEqual([{ chatListLayout: "chat_and_agent" }]));
    await waitFor(() => expect(field().textContent).toBe("Chat and Agent"));
  });

  it("goes back to the stored layout when the save fails", async () => {
    const { puts, field } = serve({ chatListLayout: "chat_and_agent" }, 500);
    const user = userEvent.setup();
    await waitFor(() => expect(field().textContent).toBe("Chat and Agent"));
    await user.click(field());
    await user.click(screen.getByRole("option", { name: "Agent only" }));
    await waitFor(() => expect(puts).toHaveLength(1));
    await waitFor(() => expect(field().hasAttribute("disabled")).toBe(false));
    expect(field().textContent).toBe("Chat and Agent");
  });
});

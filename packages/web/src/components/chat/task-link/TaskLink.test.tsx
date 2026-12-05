// @rstest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { TaskLinkDto } from "@rome/api-types/task-list";
import { chatTasksTopicName } from "@rome/api-types/live-events";
import { taskChatOfLink, taskLink } from "@rome/api-types/task-link";
import i18n from "@/i18n";
import { LiveEventsClientContext } from "@/hooks/use-live-events";
import { ToolTasksContext, type ToolTasksHost } from "@/pages/free/tool-tasks";
import { acceptLatestSocket, fakeSocketLiveEventsClient } from "@/test/fake-websocket";
import { ChatLink } from "../ChatLink";
import { TaskLinksScope } from "./task-links";

let known: TaskLinkDto[];
let asked: string[];

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  known = [];
  asked = [];
  rs.stubGlobal(
    "fetch",
    rs.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://rome.test");
      asked.push(url.searchParams.get("ids") ?? "");
      const ids = (url.searchParams.get("ids") ?? "").split(",");
      return new Response(
        JSON.stringify({ tasks: known.filter((task) => ids.includes(task.id)) }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    }),
  );
});

afterEach(() => {
  cleanup();
  rs.unstubAllGlobals();
});

const link = (id: string, text: string) => (
  <ChatLink href={taskLink(text, id).match(/\((.*)\)/)![1]}>{text}</ChatLink>
);

function renderLinks(
  children: React.ReactNode,
  chatId: string | null = "concierge",
  pane: ToolTasksHost | null = null,
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const live = fakeSocketLiveEventsClient();
  const tree = (body: React.ReactNode, scope: string | null = chatId) => (
    <QueryClientProvider client={client}>
      <LiveEventsClientContext.Provider value={live}>
        <MemoryRouter initialEntries={["/chat/concierge"]}>
          <ToolTasksContext.Provider value={pane}>
            <Routes>
              <Route
                path="/chat/concierge"
                element={
                  <TaskLinksScope chatId={scope}>
                    <p>{body}</p>
                  </TaskLinksScope>
                }
              />
              <Route path="/chat/:id" element={<p>Task chat page</p>} />
            </Routes>
          </ToolTasksContext.Provider>
        </MemoryRouter>
      </LiveEventsClientContext.Provider>
    </QueryClientProvider>
  );
  const rendered = render(tree(children));
  return {
    ...rendered,
    rerender: (body: React.ReactNode, scope?: string | null) =>
      rendered.rerender(tree(body, scope === undefined ? chatId : scope)),
  };
}

function paneHost(compact: boolean, openTask = rs.fn()): ToolTasksHost {
  return { active: false, view: "tasks", compact, show: rs.fn(), hide: rs.fn(), openTask };
}

describe("a task link in a Concierge message", () => {
  it("reads and builds the markdown link a Concierge writes", () => {
    expect(taskLink("Book flights", "chat-1")).toBe("[Book flights](#rome-task=chat-1)");
    expect(taskLink("A [rough] name", "a/b")).toBe("[A rough name](#rome-task=a%2Fb)");
    expect(taskChatOfLink("#rome-task=a%2Fb")).toBe("a/b");
    expect(taskChatOfLink("#rome-task=")).toBeNull();
    expect(taskChatOfLink("#rome-task=%E0%A4%A")).toBeNull();
    expect(taskChatOfLink("https://x.test/#rome-task=a")).toBeNull();
    expect(taskChatOfLink(undefined)).toBeNull();
  });

  it("draws the task chat's current name, not the link's text, and opens the chat", async () => {
    known = [
      {
        id: "chat-1",
        name: "Book direct flights",
        status: "active",
        endReason: null,
      },
    ];
    renderLinks(link("chat-1", "Book flights"));
    const chip = await screen.findByRole("link", { name: "Book direct flights, Active" });
    expect(chip.textContent).toBe("Book direct flights");
    expect(chip.getAttribute("href")).toBe("/chat/chat-1");
    // The status word is in the tooltip and the label, never on the chip.
    expect(chip.getAttribute("title")).toBe("Active");
    expect(chip.hasAttribute("data-task-link")).toBe(true);
    // The fill is on the link itself (globals.css), so its mark and its name
    // are both inside it: the mark is a child of the link, never a sibling.
    expect(chip.querySelector("[data-task-link-mark]")?.parentElement).toBe(chip);
    expect(chip.querySelector("[data-task-link-name]")?.parentElement).toBe(chip);
    // Active draws the running ring, in the running blue.
    expect(chip.querySelector(".rome-status-spin")).toBeTruthy();
    expect(chip.querySelector(".rome-status-spin svg")?.getAttribute("class")).toContain(
      "text-running/80",
    );
  });

  it.each([
    ["needs_you", null, "Needs you", "lucide-circle-alert", "text-warning/80"],
    ["later", null, "Later", "lucide-clock", "text-muted-foreground"],
    ["ended", "done", "Done", "lucide-circle-check", "text-success/80"],
    ["ended", "failed", "Failed", "lucide-circle-x", "text-destructive/80"],
    ["ended", "stopped", "Stopped", "lucide-circle-stop", "text-muted-foreground"],
    ["ended", "no_response", "No response", "lucide-circle", "text-muted-foreground"],
  ] as const)("marks a %s/%s task chat as %s", async (status, endReason, word, glyph, colour) => {
    known = [{ id: "chat-1", name: "Taxes", status, endReason }];
    renderLinks(link("chat-1", "Taxes"));
    const chip = await screen.findByRole("link", { name: `Taxes, ${word}` });
    expect(chip.querySelector("svg")?.getAttribute("class")).toContain(glyph);
    expect(chip.querySelector("svg")?.getAttribute("class")).toContain(colour);
    expect(chip.textContent).toBe("Taxes");
  });

  it("opens the task chat in the side pane's Tasks tab, and the Concierge chat stays", async () => {
    known = [{ id: "chat-1", name: "Taxes", status: "active", endReason: null }];
    const openTask = rs.fn();
    renderLinks(link("chat-1", "Taxes"), "concierge", paneHost(false, openTask));
    const chip = await screen.findByRole("link", { name: "Taxes, Active" });
    fireEvent.click(chip);
    expect(openTask).toHaveBeenCalledWith("concierge", "chat-1", "Taxes");
    expect(screen.queryByText("Task chat page")).toBeNull();
    expect(screen.getByRole("link", { name: "Taxes, Active" })).toBeTruthy();
  });

  it("opens the task chat's page where the pane would cover the chat", async () => {
    known = [{ id: "chat-1", name: "Taxes", status: "active", endReason: null }];
    const openTask = rs.fn();
    renderLinks(link("chat-1", "Taxes"), "concierge", paneHost(true, openTask));
    fireEvent.click(await screen.findByRole("link", { name: "Taxes, Active" }));
    expect(openTask).not.toHaveBeenCalled();
    expect(await screen.findByText("Task chat page")).toBeTruthy();
  });

  it("reads as plain text for a foreign or unknown task chat, and outside a Concierge chat", async () => {
    // The chat this message is in knows no such task chat: another owner's, or none.
    known = [];
    renderLinks(<>See {link("someone-elses", "Their task")} now</>);
    await waitFor(() => expect(asked).toEqual(["someone-elses"]));
    await waitFor(() => expect(screen.queryByRole("link")).toBeNull());
    expect(screen.getByText(/See Their task now/)).toBeTruthy();
    cleanup();

    // A chat that is no Concierge chat has none to ask.
    known = [{ id: "chat-1", name: "Taxes", status: "active", endReason: null }];
    asked = [];
    renderLinks(link("chat-1", "Taxes"), null);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText("Taxes")).toBeTruthy();
    expect(asked).toEqual([]);
  });

  it("asks once for every task chat a message names, and moves as the task chat runs", async () => {
    known = [
      { id: "a", name: "First", status: "active", endReason: null },
      { id: "b", name: "Second", status: "needs_you", endReason: null },
    ];
    renderLinks(
      <>
        {link("a", "First")} and {link("b", "Second")}
      </>,
    );
    await screen.findByRole("link", { name: "Second, Needs you" });
    expect(asked.at(-1)).toBe("a,b");
    // It finishes: the chip changes in place.
    known = [{ id: "a", name: "First", status: "ended", endReason: "done" }, known[1]!];
    act(() => {
      acceptLatestSocket().receive({
        type: "event",
        topic: chatTasksTopicName("concierge"),
        event: "tasks_changed",
        data: { chatId: "concierge" },
      });
    });
    expect(await screen.findByRole("link", { name: "First, Done" })).toBeTruthy();
  });

  it("draws a task of another of the owner's chats, and moves on this chat's changes", async () => {
    // Another chat's task: the server answers it, and this chat's topic carries
    // every change of its owner's tasks.
    known = [{ id: "agenda", name: "Agenda", status: "active", endReason: null }];
    renderLinks(link("agenda", "Agenda"));
    await screen.findByRole("link", { name: "Agenda, Active" });
    known = [{ ...known[0]!, status: "ended", endReason: "done" }];
    act(() => {
      acceptLatestSocket().receive({
        type: "event",
        topic: chatTasksTopicName("concierge"),
        event: "tasks_changed",
        data: { chatId: "concierge" },
      });
    });
    expect(await screen.findByRole("link", { name: "Agenda, Done" })).toBeTruthy();
  });
  it("reads again only the drawn task chats a change names, an ended one too", async () => {
    known = [
      { id: "a", name: "First", status: "active", endReason: null },
      { id: "b", name: "Second", status: "active", endReason: null },
      { id: "c", name: "Third", status: "ended", endReason: "done" },
    ];
    renderLinks(
      <>
        {link("a", "First")} {link("b", "Second")} {link("c", "Third")}
      </>,
    );
    await screen.findByRole("link", { name: "Third, Done" });
    expect(asked).toEqual(["a,b,c"]);
    const socket = acceptLatestSocket();
    const change = (data: Record<string, unknown>) =>
      act(() => {
        socket.receive({
          type: "event",
          topic: chatTasksTopicName("concierge"),
          event: "tasks_changed",
          data: { chatId: "concierge", ...data },
        });
      });
    // Fails with every chip read on every change.
    known = [{ ...known[0]!, status: "ended", endReason: "done" }, known[1]!, known[2]!];
    change({ taskIds: ["a", "elsewhere"] });
    expect(await screen.findByRole("link", { name: "First, Done" })).toBeTruthy();
    expect(asked).toEqual(["a,b,c", "a"]);
    // A change that names none of them reads nothing.
    change({ taskIds: ["elsewhere"], list: false });
    // An ended task its chat takes up again moves again.
    known = [known[0]!, known[1]!, { ...known[2]!, status: "active", endReason: null }];
    change({ taskIds: ["c"] });
    expect(await screen.findByRole("link", { name: "Third, Active" })).toBeTruthy();
    // An older server names none: every drawn one is read.
    change({});
    await waitFor(() => expect(asked).toEqual(["a,b,c", "a", "c", "a,b,c"]));
  });

  it("reads a chip drawn later alone, and many in pages the server takes", async () => {
    known = Array.from({ length: 150 }, (_, i) => ({
      id: `t${String(i).padStart(3, "0")}`,
      name: `Task ${i}`,
      status: "active" as const,
      endReason: null,
    }));
    const { rerender } = renderLinks(
      <>
        {known.slice(0, 120).map((task) => (
          <span key={task.id}>{link(task.id, task.name)}</span>
        ))}
      </>,
    );
    await screen.findByRole("link", { name: "Task 119, Active" });
    // Fails with one read of every id: the server reads the first ones only.
    expect(asked.map((ids) => ids.split(",").length)).toEqual([100, 20]);
    asked = [];
    rerender(
      <>
        {known.slice(0, 121).map((task) => (
          <span key={task.id}>{link(task.id, task.name)}</span>
        ))}
      </>,
    );
    await screen.findByRole("link", { name: "Task 120, Active" });
    expect(asked).toEqual(["t120"]);
  });
  it("reads a task chat that changed while its chip was not drawn once it is drawn again", async () => {
    known = [{ id: "a", name: "First", status: "active", endReason: null }];
    const { rerender } = renderLinks(link("a", "First"));
    await screen.findByRole("link", { name: "First, Active" });
    rerender(<>Scrolled away</>);
    known = [{ ...known[0]!, status: "needs_you" }];
    act(() => {
      acceptLatestSocket().receive({
        type: "event",
        topic: chatTasksTopicName("concierge"),
        event: "tasks_changed",
        data: { chatId: "concierge", taskIds: ["a"] },
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(asked).toEqual(["a"]);
    rerender(link("a", "First"));
    expect(await screen.findByRole("link", { name: "First, Needs you" })).toBeTruthy();
    expect(asked).toEqual(["a", "a"]);
  });
  it("draws a chat's chips at once when it is shown again, and reads them again", async () => {
    known = [{ id: "a", name: "First", status: "active", endReason: null }];
    const { rerender } = renderLinks(link("a", "First"));
    await screen.findByRole("link", { name: "First, Active" });
    // Another chat is shown, then this one again.
    rerender(link("a", "First"), null);
    known = [{ ...known[0]!, status: "needs_you" }];
    rerender(link("a", "First"), "concierge");
    // Fails when the chips start over: the link reads as its text first.
    expect(screen.getByRole("link", { name: "First, Active" })).toBeTruthy();
    expect(await screen.findByRole("link", { name: "First, Needs you" })).toBeTruthy();
    expect(asked).toEqual(["a", "a"]);
  });
});

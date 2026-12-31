// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { MemoryRouter } from "react-router-dom";
import type { ConciergeChatSettings } from "@rome/api-types/concierge";
import type { TaskListGroup, TaskListItem, TaskListTaskItem } from "@rome/api-types/task-list";
import { ThemeProvider } from "@/hooks/use-theme";
import i18n from "@/i18n";
import { LARGE_MODEL_OPTIONS } from "@/lib/chat-constants";
import { modelOptionLabel } from "@/lib/model-options";
import { ChatApiError, createProject, getChatSettings, updateChatSettings } from "@/lib/chat-api";
import * as chatApiModule from "@/lib/chat-api" with { rstest: "importActual" };
import * as taskListModule from "../TaskList" with { rstest: "importActual" };
import { itemKey } from "../TaskList";
import { isReloadHeld } from "@/lib/reload-holds";
import { ConciergeQuickBar, type ConciergeQuickBarProps } from "./ConciergeQuickBar";
import { joinMemory, splitMemory } from "./memory-text";
import { quickTasks } from "./quick-tasks";
import { refreshChatSettings } from "./use-working-folders";

rs.mock("@/lib/chat-api", () => ({
  ...chatApiModule,
  createProject: rs.fn(),
  getChatSettings: rs.fn(),
  updateChatSettings: rs.fn(),
}));
rs.mock("@/hooks/use-default-provider", () => ({
  useSignedInProviders: () => null,
  useAutoModelName: () => "Opus 5.6",
}));
rs.mock("@/hooks/use-chat-locations", () => ({
  useChatLocations: () => ({
    query: { data: undefined, isPending: false, error: null },
    addProject: () => {},
  }),
}));
let groups: TaskListGroup[] = [];
rs.mock("../TaskList", () => ({
  ...taskListModule,
  useChatTaskList: () => ({ data: { chatId: "topic-1", groups }, isError: false }),
}));

const task = (
  id: string,
  status: "needs_you" | "active" | "later" | "ended",
  title = id,
): TaskListTaskItem => ({
  kind: "task",
  task: {
    id,
    title,
    status,
    endReason: status === "ended" ? "done" : null,
    waitingSince: null,
    openWait: null,
    laterAt: null,
    chat: { id: `chat-${id}`, name: title },
    conciergeChat: { id: "topic-1", name: "Trip", main: false },
    sourceMessageId: null,
    createdAt: 0,
    updatedAt: 0,
    completedAt: null,
    archivedAt: null,
    notSynced: false,
  },
  schedule: null,
  check: null,
});

const settings = (over: Partial<ConciergeChatSettings> = {}): ConciergeChatSettings => ({
  name: "Trip",
  workingFolders: [
    { kind: "project", path: "rome" },
    { kind: "project", path: "garden" },
  ],
  memory: { path: "memory/chats/topic-1.md", content: "Use metric units" },
  canEdit: true,
  ...over,
});

// The dashboard's stale time, within which a remount reads nothing by default.
const client = new QueryClient({ defaultOptions: { queries: { staleTime: 10_000 } } });
const bar = (props: Partial<ConciergeQuickBarProps>) => (
  <QueryClientProvider client={client}>
    <ThemeProvider>
      <MemoryRouter>
        <ConciergeQuickBar chatId="topic-1" {...props} />
      </MemoryRouter>
    </ThemeProvider>
  </QueryClientProvider>
);
const show = (over: Partial<ConciergeQuickBarProps> = {}) => {
  const props: ConciergeQuickBarProps = {
    chatId: "topic-1",
    model: { value: "auto", onChange: rs.fn() },
    tasksNeedYou: false,
    onOpenTasks: rs.fn(),
    onOpenTask: rs.fn(),
    onOpenOutputs: rs.fn(),
    ...over,
  };
  render(bar(props));
  return props;
};
const foldersEntry = () =>
  within(screen.getByRole("toolbar")).findByRole("button", {
    name: /^(Working folders: |Add folder)/,
  });
const openFolders = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await foldersEntry());
  return screen.findByRole("dialog", { name: "Working folders" });
};

beforeAll(async () => {
  await i18n.changeLanguage("en");
});
beforeEach(() => {
  groups = [];
  client.clear();
  rs.mocked(getChatSettings).mockReset().mockResolvedValue(settings());
  rs.mocked(updateChatSettings)
    .mockReset()
    .mockImplementation(async (_id, update) =>
      settings({
        ...(update.name ? { name: update.name } : {}),
        ...(update.workingFolders
          ? { workingFolders: update.workingFolders as ConciergeChatSettings["workingFolders"] }
          : {}),
      }),
    );
});
afterEach(cleanup);

const reminder: TaskListItem = {
  kind: "check",
  check: { id: "remind", name: "remind", at: 1, waitingFor: null, taskId: null, taskTitle: null },
};
const briefs: TaskListItem = { kind: "brief", times: ["09:00"], enabled: true, nextAt: null };

describe("quickTasks", () => {
  it("lists every row but the ended ones, in the task list's order", () => {
    const listed = quickTasks([
      {
        key: "later",
        items: [reminder, task("ci", "later")],
      },
      { key: "active", items: [task("run", "active")] },
      { key: "needs_you", items: [task("ask", "needs_you")] },
      {
        key: "scheduled",
        items: [briefs, { ...task("daily", "later"), schedule: { at: "10:00", days: null } }],
      },
      { key: "ended", items: ["a", "b", "c", "d"].map((id) => task(id, "ended")) },
    ]);
    expect(listed.map(itemKey)).toEqual(
      [
        task("ask", "needs_you"),
        task("run", "active"),
        reminder,
        task("ci", "later"),
        briefs,
        task("daily", "later"),
      ].map(itemKey),
    );
  });

  it("stops at six, the scheduled ones first to go", () => {
    const many = (prefix: string, status: "needs_you" | "active" | "later", count: number) =>
      Array.from({ length: count }, (_, i) => task(`${prefix}${i}`, status));
    const listed = quickTasks([
      { key: "needs_you", items: many("ask", "needs_you", 2) },
      { key: "active", items: many("run", "active", 2) },
      { key: "later", items: many("later", "later", 1) },
      { key: "scheduled", items: many("daily", "later", 3) },
    ]);
    expect(listed.map((item) => item.kind === "task" && item.task.id)).toEqual([
      "ask0",
      "ask1",
      "run0",
      "run1",
      "later0",
      "daily0",
    ]);
  });
});

describe("ConciergeQuickBar", () => {
  it("names only the running model on Auto, and marks Tasks only while one needs you", () => {
    show({ tasksNeedYou: true });
    // Its label still says Auto.
    expect(screen.getByRole("button", { name: "Model: Auto · Opus 5.6" }).textContent).toBe(
      "Opus 5.6",
    );
    expect(screen.getByRole("button", { name: "Tasks, A task needs you" }).textContent).toBe(
      "Tasks",
    );
    expect(document.querySelector("[data-quick-tasks-dot]")).toBeTruthy();
    cleanup();
    show();
    expect(document.querySelector("[data-quick-tasks-dot]")).toBeNull();
  });

  describe("memory", () => {
    let puts: { path: string; content: string }[];
    let answer: () => Promise<Response>;
    beforeEach(() => {
      puts = [];
      answer = async () => Response.json({ success: true });
      rs.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
        const put = JSON.parse(String(init?.body));
        puts.push(put);
        const response = await answer();
        // Settings read from here on carry what was saved.
        if (response.ok) holds(put.content);
        return response;
      });
    });
    afterEach(() => {
      rs.mocked(globalThis.fetch).mockRestore();
    });
    const holds = (content: string) =>
      rs
        .mocked(getChatSettings)
        .mockResolvedValue(settings({ memory: { path: "memory/chats/topic-1.md", content } }));
    const openMemory = (user: ReturnType<typeof userEvent.setup>) =>
      user.click(screen.getByRole("button", { name: "Memory" }));
    const editor = () => screen.findByRole("textbox", { name: "Memory" });

    it("shows the memory without its title line, and links to its page", async () => {
      const user = userEvent.setup();
      holds("# Kyoto trip\n\nUse metric units");
      show();
      await openMemory(user);
      expect(await screen.findByText("Use metric units")).toBeTruthy();
      expect(screen.queryByText(/Kyoto trip/)).toBeNull();
      const page = screen.getByRole("link", { name: "Open in Memory" });
      expect(page.getAttribute("href")).toBe("/memory/chats/topic-1.md");
      await user.click(page);
      expect(screen.queryByText("Use metric units")).toBeNull();
    });

    it("opens on the memory the bar already holds, and shows a change once read", async () => {
      const user = userEvent.setup();
      show();
      await foldersEntry();
      for (const next of ["first", "second"]) {
        let answer = (_settings: ConciergeChatSettings) => {};
        rs.mocked(getChatSettings).mockReturnValue(
          new Promise((resolve) => {
            answer = resolve;
          }),
        );
        await openMemory(user);
        const layer = screen.getByRole("dialog", { name: "Memory" });
        // The read behind it has not answered.
        expect(within(layer).queryByRole("status", { name: "Memory" })).toBeNull();
        expect(
          within(layer).getByText(next === "first" ? "Use metric units" : "first"),
        ).toBeTruthy();
        answer(settings({ memory: { path: "memory/chats/topic-1.md", content: next } }));
        expect(await within(layer).findByText(next)).toBeTruthy();
        await openMemory(user);
      }
    });

    it("keeps a saved memory over a read that began before the save", async () => {
      const user = userEvent.setup();
      show();
      await foldersEntry();
      await openMemory(user);
      await user.click(screen.getByRole("button", { name: "Edit" }));
      await user.type(await editor(), " always");
      let late = (_settings: ConciergeChatSettings) => {};
      rs.mocked(getChatSettings).mockReturnValueOnce(
        new Promise((resolve) => {
          late = resolve;
        }),
      );
      refreshChatSettings(client, "topic-1");
      await waitFor(() => expect(client.isFetching()).toBe(1));
      holds("Use metric units always");
      await user.click(screen.getByRole("button", { name: "Save" }));
      expect(await screen.findByText("Use metric units always")).toBeTruthy();
      late(settings());
      await waitFor(() => expect(client.isFetching()).toBe(0));
      expect(screen.getByText("Use metric units always")).toBeTruthy();
    });

    it("keeps a saved memory over a folder change that answers after it", async () => {
      const user = userEvent.setup();
      show();
      const layer = await openFolders(user);
      let late = (_settings: ConciergeChatSettings) => {};
      rs.mocked(updateChatSettings).mockReturnValueOnce(
        new Promise((resolve) => {
          late = resolve;
        }),
      );
      await user.click(within(layer).getAllByRole("button", { name: /^Remove/ })[0] as HTMLElement);
      await openMemory(user);
      await user.click(screen.getByRole("button", { name: "Edit" }));
      await user.type(await editor(), " always");
      await user.click(screen.getByRole("button", { name: "Save" }));
      expect(await screen.findByText("Use metric units always")).toBeTruthy();
      // No later read puts it right.
      rs.mocked(getChatSettings).mockReturnValue(new Promise(() => {}));
      late(settings({ workingFolders: [{ kind: "project", path: "garden" }] }));
      await screen.findByRole("button", { name: "Working folders: garden" });
      await waitFor(() =>
        expect(
          client.getQueryData<ConciergeChatSettings>(["chat-settings", "topic-1"])?.workingFolders,
        ).toHaveLength(1),
      );
      expect(screen.getByText("Use metric units always")).toBeTruthy();
    });

    it("edits the file as it is when Edit is pressed, and keeps its title line", async () => {
      const user = userEvent.setup();
      holds("# Kyoto trip\n\nOld");
      show();
      await openMemory(user);
      await screen.findByText("Old");
      holds("# Kyoto trip\n\nNew");
      await user.click(screen.getByRole("button", { name: "Edit" }));
      const field = (await editor()) as HTMLTextAreaElement;
      expect(field.value).toBe("New");
      expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(
        true,
      );
      await user.type(field, " and more");
      await user.click(screen.getByRole("button", { name: "Save" }));
      expect(await screen.findByText("New and more")).toBeTruthy();
      expect(screen.getByText("Saved")).toBeTruthy();
      expect(puts).toEqual([
        {
          path: "memory/chats/topic-1.md",
          content: "# Kyoto trip\n\nNew and more\n",
          commit: false,
        },
      ]);
    });

    it("writes the first note of an empty memory, titled with the chat's name", async () => {
      const user = userEvent.setup();
      holds("");
      show();
      await openMemory(user);
      await user.click(await screen.findByRole("button", { name: "Write the first note" }));
      await user.type(await editor(), "Ask first");
      await user.keyboard("{Control>}{Enter}{/Control}");
      expect(await screen.findByText("Ask first")).toBeTruthy();
      expect(puts[0]?.content).toBe(`# ${settings().name}\n\nAsk first\n`);
    });

    it("titles the first note of a topic that has no name yet", async () => {
      const user = userEvent.setup();
      rs.mocked(getChatSettings).mockResolvedValue(
        settings({ name: "", memory: { path: "memory/chats/topic-1.md", content: "" } }),
      );
      show();
      await openMemory(user);
      await user.click(await screen.findByRole("button", { name: "Write the first note" }));
      await user.type(await editor(), "Ask first");
      await user.click(screen.getByRole("button", { name: "Save" }));
      await screen.findByText("Ask first");
      expect(puts[0]?.content).toMatch(/^# \S.*\n\nAsk first\n$/);
    });

    it("opens again on unsaved text, and Cancel drops it", async () => {
      const user = userEvent.setup();
      show();
      await openMemory(user);
      await user.click(await screen.findByRole("button", { name: "Edit" }));
      await user.type(await editor(), " always");
      await user.keyboard("{Escape}");
      expect(screen.queryByRole("textbox")).toBeNull();
      expect(isReloadHeld()).toBe(true);
      await openMemory(user);
      expect(((await editor()) as HTMLTextAreaElement).value).toBe("Use metric units always");
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect(isReloadHeld()).toBe(false);
      expect(await screen.findByText("Use metric units")).toBeTruthy();
      await openMemory(user);
      await openMemory(user);
      expect(await screen.findByText("Use metric units")).toBeTruthy();
      expect(screen.queryByRole("textbox")).toBeNull();
      expect(puts).toEqual([]);
    });

    it("saves a draft it opens on again after the read failed", async () => {
      const user = userEvent.setup();
      show();
      await openMemory(user);
      await user.click(await screen.findByRole("button", { name: "Edit" }));
      await user.type(await editor(), " always");
      await user.keyboard("{Escape}");
      rs.mocked(getChatSettings).mockRejectedValue(new Error("offline"));
      await openMemory(user);
      await editor();
      await user.click(screen.getByRole("button", { name: "Save" }));
      expect(await screen.findByText("Use metric units always")).toBeTruthy();
      expect(isReloadHeld()).toBe(false);
    });

    it("titles a file that has no title line, so a heading typed first stays shown", async () => {
      const user = userEvent.setup();
      show();
      await openMemory(user);
      await user.click(await screen.findByRole("button", { name: "Edit" }));
      await user.clear(await editor());
      await user.type(await editor(), "# Ask first");
      await user.click(screen.getByRole("button", { name: "Save" }));
      expect(await screen.findByRole("heading", { name: "Ask first" })).toBeTruthy();
    });

    it("reads line endings as a text field does", () => {
      expect(splitMemory("# Trip\r\n\r\none\r\ntwo\r\n").text).toBe("one\ntwo");
    });

    it("keeps the first line's indent", () => {
      const { title, text } = splitMemory("# Trip\n\n    first\n    second\n");
      expect(text).toBe("    first\n    second");
      expect(joinMemory({ title, text })).toBe("# Trip\n\n    first\n    second\n");
    });

    it("keeps what was typed when the save fails", async () => {
      const user = userEvent.setup();
      answer = async () => new Response(null, { status: 500 });
      show();
      await openMemory(user);
      await user.click(await screen.findByRole("button", { name: "Edit" }));
      await user.type(await editor(), "!");
      await user.click(screen.getByRole("button", { name: "Save" }));
      expect((await screen.findByRole("alert")).textContent).toBe("Failed to save the memory");
      expect(((await editor()) as HTMLTextAreaElement).value).toBe("Use metric units!");
      await user.click(screen.getByRole("button", { name: "Cancel" }));
    });
  });

  it("marks a chat off the default, and goes back to it by picking Auto", async () => {
    const dot = () => document.querySelector("[data-quick-model-dot]");
    show();
    expect(dot()).toBeNull();
    cleanup();
    show({ model: { value: "anthropic/claude-sonnet-5-5", onChange: rs.fn() } });
    expect(dot()).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /^Model: Sonnet 5.5, not your default$/ }),
    ).toBeTruthy();
    cleanup();
    // On Rome credits a Claude pick runs a GPT model.
    const sonnet = { value: "anthropic/claude-sonnet-5-5", onChange: rs.fn() };
    show({ model: { ...sonnet, nextModel: "gpt-6-luna" } });
    expect(
      screen.getByRole("button", { name: /^Model: Sonnet 5.5 · GPT-6 Luna, not your default$/ })
        .textContent,
    ).toBe("Sonnet 5.5 · GPT-6 Luna");
    cleanup();
    // Kept on a provider with no model stored: its pick reads Auto.
    const user = userEvent.setup();
    const onChange = rs.fn();
    show({ model: { value: "auto", onChange, autoModel: null, keptOn: "On ChatGPT" } });
    expect(dot()).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Model: On ChatGPT, not your default" }));
    await user.click(await screen.findByRole("option", { name: /^Auto/ }));
    expect(onChange).toHaveBeenCalledWith("auto");
  });

  it("reads the outputs as their entry is pointed at, before it opens", async () => {
    const user = userEvent.setup();
    const reads = rs
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => Response.json({ outputs: [], indexing: false }));
    show();
    await foldersEntry();
    expect(reads).not.toHaveBeenCalled();
    await user.hover(screen.getByRole("button", { name: "Outputs" }));
    expect(reads).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    reads.mockRestore();
  });

  it("has no Tasks and Outputs in a chat on a connection", async () => {
    show({ onOpenTasks: undefined, onOpenOutputs: undefined });
    await screen.findByText("rome");
    const bar = screen.getByRole("toolbar");
    expect(
      within(bar)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Model: Auto · Opus 5.6", "Working folders: rome, garden", "Memory"]);
  });

  it("picks a model by keyboard with no search field, from the whole list too", async () => {
    const user = userEvent.setup();
    const props = show();
    await user.click(screen.getByRole("button", { name: /^Model:/ }));
    const list = await screen.findByRole("listbox");
    expect(screen.queryByRole("combobox")).toBeNull();
    // Five models, and the row that shows the rest.
    const few = within(list).getAllByRole("option").length;
    expect(few).toBe(6);
    await user.click(within(list).getByRole("option", { name: /Show all/ }));
    expect(within(list).getAllByRole("option").length).toBeGreaterThan(few);
    await user.keyboard("{Home}{ArrowDown}{Enter}");
    expect(props.model?.onChange).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("keeps a pick from far down the list among the five models it shows", async () => {
    const user = userEvent.setup();
    const last = LARGE_MODEL_OPTIONS[LARGE_MODEL_OPTIONS.length - 1]!;
    show({ model: { value: last.id, onChange: rs.fn() } });
    await user.click(screen.getByRole("button", { name: /^Model:/ }));
    const rows = within(await screen.findByRole("listbox")).getAllByRole("option");
    expect(rows).toHaveLength(6);
    expect(rows[0]!.textContent).toContain("Auto");
    expect(rows[4]!.textContent).toBe(modelOptionLabel(last, "Auto"));
  });

  it("opens a task beside the chat, and the whole list from the foot", async () => {
    groups = [{ key: "active", items: [task("run", "active", "Book a table")] }];
    const user = userEvent.setup();
    const props = show();
    await user.click(screen.getByRole("button", { name: "Tasks" }));
    await user.click(await screen.findByRole("link", { name: /Book a table/ }));
    expect(props.onOpenTask).toHaveBeenCalledWith("chat-run", "Book a table");
    await user.click(screen.getByRole("button", { name: "Tasks" }));
    await user.click(await screen.findByRole("button", { name: "All tasks" }));
    expect(props.onOpenTasks).toHaveBeenCalledTimes(1);
  });

  it("shows daily briefs and a followed mailbox as the task list does, opening nothing", async () => {
    groups = [
      {
        key: "scheduled",
        items: [
          briefs,
          {
            kind: "follow",
            source: "google",
            label: "Gmail",
            target: "ada@example.com",
            state: "active",
            digestTimes: [],
            nextAt: null,
          },
        ],
      },
    ];
    const user = userEvent.setup();
    show();
    await user.click(screen.getByRole("button", { name: "Tasks" }));
    const layer = within(await screen.findByRole("dialog", { name: "Tasks" }));
    expect(layer.getAllByRole("listitem").map((row) => row.textContent)).toEqual([
      expect.stringMatching(/^Daily briefsDaily at 9:00/),
      "ada@example.comGmail",
    ]);
    expect(layer.queryByRole("link")).toBeNull();
  });

  it("names the first working folder and counts the others, by the last part of a path", async () => {
    const holds = (workingFolders: ConciergeChatSettings["workingFolders"]) =>
      rs.mocked(getChatSettings).mockResolvedValue(settings({ workingFolders }));
    const mac = {
      kind: "device" as const,
      deviceId: "mac-1",
      deviceName: "Mac",
      platform: null,
      path: "/Users/ray/code/Rome",
    };
    holds([mac, { kind: "project", path: "garden" }]);
    show();
    expect((await screen.findByText("Rome")).closest("button")?.textContent).toBe("Rome+1");
    cleanup();
    client.clear();
    holds([mac]);
    show();
    expect((await screen.findByText("Rome")).closest("button")?.textContent).toBe("Rome");
    cleanup();
    client.clear();
    holds([]);
    show();
    // Not offered before the list is read.
    expect(screen.queryByText("Add folder")).toBeNull();
    expect(await screen.findByText("Add folder")).toBeTruthy();
  });

  it("follows a folder removed in its layer, and one added elsewhere", async () => {
    const server = serve(["rome"]);
    const user = userEvent.setup();
    show();
    const layer = await openFolders(user);
    await user.click(await within(layer).findByRole("button", { name: "Remove rome" }));
    await within(layer).findByText("Saved");
    expect((await foldersEntry()).textContent).toBe("Add folder");
    server.paths = ["garden"];
    refreshChatSettings(client, "topic-1");
    await waitFor(async () => expect((await foldersEntry()).textContent).toBe("garden"));
  });

  it("reads the folders again when the chat is opened again right away", async () => {
    const server = serve(["rome"]);
    show();
    await screen.findByText("rome");
    cleanup();
    server.paths = ["garden"];
    show();
    expect(await screen.findByText("garden")).toBeTruthy();
  });

  it("drops a first read that started before a change", async () => {
    let answerOld = (_old: ConciergeChatSettings) => {};
    rs.mocked(getChatSettings).mockReturnValueOnce(new Promise((resolve) => (answerOld = resolve)));
    show();
    await waitFor(() => expect(getChatSettings).toHaveBeenCalledTimes(1));
    rs.mocked(getChatSettings).mockResolvedValue(
      settings({ workingFolders: [{ kind: "project", path: "kitchen" }] }),
    );
    refreshChatSettings(client, "topic-1");
    answerOld(settings({ workingFolders: [] }));
    expect(await screen.findByText("kitchen")).toBeTruthy();
    expect(screen.queryByText("Add folder")).toBeNull();
  });

  it("holds only the working folders, with no name and no owner", async () => {
    rs.mocked(getChatSettings).mockResolvedValue(settings({ owner: "ada@example.com" }));
    const user = userEvent.setup();
    show();
    const layer = await openFolders(user);
    await within(layer).findByRole("button", { name: "Remove rome" });
    expect(within(layer).queryByRole("textbox")).toBeNull();
    expect(within(layer).queryByText(/ada@example.com/)).toBeNull();
  });

  // The server's list, which someone else may change while the layer is open.
  const serve = (paths: string[]) => {
    const folder = (path: string) => ({ kind: "project" as const, path });
    const server = { paths };
    const answer = () => settings({ workingFolders: server.paths.map(folder) });
    rs.mocked(getChatSettings).mockImplementation(async () => answer());
    rs.mocked(updateChatSettings).mockImplementation(async (_id, update) => {
      if (update.workingFolders) {
        const expected = update.expectedWorkingFolders?.map((item) => item.path);
        if (expected?.join() !== server.paths.join()) {
          throw new ChatApiError("changed", 409, { code: "conflict" });
        }
        server.paths = update.workingFolders.map((item) => item.path);
      }
      return answer();
    });
    return server;
  };

  it("stores folders removed one right after another", async () => {
    const server = serve(["rome", "garden", "kitchen"]);
    const user = userEvent.setup();
    show();
    await openFolders(user);
    await user.click(await screen.findByRole("button", { name: "Remove rome" }));
    await user.click(screen.getByRole("button", { name: "Remove garden" }));
    await waitFor(() => expect(server.paths).toEqual(["kitchen"]));
  });

  it("keeps a folder someone else added meanwhile", async () => {
    const server = serve(["rome", "garden"]);
    const user = userEvent.setup();
    show();
    await openFolders(user);
    const remove = await screen.findByRole("button", { name: "Remove rome" });
    server.paths = ["rome", "garden", "kitchen"];
    await user.click(remove);
    expect(await screen.findByRole("button", { name: "Remove kitchen" })).toBeTruthy();
    expect(server.paths).toEqual(["garden", "kitchen"]);
  });

  it("saves in order when the chat is left and opened again during a save", async () => {
    const server = serve(["rome", "garden"]);
    const user = userEvent.setup();
    show();
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const patch = rs.mocked(updateChatSettings).getMockImplementation()!;
    rs.mocked(updateChatSettings).mockImplementationOnce(async (id, update) => {
      await held;
      return patch(id, update);
    });
    await openFolders(user);
    await user.click(await screen.findByRole("button", { name: "Remove rome" }));
    await user.click(screen.getByRole("button", { name: "Remove garden" }));
    cleanup();
    show();
    expect(server.paths).toEqual(["rome", "garden"]);
    release();
    expect(await screen.findByText("Add folder")).toBeTruthy();
    expect(server.paths).toEqual([]);
  });

  it("adds a project made meanwhile to the folders as they are then", async () => {
    const server = serve(["rome"]);
    const user = userEvent.setup();
    let made = (_project: Awaited<ReturnType<typeof createProject>>) => {};
    rs.mocked(createProject).mockReturnValue(new Promise((resolve) => (made = resolve)));
    show();
    await openFolders(user);
    await user.click(await screen.findByRole("button", { name: "Add folder" }));
    await user.click(await screen.findByText("Create project"));
    await user.type(await screen.findByPlaceholderText(/name/i), "garden{Enter}");
    await waitFor(() => expect(createProject).toHaveBeenCalledWith("garden"));
    server.paths = ["rome", "docs"];
    made({ name: "garden", path: "/projects/garden" } as never);
    await waitFor(() => expect(server.paths).toEqual(["rome", "docs", "garden"]));
  });

  it("names a device folder by its last segment and device, with the whole path as its title", async () => {
    rs.mocked(getChatSettings).mockResolvedValue(
      settings({
        workingFolders: [
          {
            kind: "device",
            deviceId: "mac-1",
            deviceName: "Mac",
            platform: "macos",
            path: "/Users/ray/code/rome",
          },
        ],
      }),
    );
    const user = userEvent.setup();
    show();
    await openFolders(user);
    const cell = await screen.findByText("rome · Mac");
    expect(cell.getAttribute("title")).toBe("/Users/ray/code/rome on Mac");
  });

  it("puts a folder back when its removal fails, and says why", async () => {
    const user = userEvent.setup();
    show();
    await openFolders(user);
    rs.mocked(updateChatSettings).mockRejectedValue(new Error("offline"));
    await user.click(await screen.findByRole("button", { name: "Remove rome" }));
    expect((await screen.findByRole("alert")).textContent).toBe("offline");
    expect(screen.getByRole("button", { name: "Remove rome" })).toBeTruthy();
  });

  it("changes nothing for someone who may not", async () => {
    rs.mocked(getChatSettings).mockResolvedValue(settings({ canEdit: false }));
    const user = userEvent.setup();
    show();
    const layer = await openFolders(user);
    await within(layer).findByText("rome");
    expect(within(layer).queryByRole("button")).toBeNull();
  });
});

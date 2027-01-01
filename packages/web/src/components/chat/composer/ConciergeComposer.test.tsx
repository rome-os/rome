// @rstest-environment jsdom
import { createRef } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import i18n from "@/i18n";
import type { ChatComposerHandle, ChatComposerSnapshot } from "../ChatComposer";
import { ConciergeComposer, type ConciergeComposerProps } from "./ConciergeComposer";
import { COARSE_POINTER_QUERY, PHONE_WIDE } from "@/lib/media-query";
import { ReplyDraftHarness } from "../reply/reply-draft-harness";
import type { DraftComment, ReplyTarget } from "../reply/reply-draft";

/** The model `/api/ai-tools/default` says a new chat on Auto runs. */
let autoModel: string | null = null;

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
  autoModel = null;
});

function renderComposer(
  props: Partial<ConciergeComposerProps> = {},
  reply?: ReplyTarget,
  ref?: React.Ref<ChatComposerHandle>,
  comments?: Omit<DraftComment, "id">[],
  extraRoutes: Record<string, () => Response> = {},
) {
  rs.spyOn(globalThis, "fetch").mockImplementation(
    (async (input: RequestInfo | URL) =>
      ({
        "/api/skills": () =>
          Response.json({
            skills: [
              {
                name: "@ray/scoped-app:identity_probe",
                localName: "identity_probe",
                description: "Scoped identity probe",
                tools: [],
                ownerType: "app",
                ownerId: "@ray/scoped-app",
                ownerLabel: "Scoped App",
                ownerDescription: "Scoped app test fixture",
                iconUrl: null,
              },
            ],
          }),
        "/api/settings": () =>
          Response.json({
            webchatReasoningEffort: "low",
          }),
        "/api/ai-tools/default": () =>
          Response.json({
            defaultProvider: {
              provider: "anthropic",
              signedIn: { anthropic: true, openai: true, rome_credits: false },
              autoModel,
            },
          }),
        ...extraRoutes,
      })[new URL(String(input), "http://rome.test").pathname]?.() ??
      Response.json({}, { status: 404 })) as typeof fetch,
  );
  const onSend = rs.fn(async (_snapshot: ChatComposerSnapshot) => {});
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const tree = (next: Partial<ConciergeComposerProps>) => (
    <QueryClientProvider client={client}>
      <ReplyDraftHarness initial={reply} comments={comments}>
        <ConciergeComposer ref={ref} onSend={onSend} {...next} />
      </ReplyDraftHarness>
    </QueryClientProvider>
  );
  const view = render(tree(props));
  return {
    onSend,
    rerenderWith: (next: Partial<ConciergeComposerProps>) => view.rerender(tree(next)),
  };
}

describe("ConciergeComposer", () => {
  it("says a topic chat's name in its placeholder, and follows a rename", () => {
    const { rerenderWith } = renderComposer({ chatName: "Trip to Lisbon" });
    expect(screen.getByPlaceholderText("Message in Trip to Lisbon")).toBeTruthy();
    rerenderWith({ chatName: "Lisbon flights" });
    expect(screen.getByPlaceholderText("Message in Lisbon flights")).toBeTruthy();
  });

  it("offers a suggestion that Tab or the right arrow puts in the empty field, and never sends", async () => {
    const { onSend } = renderComposer({ suggestion: "run the tests" });
    const box = screen.getByPlaceholderText("run the tests") as HTMLTextAreaElement;
    const offered = () => document.querySelector("[data-prompt-suggestion]");
    expect(offered()?.textContent).toBe("run the testsTab");
    fireEvent.keyDown(box, { key: "Enter" });
    fireEvent.keyDown(box, { key: "Tab", shiftKey: true });
    expect(box.value).toBe("");
    fireEvent.change(box, { target: { value: "no" } });
    expect(offered()).toBeNull();
    fireEvent.keyDown(box, { key: "Tab" });
    expect(box.value).toBe("no");
    for (const key of ["Tab", "ArrowRight"]) {
      fireEvent.change(box, { target: { value: "" } });
      expect(offered()).not.toBeNull();
      fireEvent.keyDown(box, { key });
      await waitFor(() => expect(box.value).toBe("run the tests"));
      expect(offered()).toBeNull();
    }
    expect(onSend).not.toHaveBeenCalled();
  });

  it("offers a suggestion on a touch screen with a button, which fills the field and opens no keyboard", async () => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (query: string) => ({
        matches: query === COARSE_POINTER_QUERY,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    });
    try {
      const { onSend } = renderComposer({ suggestion: "run the tests" });
      const box = screen.getByPlaceholderText("run the tests") as HTMLTextAreaElement;
      expect(document.querySelector("[data-prompt-suggestion]")?.textContent).toBe("run the tests");
      fireEvent.click(screen.getByRole("button", { name: "Use suggestion" }));
      await waitFor(() => expect(box.value).toBe("run the tests"));
      expect(document.activeElement).not.toBe(box);
      expect(screen.queryByRole("button", { name: "Use suggestion" })).toBeNull();
      // The second tap of a double tap lands on what took the button's place.
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      expect(onSend).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, "matchMedia");
    }
  });

  it("keeps the plain placeholder without a chat name", () => {
    renderComposer({ chatName: null });
    expect(screen.getByPlaceholderText("Message")).toBeTruthy();
  });

  it.each([
    null,
    "Trip to Lisbon",
  ])("changes only the placeholder while focused, preserving the %s draft and input", async (chatName) => {
    const { rerenderWith, onSend } = renderComposer({ chatName });
    const box = screen.getByRole("textbox");
    const original = box.getAttribute("placeholder");
    fireEvent.input(box, { target: { value: "Unsent draft" } });
    rerenderWith({ chatName, placeholder: "Message in thread" });
    expect(screen.getByPlaceholderText("Message in thread")).toBe(box);
    expect((box as HTMLTextAreaElement).value).toBe("Unsent draft");
    expect(screen.queryByRole("button", { name: "Cancel reply" })).toBeNull();
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(onSend.mock.calls[0][0].replyTo).toBeUndefined();
    expect(screen.queryByRole("button", { name: "Cancel reply" })).toBeNull();
    rerenderWith({ chatName });
    expect(screen.getByRole("textbox")).toBe(box);
    expect(box.getAttribute("placeholder")).toBe(original);
  });

  it("picks a scoped skill, sends a chip-only turn, and clears the chip", async () => {
    const { onSend } = renderComposer();
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.input(box, { target: { value: "/@ray/scoped-app:identity_probe" } });
    expect(await screen.findByText("Scoped App")).toBeTruthy();
    fireEvent.mouseDown(screen.getByText("/identity_probe"));
    expect(screen.getByRole("button", { name: "Remove skill" })).toBeTruthy();
    expect(box.value).toBe("");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][0]).toMatchObject({
      text: "",
      skillName: "@ray/scoped-app:identity_probe",
    });
    expect(screen.queryByRole("button", { name: "Remove skill" })).toBeNull();
  });

  it("navigates the slash menu with arrows, accepts with Enter, and removes the chip with its button", async () => {
    const { onSend } = renderComposer();
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    await userEvent.type(box, "/");
    await screen.findByText("/identity_probe");
    await userEvent.keyboard("{ArrowDown}{ArrowUp}{ArrowRight}{ArrowLeft}{ArrowRight}{Enter}");
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Remove skill" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Remove skill" }));
    expect(screen.queryByRole("button", { name: "Remove skill" })).toBeNull();
  });

  describe("the devices an @ offers", () => {
    const devices = [
      { id: "tower", name: "Tower", platform: "linux", status: "not_connected" },
      { id: "pixel-a", name: "Pixel", platform: "android", status: "connected" },
      { id: "pixel-b", name: "Pixel", platform: "android", status: "connected" },
      { id: "mac", name: "MacBook Pro", platform: "macos", status: "connected" },
    ];
    const routes = {
      "/api/devices/last": () => Response.json({ devices }),
      "/api/devices": () => Response.json({ connection: "online", devices }),
    };
    const open = (props?: Partial<ConciergeComposerProps>) => {
      const view = renderComposer(props, undefined, undefined, undefined, routes);
      const box = screen.getByRole("textbox") as HTMLTextAreaElement;
      const drawn = () =>
        [...document.querySelectorAll("[data-device-block]")].map((block) =>
          block.textContent?.replace(/[\u2003\u2060]/g, "").trim(),
        );
      const sent = async (count = 1) => {
        await waitFor(() => expect(view.onSend).toHaveBeenCalledTimes(count));
        return view.onSend.mock.calls[count - 1][0].text;
      };
      return { ...view, box, drawn, sent };
    };
    const clipboard = (type: string, text = "") => {
      const data = { "text/plain": text };
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, {
        clipboardData: {
          files: [],
          types: [],
          items: [],
          getData: () => data["text/plain"],
          setData: (_type: string, value: string) => {
            data["text/plain"] = value;
          },
        },
      });
      return { event, data };
    };

    it("lists connected devices first and sends the picked one as its link", async () => {
      const { onSend, box, drawn, sent } = open();
      await userEvent.type(box, "把文件放到@");
      const options = await screen.findAllByRole("option");
      expect(options.map((option) => option.textContent)).toEqual([
        "MacBook Pro",
        "Pixel",
        "Pixel",
        "Tower",
      ]);
      await userEvent.keyboard("{Enter}");
      expect(onSend).not.toHaveBeenCalled();
      expect(drawn()).toEqual(["MacBook\u00a0Pro"]);
      expect(box.value).not.toContain("@");
      expect(screen.queryByRole("listbox")).toBeNull();
      await userEvent.keyboard("{Enter}");
      expect(await sent()).toBe("把文件放到[@MacBook Pro](#rome-device=mac)");
    });

    it("sends a device right after a ! as a link, not as an image", async () => {
      const { box, sent } = open();
      await userEvent.type(box, "Use @mac");
      await screen.findByRole("listbox");
      await userEvent.keyboard("{Enter}");
      await userEvent.type(box, "!", { initialSelectionStart: 4, initialSelectionEnd: 4 });
      expect(box.value.startsWith("Use !\u2003")).toBe(true);
      await userEvent.keyboard("{Enter}");
      expect(await sent()).toBe("Use ! [@MacBook Pro](#rome-device=mac)");
    });

    it("filters by name and tells two devices with one name apart", async () => {
      const { box, drawn, sent } = open();
      await userEvent.type(box, "@pix");
      expect(await screen.findAllByRole("option")).toHaveLength(2);
      await userEvent.keyboard("{Tab}");
      await userEvent.keyboard("to @pix");
      await screen.findAllByRole("option");
      await userEvent.keyboard("{ArrowDown}{Enter}");
      expect(drawn()).toEqual(["Pixel", "Pixel"]);
      await userEvent.keyboard("{Enter}");
      expect(await sent()).toBe("[@Pixel](#rome-device=pixel-a) to [@Pixel](#rome-device=pixel-b)");
    });

    it("leaves an @ that names no device as text, and Enter sends it", async () => {
      const { box, sent } = open();
      await userEvent.type(box, "@");
      await screen.findByRole("listbox");
      await userEvent.type(box, "someone");
      expect(screen.queryByRole("listbox")).toBeNull();
      await userEvent.keyboard("{Enter}");
      expect(await sent()).toBe("@someone");
    });

    it("stays closed after Escape until another @", async () => {
      const { box } = open();
      await userEvent.type(box, "@");
      await screen.findByRole("listbox");
      await userEvent.keyboard("{Escape}");
      await userEvent.type(box, "mac");
      expect(screen.queryByRole("listbox")).toBeNull();
      await userEvent.type(box, " @");
      expect(await screen.findByRole("listbox")).toBeTruthy();
    });

    it("deletes a picked device whole and keeps the cursor out of it", async () => {
      const { box, drawn } = open();
      await userEvent.type(box, "to @mac");
      await screen.findByRole("listbox");
      await userEvent.keyboard("{Enter}");
      const end = box.value.length - 1;
      act(() => {
        box.setSelectionRange(end - 3, end - 3);
        document.dispatchEvent(new Event("selectionchange"));
      });
      expect(box.selectionStart).toBe(end);
      act(() => {
        const event = new InputEvent("beforeinput", {
          inputType: "deleteContentBackward",
          bubbles: true,
          cancelable: true,
        });
        box.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
      });
      expect(box.value).toBe("to  ");
      expect(drawn()).toEqual([]);
    });

    it("moves past a device with a long name when a word move lands in it", async () => {
      const { box } = open();
      await userEvent.type(box, "to @mac");
      await screen.findByRole("listbox");
      await userEvent.keyboard("{Enter}");
      const end = box.value.length - 1;
      const land = (at: number) =>
        act(() => {
          box.setSelectionRange(at, at);
          document.dispatchEvent(new Event("selectionchange"));
        });
      land(end);
      await userEvent.keyboard("{Control}");
      land(end - 5);
      expect(box.selectionStart).toBe("to ".length);
      land("to ".length + 4);
      expect(box.selectionStart).toBe(end);
      act(() => void box.dispatchEvent(new Event("pointerdown", { bubbles: true })));
      land(end - 5);
      expect(box.selectionStart).toBe(end);
    });

    it("leaves what an undo brings back of a device alone", async () => {
      const { box } = open();
      await userEvent.type(box, "to @mac");
      await screen.findByRole("listbox");
      await userEvent.keyboard("{Enter}");
      const part = box.value.slice(0, -6);
      const put = (inputType: string) =>
        act(() => {
          box.setRangeText(part, 0, box.value.length, "end");
          box.dispatchEvent(new InputEvent("input", { inputType, bubbles: true }));
        });
      put("historyUndo");
      expect(box.value).toBe(part);
      put("deleteContentBackward");
      expect(box.value).toBe("to ");
    });

    it("keeps a device first in the field when a skill is picked before it", async () => {
      const skill = {
        name: "notes:tidy",
        localName: "tidy",
        ownerId: "notes",
        ownerType: "app",
        ownerLabel: "Notes",
        description: "Tidy notes",
      };
      const view = renderComposer(undefined, undefined, undefined, undefined, {
        ...routes,
        "/api/skills": () => Response.json({ skills: [skill] }),
      });
      const box = screen.getByRole("textbox") as HTMLTextAreaElement;
      await userEvent.type(box, "@mac");
      await screen.findByRole("listbox");
      await userEvent.keyboard("{Enter}");
      await userEvent.type(box, "/ti", { initialSelectionStart: 0, initialSelectionEnd: 0 });
      await userEvent.click(await screen.findByText("/tidy"));
      await screen.findByRole("button", { name: "Remove skill" });
      await userEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(view.onSend).toHaveBeenCalledOnce());
      expect(view.onSend.mock.calls[0][0].text).toBe("[@MacBook Pro](#rome-device=mac)");
    });

    it("offers no devices for the @ of a scoped skill or a web address", async () => {
      const { box } = open();
      await userEvent.type(box, "@");
      await screen.findByRole("listbox");
      for (const text of ["/@", "https://example.com/@"]) {
        await userEvent.clear(box);
        await userEvent.type(box, text);
        expect(screen.queryByRole("listbox", { name: "Devices" })).toBeNull();
      }
    });

    it("copies a picked device as @name, and pastes a device's link as that text", async () => {
      const { box, drawn } = open();
      await userEvent.type(box, "to @mac");
      await screen.findByRole("listbox");
      await userEvent.keyboard("{Enter}");
      box.select();
      const cut = clipboard("cut");
      act(() => void box.dispatchEvent(cut.event));
      expect(cut.data["text/plain"]).toBe("to @MacBook Pro ");
      expect(box.value).toBe("");
      act(() => void box.dispatchEvent(clipboard("paste", "[@Mac](#rome-device=mac) hi").event));
      expect(box.value).toBe("@Mac hi");
      expect(drawn()).toEqual([]);
    });

    it("opens a page on a phone, for a just typed @ only", async () => {
      rs.stubGlobal("matchMedia", (query: string) => ({
        matches: query === PHONE_WIDE,
        addEventListener: () => {},
        removeEventListener: () => {},
      }));
      try {
        const { box, drawn, sent } = open();
        await userEvent.type(box, "to @");
        await screen.findByRole("dialog", { name: "Choose a device" });
        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        expect(box.value).toBe("to @");
        expect(document.activeElement).toBe(box);
        await userEvent.keyboard("m{Backspace}");
        expect(screen.queryByRole("dialog")).toBeNull();

        await userEvent.keyboard("{Backspace}@");
        await userEvent.click(await screen.findByRole("button", { name: "Tower" }));
        expect(document.activeElement).toBe(box);
        expect(drawn()).toEqual(["Tower"]);
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        await userEvent.click(screen.getByRole("button", { name: "Send" }));
        expect(await sent()).toBe("to [@Tower](#rome-device=tower)");
      } finally {
        rs.unstubAllGlobals();
      }
    });

    it.each([
      "deleted",
      "sent",
    ])("opens no page on a phone for an @ %s before the devices are read", async (gone) => {
      rs.stubGlobal("matchMedia", (query: string) => ({
        matches: query === PHONE_WIDE,
        addEventListener: () => {},
        removeEventListener: () => {},
      }));
      let answer = () => {};
      const read = new Promise<void>((resolve) => {
        answer = resolve;
      });
      const wait = async (response: () => Response) => {
        await read;
        return response();
      };
      try {
        const view = renderComposer(undefined, undefined, undefined, undefined, {
          "/api/devices/last": () => wait(routes["/api/devices/last"]),
          "/api/devices": () => wait(routes["/api/devices"]),
        });
        const box = screen.getByRole("textbox") as HTMLTextAreaElement;
        await userEvent.type(box, "to @");
        if (gone === "deleted") await userEvent.keyboard("{Backspace}");
        else {
          await userEvent.click(screen.getByRole("button", { name: "Send" }));
          await waitFor(() => expect(view.onSend).toHaveBeenCalledOnce());
        }
        await act(async () => {
          answer();
          await new Promise((resolve) => setTimeout(resolve, 50));
        });
        expect(screen.queryByRole("dialog")).toBeNull();
        await userEvent.type(box, "@");
        await screen.findByRole("dialog", { name: "Choose a device" });
      } finally {
        rs.unstubAllGlobals();
      }
    });

    it("has no devices in a plain text box and reads none", async () => {
      const { box } = open({ textOnly: true });
      await userEvent.type(box, "@");
      expect(screen.queryByRole("listbox")).toBeNull();
      const read = rs.mocked(fetch).mock.calls.map(([input]) => String(input));
      expect(read.some((url) => url.includes("/api/devices"))).toBe(false);
    });

    it("puts back the text and the picked device when a send fails", async () => {
      const onSend = rs.fn(async (_snapshot: ChatComposerSnapshot): Promise<void> => {
        throw new Error("offline");
      });
      const { box, drawn } = open({ onSend });
      await userEvent.type(box, "@mac");
      await screen.findByRole("listbox");
      await userEvent.keyboard("{Enter}{Enter}");
      await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
      await waitFor(() => expect(drawn()).toEqual(["MacBook\u00a0Pro"]));
      await userEvent.keyboard("{Enter}");
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
      const sent = onSend.mock.calls.map(([snapshot]) => snapshot);
      expect(sent[1].text).toBe("[@MacBook Pro](#rome-device=mac)");
      expect(sent[1].inputId).toBe(sent[0].inputId);
    });
  });

  it("dismisses the slash menu with Escape and ignores file paths", async () => {
    renderComposer();
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    await userEvent.type(box, "/");
    await screen.findByText("/identity_probe");
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByText("/identity_probe")).toBeNull();
    fireEvent.input(box, { target: { value: "/etc/hosts" } });
    expect(screen.queryByText("/identity_probe")).toBeNull();
  });

  it("preserves task text after the cursor when accepting a slash skill", async () => {
    const { onSend } = renderComposer();
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.input(box, { target: { value: "/identity_probe inspect this" } });
    box.setSelectionRange(15, 15);
    fireEvent.select(box);
    await screen.findByText("/identity_probe");
    fireEvent.mouseDown(screen.getByText("/identity_probe"));
    expect(box.value).toBe("inspect this");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend.mock.calls[0][0]).toMatchObject({
      text: "inspect this",
      skillName: "@ray/scoped-app:identity_probe",
    });
  });

  it("supports programmatic selection and restores a selected skill after a failed send", async () => {
    const ref = createRef<ChatComposerHandle>();
    const onSend = rs.fn().mockRejectedValueOnce(new Error("failed")).mockResolvedValue(undefined);
    renderComposer({ onSend }, undefined, ref);
    act(() => ref.current?.setSkillSelection({ name: "@ray/scoped-app:identity_probe" }));
    await screen.findByRole("button", { name: "Remove skill" });
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByRole("button", { name: "Remove skill" });
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(onSend.mock.calls[0][0]).toEqual(onSend.mock.calls[1][0]);
  });

  it.each([
    [false, true],
    [true, false],
  ])("hides Stop when streaming=%s and a handler is present=%s", (isStreaming, hasHandler) => {
    renderComposer({ isStreaming, onStop: hasHandler ? rs.fn() : undefined });
    expect(screen.queryByRole("button", { name: "Stop generating" })).toBeNull();
  });

  it("stops without sending, and keeps the draft and Send available while running", async () => {
    const onStop = rs.fn();
    const { onSend } = renderComposer({ isStreaming: true, onStop });
    const box = screen.getByPlaceholderText("Message") as HTMLTextAreaElement;
    const stop = screen.getByRole("button", { name: "Stop generating" });
    expect((stop as HTMLButtonElement).disabled).toBe(false);

    await userEvent.type(box, "next question");
    await userEvent.click(stop);

    expect(onStop).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
    expect(box.value).toBe("next question");
    await userEvent.type(box, "{Enter}");
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][0]).toMatchObject({ text: "next question" });
  });

  it("lets the keyboard stop a turn with an empty draft", async () => {
    const onStop = rs.fn();
    const { onSend } = renderComposer({ isStreaming: true, onStop });
    screen.getByRole("button", { name: "Stop generating" }).focus();
    await userEvent.keyboard("{Enter}");
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
  });

  it("is one text line between + and Send, which shows once there is text, and sends on Enter", async () => {
    const { onSend } = renderComposer();
    const box = screen.getByPlaceholderText("Message");
    expect(box.getAttribute("rows")).toBe("1");
    // Only the + sits by the empty text: no toolbar row, and no Send yet.
    expect(screen.getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
      "Add to message",
    ]);
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
    await userEvent.type(box, "hi");
    expect(screen.getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
      "Add to message",
      "Send",
    ]);
    await userEvent.type(box, "{Enter}");
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][0]).toMatchObject({ text: "hi", uploads: [] });
    expect((box as HTMLTextAreaElement).value).toBe("");
  });

  it("opens the file picker from the + menu, and adds what is picked", async () => {
    renderComposer();
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
    const input = document.querySelector<HTMLInputElement>("input[type=file]")!;
    const opened = rs.spyOn(input, "click");
    await userEvent.click(screen.getByRole("button", { name: "Add to message" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Add files or photos" }));
    expect(opened).toHaveBeenCalledOnce();
    fireEvent.change(input, { target: { files: [new File(["x"], "plan.txt")] } });
    expect(await screen.findByText("plan.txt")).toBeTruthy();
  });
});

describe("ConciergeComposer comments", () => {
  const comments = [
    {
      note: "why so short?",
      quotes: [{ messageId: "a1", author: "agent" as const, quote: "nine to noon" }],
    },
  ];

  it("sends comments without text, and clears them", async () => {
    const { onSend } = renderComposer({}, undefined, undefined, comments);
    expect(await screen.findByRole("button", { name: "Remove comment" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][0]).toMatchObject({ text: "", comments });
    expect(screen.queryByRole("button", { name: "Remove comment" })).toBeNull();
  });

  it("puts the comments back when the send fails", async () => {
    const { onSend } = renderComposer({}, undefined, undefined, comments);
    onSend.mockRejectedValueOnce(new Error("offline"));
    await screen.findByRole("button", { name: "Remove comment" });

    await userEvent.type(screen.getByPlaceholderText("Message"), "and lunch?{Enter}");

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("button", { name: "Remove comment" })).toBeTruthy();
  });

  it("sends an edited comment after a failed send as a new message", async () => {
    const { onSend } = renderComposer({}, undefined, undefined, comments);
    onSend.mockRejectedValueOnce(new Error("offline"));
    await screen.findByRole("button", { name: "Remove comment" });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));

    fireEvent.click(await screen.findByRole("button", { name: "Comment: why so short?" }));
    fireEvent.click(await screen.findByRole("button", { name: "Edit comment" }));
    const field = screen.getByRole("textbox", { name: "Comment" });
    fireEvent.change(field, { target: { value: "too short" } });
    fireEvent.keyDown(field, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    const [first, second] = onSend.mock.calls.map(([snapshot]) => snapshot);
    expect(second.comments?.[0].note).toBe("too short");
    expect(second.inputId).not.toBe(first.inputId);
  });

  it("keeps the comments when Esc drops the reply", async () => {
    renderComposer(
      {},
      { messageId: "a1", author: "agent", preview: "Lisbon" },
      undefined,
      comments,
    );
    await screen.findByRole("button", { name: "Cancel reply" });

    await userEvent.type(screen.getByPlaceholderText("Message"), "{Escape}");

    expect(screen.queryByRole("button", { name: "Cancel reply" })).toBeNull();
    expect(screen.getByRole("button", { name: "Remove comment" })).toBeTruthy();
  });
});

describe("ConciergeComposer reply", () => {
  const reply: ReplyTarget = {
    messageId: "a1",
    author: "agent",
    quote: "Lisbon",
    preview: "Lisbon",
  };

  it("holds the reply as a chip, sends it with the message, and clears it", async () => {
    const { onSend } = renderComposer({}, reply);
    expect(await screen.findByRole("button", { name: "Cancel reply" })).toBeTruthy();

    await userEvent.type(screen.getByPlaceholderText("Message"), "why there?{Enter}");

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][0]).toMatchObject({
      text: "why there?",
      replyTo: reply,
    });
    expect(screen.queryByRole("button", { name: "Cancel reply" })).toBeNull();
  });

  it("drops a picked reply on Esc", async () => {
    const { onSend } = renderComposer({}, reply);
    await screen.findByRole("button", { name: "Cancel reply" });

    await userEvent.type(screen.getByPlaceholderText("Message"), "{Escape}");
    expect(screen.queryByRole("button", { name: "Cancel reply" })).toBeNull();
    await userEvent.type(screen.getByPlaceholderText("Message"), "ok{Enter}");

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][0].replyTo).toBeUndefined();
  });

  it("puts the reply back when the send fails", async () => {
    const { onSend } = renderComposer({}, reply);
    onSend.mockRejectedValueOnce(new Error("offline"));

    await userEvent.type(await screen.findByPlaceholderText("Message"), "why there?{Enter}");

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("button", { name: "Cancel reply" })).toBeTruthy();
    expect((screen.getByPlaceholderText("Message") as HTMLTextAreaElement).value).toBe(
      "why there?",
    );
  });

  it("drops the reply on Escape, and from the chip's ×", async () => {
    renderComposer({}, reply);
    await screen.findByRole("button", { name: "Cancel reply" });

    await userEvent.type(screen.getByPlaceholderText("Message"), "{Escape}");
    expect(screen.queryByRole("button", { name: "Cancel reply" })).toBeNull();
  });

  it("drops the reply from the chip's ×", async () => {
    renderComposer({}, reply);

    await userEvent.click(await screen.findByRole("button", { name: "Cancel reply" }));

    expect(screen.queryByRole("button", { name: "Cancel reply" })).toBeNull();
  });
});

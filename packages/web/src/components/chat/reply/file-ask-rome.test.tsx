// @rstest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { ThemeProvider } from "@/hooks/use-theme";
import i18n from "@/i18n";
import {
  type CodeEditor,
  EditorAskRome,
  FileAskRomeContext,
  type FileAskRomeTarget,
  quotedFileOf,
  readEditorSelection,
  readFrameSelection,
  selectedLines,
} from "@/components/file-ask-rome";
import { FilePreview, type FilePreviewProps } from "@/components/file-preview";
import { IDBFactory } from "fake-indexeddb";
import {
  currentAuthEpoch,
  forgetChatDraftsForTests,
  loadChatDraft,
  loadChatDrafts,
  resetChatDraftsForTests,
  saveChatDraft,
  settleChatDraftWritesForTests,
} from "@/lib/chat-draft-storage";
import { appComment } from "./app-quote";
import { fileCommentText, fileQuoteLabel, foldSourcedComments } from "./comment-sources";
import { ReplyBar } from "./ReplyBar";
import { type DraftComment, ReplyDraftProvider, type ReplyDraft } from "./reply-draft";

beforeAll(async () => {
  await i18n.changeLanguage("en");
  // jsdom lays nothing out, and its ranges have no box.
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
});

beforeEach(() => {
  rs.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
  );
});

afterEach(() => {
  cleanup();
  window.getSelection()?.removeAllRanges();
  rs.restoreAllMocks();
  rs.unstubAllGlobals();
});

const plan = { path: "/projects/default/release/plan.md", name: "plan.md" };

describe("a quote from a file", () => {
  it("names the file and the lines it was written on", () => {
    expect(fileQuoteLabel(plan)).toBe("plan.md");
    expect(fileQuoteLabel({ ...plan, lines: { start: 18, end: 18 } })).toBe("plan.md · L18");
    expect(fileQuoteLabel({ ...plan, lines: { start: 18, end: 20 } })).toBe("plan.md · L18–20");
  });

  it("names only a project or memory file", () => {
    expect(quotedFileOf("projects/default/release/plan.md")).toEqual(plan);
    expect(quotedFileOf("memory/topics/rome.md")).toEqual({
      path: "/memory/topics/rome.md",
      name: "rome.md",
    });
    expect(quotedFileOf("/projects/default/a.ts")?.path).toBe("/projects/default/a.ts");
    expect(quotedFileOf("projects")).toBeNull();
    expect(quotedFileOf("/api/assets/a.png")).toBeNull();
    expect(quotedFileOf(null)).toBeNull();
  });

  it("counts the lines a selection was written on, without blank lines at its ends", () => {
    expect(selectedLines("one", 4)).toEqual({ start: 4, end: 4 });
    expect(selectedLines("\n\none\ntwo\n\n", 4)).toEqual({ start: 6, end: 7 });
  });

  it("is sent ahead of the text as a block quote that links the file, with its note", () => {
    const fromFile: DraftComment = {
      id: "f",
      quotes: [{ messageId: "", author: "guardian", quote: "Ship it on Friday.\nThen rest." }],
      note: "too soon?",
      file: { ...plan, lines: { start: 3, end: 4 } },
    };
    const fromApp: DraftComment = {
      ...appComment({
        quote: "12",
        note: "",
        app: { appId: "m", name: "Mirror", page: "/apps/m?filter=private" },
      }),
      id: "a",
    };
    const onMessage: DraftComment = {
      id: "m",
      quotes: [{ messageId: "m1", author: "agent", quote: "Done." }],
      note: "",
    };
    expect(foldSourcedComments("and the rest", [fromFile, fromApp, onMessage], true)).toEqual({
      comments: [onMessage],
      text: "> Ship it on Friday.\n> Then rest.\n\ntoo soon?\n\n> 12\n\nand the rest",
    });
    const sent = foldSourcedComments("and the rest", [fromFile, fromApp, onMessage]);
    expect(sent.comments).toEqual([onMessage]);
    expect(sent.text).toBe(
      [
        "> Ship it on Friday.\n> Then rest.\n> — [plan.md · L3–4](</projects/default/release/plan.md>)",
        "too soon?",
        "> 12\n> — [Mirror](</apps/m?filter=private>)",
        "and the rest",
      ].join("\n\n"),
    );
  });

  it("quotes code in a code block that keeps its spacing", () => {
    const text = fileCommentText({
      id: "c",
      quotes: [{ messageId: "", author: "guardian", quote: "if (a) {\n  b(`x`);\n}" }],
      note: "",
      file: {
        path: "/projects/default/a b.ts",
        name: "a b.ts",
        lines: { start: 7, end: 9 },
        code: true,
      },
    });
    expect(text).toBe(
      [
        "> ```",
        "> if (a) {",
        ">   b(`x`);",
        "> }",
        "> ```",
        "> — [a b.ts · L7–9](</projects/default/a%20b.ts>)",
      ].join("\n"),
    );
  });

  it("links a file whose name holds a # ? or % to the file itself", () => {
    const text = fileCommentText({
      id: "c",
      quotes: [{ messageId: "", author: "guardian", quote: "Hi" }],
      note: "",
      file: { path: "/projects/default/plan#1?v=2%.md", name: "plan#1?v=2%.md" },
    });
    expect(text).toContain("](</projects/default/plan%231%3Fv=2%25.md>)");
    const named = fileCommentText({
      id: "z",
      quotes: [{ messageId: "", author: "guardian", quote: "Hi" }],
      note: "",
      file: { path: "/projects/旅行/计划.md", name: "计划.md" },
    });
    expect(named).toContain("](</projects/旅行/计划.md>)");
  });

  it("stays in the chat's draft with the file it came from", async () => {
    rs.stubGlobal("indexedDB", new IDBFactory());
    await resetChatDraftsForTests();
    await loadChatDrafts();
    const comment: DraftComment = {
      id: "f",
      quotes: [{ messageId: "", author: "guardian", quote: "Ship it." }],
      note: "",
      file: { ...plan, lines: { start: 3, end: 3 }, code: true },
    };
    saveChatDraft("chat-1", { comments: [comment] }, currentAuthEpoch());
    await settleChatDraftWritesForTests();
    // A new page reads the draft back from storage.
    forgetChatDraftsForTests();
    await loadChatDrafts();
    expect(loadChatDraft("chat-1")?.comments).toEqual([comment]);
  });

  it("shows on its chip as the file and its lines, and opens the file", () => {
    const showFile = rs.fn();
    const comment: DraftComment = {
      id: "f",
      quotes: [{ messageId: "", author: "guardian", quote: "Ship it." }],
      note: "why?",
      file: { ...plan, lines: { start: 3, end: 3 } },
    };
    const draft = {
      sessionId: "s1",
      target: null,
      set: rs.fn(),
      clear: rs.fn(),
      dropReply: rs.fn(),
      restore: rs.fn(),
      comments: [comment],
      removeComment: rs.fn(),
      showFile,
    } as unknown as ReplyDraft;
    const { container } = render(
      <ReplyDraftProvider value={draft}>
        <ReplyBar />
      </ReplyDraftProvider>,
    );
    expect(container.querySelector("[data-comment-chip]")?.textContent).toContain(
      "plan.md · L3 · why?",
    );
    fireEvent.click(screen.getByRole("button", { name: "Comment: why?" }));
    fireEvent.click(screen.getByRole("button", { name: "Open plan.md" }));
    expect(showFile).toHaveBeenCalledWith(plan.path);
  });
});

function Page({ children, target }: { children: ReactNode; target: FileAskRomeTarget | null }) {
  return (
    <ThemeProvider>
      <MemoryRouter>
        <FileAskRomeContext.Provider value={target}>{children}</FileAskRomeContext.Provider>
      </MemoryRouter>
    </ThemeProvider>
  );
}

const previewOf = (path: string, text: string, kind: "text" = "text"): FilePreviewProps => ({
  file: { kind, path, mimeType: "", url: null, size: null },
  title: path,
  text,
  textView: "preview",
  runPages: false,
  quoted: quotedFileOf(path.replace(/^\//, "")),
  source: <pre data-file-text>{text}</pre>,
});

/** Selects `text` where it first shows in the page. */
function selectText(text: string, within: Node = document.body) {
  const walker = document.createTreeWalker(within, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const at = node.nodeValue?.indexOf(text) ?? -1;
    if (at < 0) continue;
    const range = document.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + text.length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    fireEvent.pointerUp(document);
    return;
  }
  throw new Error(`no text "${text}"`);
}

async function askRome(note: string) {
  fireEvent.click(await screen.findByRole("button", { name: "Ask Rome", hidden: true }));
  const field = document.querySelector("[data-ask-rome] textarea") as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: note } });
  fireEvent.keyDown(field, { key: "Enter" });
}

describe("Ask Rome in a file's preview", () => {
  it("quotes rendered Markdown with the lines of the blocks it touches", async () => {
    const add = rs.fn();
    const md = "# Plan\n\nShip it on Friday.\n\n- one\n- two\n";
    render(
      <Page target={{ add }}>
        <div style={{ height: 400 }}>
          <FilePreview {...previewOf("/projects/default/release/plan.md", md)} />
        </div>
      </Page>,
    );
    await screen.findByText("two");
    selectText("Friday");
    await askRome("too soon?");
    expect(add).toHaveBeenCalledWith({
      quotes: [{ messageId: "", author: "guardian", quote: "Friday" }],
      note: "too soon?",
      file: { ...plan, lines: { start: 3, end: 3 } },
    });
  });

  it("quotes text shown as it is with its spacing and its lines", async () => {
    const add = rs.fn();
    const code = "line one\n  line two\nline three\n";
    render(
      <Page target={{ add }}>
        <FilePreview {...previewOf("/projects/default/a.ts", code)} />
      </Page>,
    );
    const pre = document.querySelector("pre[data-file-text]")!;
    const text = pre.firstChild!;
    const range = document.createRange();
    range.setStart(text, code.indexOf("  line two"));
    range.setEnd(text, code.indexOf("line three") + "line three".length);
    window.getSelection()!.addRange(range);
    fireEvent.pointerUp(document);
    await askRome("");
    expect(add).toHaveBeenCalledWith({
      quotes: [{ messageId: "", author: "guardian", quote: "  line two\nline three" }],
      note: "",
      file: {
        path: "/projects/default/a.ts",
        name: "a.ts",
        lines: { start: 2, end: 3 },
        code: true,
      },
    });
  });

  it("offers nothing where no chat beside it takes comments", async () => {
    render(
      <Page target={null}>
        <FilePreview {...previewOf("/projects/default/release/plan.md", "Ship it on Friday.")} />
      </Page>,
    );
    await screen.findByText("Ship it on Friday.");
    selectText("Friday");
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.queryByRole("button", { name: "Ask Rome", hidden: true })).toBeNull();
  });

  it("offers nothing for a file outside the projects and memory folders", async () => {
    render(
      <Page target={{ add: rs.fn() }}>
        <FilePreview {...previewOf("/tmp/notes.md", "Ship it on Friday.")} />
      </Page>,
    );
    await screen.findByText("Ship it on Friday.");
    selectText("Friday");
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.queryByRole("button", { name: "Ask Rome", hidden: true })).toBeNull();
  });
});

/** An editor holding `text` with `selected` selected, lines and columns 1-based. */
function fakeEditor(
  text: string,
  selected: {
    startLineNumber: number;
    startColumn: number;
    endLineNumber: number;
    endColumn: number;
  },
  focused = true,
) {
  const lines = text.split("\n");
  const offset = (line: number, column: number) =>
    lines.slice(0, line - 1).reduce((sum, value) => sum + value.length + 1, 0) + column - 1;
  const listeners: Array<() => void> = [];
  const dom = document.createElement("div");
  document.body.append(dom);
  const selection = {
    ...selected,
    isEmpty: () =>
      selected.startLineNumber === selected.endLineNumber &&
      selected.startColumn === selected.endColumn,
    getStartPosition: () => ({
      lineNumber: selected.startLineNumber,
      column: selected.startColumn,
    }),
    getEndPosition: () => ({ lineNumber: selected.endLineNumber, column: selected.endColumn }),
  };
  const editor = {
    hasTextFocus: () => focused,
    getSelection: () => selection,
    getModel: () => ({
      getValueInRange: () =>
        text.slice(
          offset(selected.startLineNumber, selected.startColumn),
          offset(selected.endLineNumber, selected.endColumn),
        ),
    }),
    getDomNode: () => dom,
    getScrolledVisiblePosition: () => ({ top: 0, left: 0, height: 10 }),
    onDidChangeCursorSelection: (listener: () => void) => {
      listeners.push(listener);
      return { dispose: () => {} };
    },
    onDidBlurEditorText: () => ({ dispose: () => {} }),
  } as unknown as CodeEditor;
  return { editor, changed: () => listeners.forEach((listener) => listener()) };
}

describe("Ask Rome in a file's editor", () => {
  const code = "const a = 1;\n\nfunction b() {\n  return a;\n}\n";

  it("quotes the selection as it is, with its lines", () => {
    const { editor } = fakeEditor(code, {
      startLineNumber: 3,
      startColumn: 1,
      endLineNumber: 6,
      endColumn: 1,
    });
    expect(readEditorSelection(editor, { path: "/projects/a.ts", name: "a.ts" })).toMatchObject({
      quotes: [{ quote: "function b() {\n  return a;\n}" }],
      file: { path: "/projects/a.ts", name: "a.ts", lines: { start: 3, end: 5 }, code: true },
    });
  });

  it("reads nothing while the editor does not have the focus", () => {
    const { editor } = fakeEditor(
      code,
      { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 6 },
      false,
    );
    expect(readEditorSelection(editor, { path: "/projects/a.ts", name: "a.ts" })).toBeNull();
  });

  it("offers Ask Rome once the editor says its selection changed", async () => {
    const add = rs.fn();
    const { editor, changed } = fakeEditor(code, {
      startLineNumber: 4,
      startColumn: 3,
      endLineNumber: 4,
      endColumn: 12,
    });
    render(
      <Page target={{ add }}>
        <EditorAskRome file={{ path: "/projects/a.ts", name: "a.ts" }} editor={editor} />
      </Page>,
    );
    act(() => changed());
    await askRome("why a?");
    expect(add).toHaveBeenCalledWith({
      quotes: [{ messageId: "", author: "guardian", quote: "return a;" }],
      note: "why a?",
      file: { path: "/projects/a.ts", name: "a.ts", lines: { start: 4, end: 4 }, code: true },
    });
  });
});

describe("Ask Rome on a page an HTML file draws", () => {
  const page = (target: FileAskRomeTarget | null, path = "/projects/default/map.html") => (
    <Page target={target}>
      <FilePreview
        {...previewOf(path, "<h1>Trip</h1><p>Two nights by the lake</p>")}
        file={{ kind: "text", path, mimeType: "text/html", url: null, size: null }}
      />
    </Page>
  );

  it("shares the dashboard's origin only where Ask Rome reads it, and never runs it", () => {
    const { unmount } = render(page({ add: rs.fn() }));
    expect(screen.getByTitle("/projects/default/map.html").getAttribute("sandbox")).toBe(
      "allow-same-origin",
    );
    unmount();
    render(page(null));
    expect(screen.getByTitle("/projects/default/map.html").getAttribute("sandbox")).toBe("");
    cleanup();
    render(page({ add: rs.fn() }, "/tmp/map.html"));
    expect(screen.getByTitle("/tmp/map.html").getAttribute("sandbox")).toBe("");
  });

  it("reads the page's selection only while the frame has the focus", () => {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    const doc = frame.contentDocument!;
    doc.body.innerHTML = "<p>Two nights by the lake</p>";
    const range = doc.createRange();
    range.selectNodeContents(doc.querySelector("p")!);
    doc.getSelection()!.addRange(range);
    const file = { path: "/projects/default/map.html", name: "map.html" };

    // Its selection stays once the focus leaves it, as after Add.
    expect(readFrameSelection(frame, file)).toBeNull();
    rs.spyOn(document, "activeElement", "get").mockReturnValue(frame);
    expect(readFrameSelection(frame, file)).toMatchObject({
      quotes: [{ quote: "Two nights by the lake" }],
      file,
    });
    frame.remove();
  });
});

// @rstest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { FileAskRomeContext, type FileAskRomeTarget } from "@/components/file-ask-rome";
import { FilePreview } from "@/components/file-preview";
import i18n from "@/i18n";
import { AskRomeSelection } from "./AskRomeSelection";
import { appComment } from "./app-quote";
import { foldSourcedComments } from "./comment-sources";
import { ASK_PICTURE_EVENT, attachPictures, pictureName } from "./picture-quote";
import { ReplyBar } from "./ReplyBar";
import { type DraftComment, ReplyDraftProvider, type ReplyDraft } from "./reply-draft";

const ASSET = "/api/assets/0f3c2a9d7b1e4c6a8d5f2b7e9a1c3d4e.png";
const PNG = () => new Response("png", { headers: { "content-type": "image/png" } });
const askRome = { name: "Ask Rome", hidden: true };
const fetched = rs.fn(async (_url: string, _init?: RequestInit) => PNG());

beforeAll(async () => {
  await i18n.changeLanguage("en");
});
beforeEach(() => {
  fetched.mockReset();
  fetched.mockImplementation(async () => PNG());
  rs.stubGlobal("fetch", fetched);
});
afterEach(() => {
  cleanup();
  rs.unstubAllGlobals();
});

const textOf = (file: File) =>
  new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.readAsText(file);
  });

const comment = (over: Partial<DraftComment>): DraftComment => ({
  id: "c",
  note: "",
  quotes: [{ messageId: "m1", author: "agent", quote: "Sunset" }],
  picture: { src: ASSET },
  ...over,
});

describe("Ask Rome on a chat's picture", () => {
  function renderChat({ pictures = true, draft }: { pictures?: boolean; draft?: object } = {}) {
    const addComment = rs.fn();
    const value = {
      sessionId: "s1",
      target: null,
      set: rs.fn(),
      clear: rs.fn(),
      dropReply: rs.fn(),
      restore: rs.fn(),
      addComment,
      ...draft,
    } as ReplyDraft;
    const root = document.createElement("div");
    document.body.append(root);
    render(
      <ReplyDraftProvider value={value}>
        <div data-timeline-anchor="m1 m2">
          <div data-rmiz="">
            <img
              alt="Sunset"
              data-viewer-picture=""
              data-viewer-src={ASSET}
              data-viewer-alt="Sunset"
            />
            <button type="button">Preview image</button>
          </div>
        </div>
        <img alt="An icon" src="/icon.svg" />
        <p>Words</p>
        <AskRomeSelection root={root} pictures={pictures} />
      </ReplyDraftProvider>,
      { container: root },
    );
    return { addComment };
  }

  it("shows while the pointer is on the picture, through its viewer's button, and goes after", async () => {
    renderChat();
    fireEvent.pointerOver(screen.getByRole("button", { name: "Preview image" }));
    // By element: jsdom lays nothing out, so the popover soon reads as detached.
    const button = () => document.querySelector("[data-ask-rome] button");
    await waitFor(() => expect(button()).toBeTruthy());
    // The way to the button does not take it away.
    fireEvent.pointerOver(screen.getByText("Words"));
    fireEvent.pointerOver(button()!);
    await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
    expect(button()).toBeTruthy();

    fireEvent.pointerOver(screen.getByText("Words"));
    await waitFor(() => expect(button()).toBeNull());
  });

  it("asks about the picture shown when its button is pressed", async () => {
    const { addComment } = renderChat();
    const image = screen.getByAltText("Sunset");
    fireEvent.pointerOver(image);
    const button = await screen.findByRole("button", askRome);
    image.dataset.viewerSrc = "/api/assets/next.png";
    image.dataset.viewerAlt = "Next";
    fireEvent.click(button);
    fireEvent.click(document.querySelector("[data-ask-rome] [type=submit]")!);
    await waitFor(() => expect(addComment).toHaveBeenCalledTimes(1));
    expect(addComment.mock.calls[0]![0]).toMatchObject({
      quotes: [{ quote: "Next" }],
      picture: { src: "/api/assets/next.png" },
    });
  });

  it("moves from another surface's picture, whose button is still there", async () => {
    const other = document.createElement("div");
    other.dataset.askRome = "picture";
    document.body.append(other);
    renderChat();
    fireEvent.pointerOver(screen.getByAltText("Sunset"));
    await waitFor(() => expect(document.querySelector("[data-ask-rome] button")).toBeTruthy());
    other.remove();
  });

  it("adds a comment with the picture, its message and the note", async () => {
    const { addComment } = renderChat();
    fireEvent.pointerOver(screen.getByAltText("Sunset"));
    fireEvent.click(await screen.findByRole("button", askRome));
    const note = document.querySelector("[data-ask-rome] textarea") as HTMLTextAreaElement;
    fireEvent.change(note, { target: { value: "where is this?" } });
    fireEvent.keyDown(note, { key: "Enter" });
    await waitFor(() => expect(addComment).toHaveBeenCalledTimes(1));
    expect(addComment).toHaveBeenCalledWith({
      note: "where is this?",
      quotes: [{ messageId: "m1", author: "guardian", quote: "Sunset" }],
      picture: { src: ASSET },
    });
    await waitFor(() => expect(document.querySelector("[data-ask-rome]")).toBeNull());
  });

  it("opens its card at once from the viewer", () => {
    renderChat();
    act(() => {
      screen
        .getByAltText("Sunset")
        .dispatchEvent(new CustomEvent(ASK_PICTURE_EVENT, { bubbles: true }));
    });
    expect(document.querySelector("[data-ask-rome] textarea")).toBeTruthy();
  });

  it("says so in place of Add when the picture cannot be loaded", async () => {
    fetched.mockImplementation(async () => new Response(null, { status: 404 }));
    renderChat();
    screen.getByAltText("Sunset").dataset.viewerSrc = "/api/assets/missing.png";
    fireEvent.pointerOver(screen.getByAltText("Sunset"));
    fireEvent.click(await screen.findByRole("button", askRome));
    expect(await screen.findByText("Rome couldn't load this picture.")).toBeTruthy();
    const add = document.querySelector("[data-ask-rome] [type=submit]") as HTMLButtonElement;
    expect(add.disabled).toBe(true);
  });

  it("keeps the card and its note when Add is pressed before a load that fails", async () => {
    let answer = (_response: Response) => {};
    fetched.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const { addComment } = renderChat();
    fireEvent.pointerOver(screen.getByAltText("Sunset"));
    fireEvent.click(await screen.findByRole("button", askRome));
    const note = document.querySelector("[data-ask-rome] textarea") as HTMLTextAreaElement;
    fireEvent.change(note, { target: { value: "where?" } });
    fireEvent.keyDown(note, { key: "Enter" });
    answer(new Response(null, { status: 404 }));
    expect(await screen.findByText("Rome couldn't load this picture.")).toBeTruthy();
    expect(note.value).toBe("where?");
    expect(addComment).not.toHaveBeenCalled();
  });

  it("offers none on what is no message picture, or in a chat that takes no files", async () => {
    for (const [pictures, alt] of [
      [false, "Sunset"],
      [true, "An icon"],
    ] as const) {
      renderChat({ pictures });
      fireEvent.pointerOver(screen.getByAltText(alt));
      await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
      expect(document.querySelector("[data-ask-rome]")).toBeNull();
      cleanup();
    }
  });
});

const pictureFile = (target: FileAskRomeTarget) =>
  render(
    <FileAskRomeContext.Provider value={target}>
      <FilePreview
        file={{
          kind: "image",
          path: "projects/a/chart.png",
          mimeType: "image/png",
          url: "/x.png",
          size: 1,
        }}
        title="projects/a/chart.png"
        text=""
        textView="preview"
        source={null}
        runPages={false}
        quoted={{ path: "/projects/a/chart.png", name: "chart.png" }}
      />
    </FileAskRomeContext.Provider>,
  );

it("a picture file beside a chat that takes no files offers none", async () => {
  pictureFile({ add: rs.fn(), textOnly: true });
  fireEvent.pointerOver(screen.getByAltText("projects/a/chart.png"));
  await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
  expect(document.querySelector("[data-ask-rome]")).toBeNull();
});

it("a picture file beside the chat takes a comment that names the file", async () => {
  const add = rs.fn();
  pictureFile({ add });
  fireEvent.pointerOver(screen.getByAltText("projects/a/chart.png"));
  fireEvent.click(await screen.findByRole("button", askRome));
  fireEvent.click(document.querySelector("[data-ask-rome] [type=submit]")!);
  await waitFor(() => expect(add).toHaveBeenCalledTimes(1));
  expect(add).toHaveBeenCalledWith(
    expect.objectContaining({
      file: { path: "/projects/a/chart.png", name: "chart.png" },
      picture: { src: expect.stringContaining("/x.png") },
    }),
  );
});

describe("sending a comment on a picture", () => {
  it("attaches each picture under a name of its own, which its comment links", async () => {
    const outside = "https://example.com/oahu.jpg";
    const { comments, files } = await attachPictures(
      [
        comment({ note: "brighter" }),
        comment({ id: "d", picture: { src: outside }, note: "like this" }),
        comment({
          ...appComment({
            quote: "Chart",
            note: "why flat?",
            app: { appId: "mirror", name: "Mirror", page: "/apps/mirror" },
            picture: { src: "data:image/png;base64,AAAA" },
          }),
        }),
      ],
      ["Sunset.png", "Sunset 2.png"],
    );
    expect(files.map((file) => file.name)).toEqual(["Sunset-3.png", "Sunset-4.png", "Chart.png"]);
    // The browser may not read another site's picture, so Rome does.
    expect(fetched).toHaveBeenCalledWith(
      `/api/picture?url=${encodeURIComponent(outside)}`,
      expect.anything(),
    );
    const sent = foldSourcedComments("thanks", comments);
    expect(sent.comments).toEqual([]);
    expect(sent.text).toBe(
      [
        `> — [Sunset-3.png](<${ASSET}>)`,
        "brighter",
        `> — [Sunset-4.png](<${outside}>)`,
        "like this",
        "> Chart.png\n> — [Mirror](</apps/mirror>)",
        "why flat?",
        "thanks",
      ].join("\n\n"),
    );
  });

  it("sends what the address holds by then, not what it held before", async () => {
    const chart = comment({ picture: { src: "/api/projects/asset/chart.png?path=a" } });
    for (const version of ["one", "two"]) {
      fetched.mockImplementation(
        async () => new Response(version, { headers: { "content-type": "image/png" } }),
      );
      const { files } = await attachPictures([chart], []);
      expect(files[0]!.size).toBe(version.length);
      expect(await textOf(files[0]!)).toBe(version);
    }
  });

  it("stops when the send is cancelled", async () => {
    fetched.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) =>
          init!.signal!.addEventListener("abort", () => reject(new Error("aborted"))),
        ),
    );
    const cancel = new AbortController();
    const sending = attachPictures([comment({})], [], cancel.signal);
    cancel.abort();
    await expect(sending).rejects.toThrow("aborted");
  });

  it("fails whole when a picture cannot be loaded", async () => {
    fetched.mockImplementation(async () => new Response(null, { status: 404 }));
    await expect(
      attachPictures([comment({ picture: { src: "/api/assets/gone.png" } })], []),
    ).rejects.toThrow();
  });
});

it("names a picture by its description, else its file, never a stored file's id", () => {
  const image = document.createElement("img");
  expect(pictureName(image, ASSET)).toBe("picture");
  expect(pictureName(image, "https://example.com/a/oahu%20beach.jpg?w=2")).toBe("oahu beach");
  image.alt = "Sales [Q3]: up/down.png";
  expect(pictureName(image, ASSET)).toBe("Sales Q3 up down");
});

it("the chip shows the picture and its note", () => {
  render(
    <ReplyDraftProvider
      value={{ sessionId: "s1", target: null, comments: [comment({ note: "brighter" })] } as never}
    >
      <ReplyBar />
    </ReplyDraftProvider>,
  );
  const chip = document.querySelector("[data-comment-chip]")!;
  expect(chip.querySelector("img")?.getAttribute("src")).toBe(`${ASSET}?w=900`);
  expect(chip.textContent).toContain("brighter");
});

import { describe, expect, it } from "@rstest/core";
import type { ChatOutputDto } from "@rome/api-types/chat-outputs";
import { quickOutputs } from "./quick-outputs";

const output = (name: string, over: Partial<ChatOutputDto> = {}): ChatOutputDto => ({
  id: name,
  kind: "written",
  name,
  path: `/home/rome/projects/default/${name}`,
  link: `/projects/default/${name}`,
  links: [],
  mimeType: null,
  at: "2026-12-22T00:00:00.000Z",
  turnId: null,
  messageId: null,
  missing: false,
  from: null,
  contentUrl: `/content/${name}`,
  ...over,
});
const names = (outputs: ChatOutputDto[]) => quickOutputs(outputs).map((shown) => shown.name);

describe("quickOutputs", () => {
  it("leaves out memory, what cannot be opened, and working files, before it takes five", () => {
    expect(
      names([
        output("22.md", { link: null, links: ["/home/rome/memory/22.md", "/memory/22.md"] }),
        output("gone.md", { missing: true }),
        output("closed.md", { contentUrl: null }),
        ..."sync.sh app.yaml data.json build.log pairs.jsonl server.conf index.mts .env.local main.tf Cargo.lock pull"
          .split(" ")
          .map((name) => output(name)),
        ...["plan.md", "shot.png", "page.html", "rows.csv", "bundle.zip", "old.pdf"].map((name) =>
          output(name),
        ),
      ]),
    ).toEqual(["plan.md", "shot.png", "page.html", "rows.csv", "bundle.zip"]);
  });

  it("takes two pictures of each task chat and of the chat itself, and fills no gap with more", () => {
    const from = (chatId: string) => ({ from: { chatId, name: chatId } });
    expect(
      names([
        output("a1.png", from("a")),
        output("a2.jpg", from("a")),
        output("a3.png", from("a")),
        output("own1.png"),
        output("own2.png"),
        output("own3.png"),
      ]),
    ).toEqual(["a1.png", "a2.jpg", "own1.png", "own2.png"]);
    expect(
      names([
        output("a1.png", from("a")),
        output("a2.png", from("a")),
        output("a3.png", from("a")),
        output("b1.png", from("b")),
        output("plan.md", from("a")),
      ]),
    ).toEqual(["a1.png", "a2.png", "b1.png", "plan.md"]);
  });

  it("keeps a project file whose own folder is called memory", () => {
    expect(names([output("notes.md", { link: "/projects/default/memory/notes.md" })])).toEqual([
      "notes.md",
    ]);
  });
});

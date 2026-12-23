import { describe, expect, it } from "@rstest/core";
import { fileOfChatLink } from "@rome/api-types/chat-file-links";
import { fileLinksIn, uploadsIn } from "./message-file-links.js";

const ASSET = "/api/assets/0f3c2a9d7b1e4c6a8d5f2b7e9a1c3d4e.png";

describe("fileOfChatLink", () => {
  it.each([
    ["/projects/a/b.md", "/projects/a/b.md"],
    ["/projects/a/%E8%AE%A1%E5%88%92%20%26.md?tab=1#x", "/projects/a/计划 &.md"],
    ["/projects/a/100%.md", "/projects/a/100%.md"],
    ["/projects/a/", "/projects/a"],
    ["/Users/me/Makefile", "/Users/me/Makefile"],
    ["https://me.romeos.cc/projects/a/b.md", "/projects/a/b.md"],
    [`${ASSET}?w=900`, ASSET],
    ["/api/projects/asset/a%20b.png?path=projects%2Fx%2Fa%20b.png", "/projects/x/a b.png"],
    ["/api/projects/asset?v=1&path=projects%2Fx%2Fa+b%2Bc.png", "/projects/x/a b+c.png"],
  ])("reads %s", (href, file) => {
    expect(fileOfChatLink(href, "me.romeos.cc")).toBe(file);
  });

  it.each([
    "https://other.romeos.cc/projects/a/b.md",
    "/projects/a/%2E%2E/b.md",
    "/projects/a%2Fb.md",
    "/apps/studio/index.html",
    "/settings/general",
    "//evil.test/a.md",
    "#top",
    "report.md",
    "file:///projects/a/b.md",
  ])("takes %s for no file", (href) => {
    expect(fileOfChatLink(href, "me.romeos.cc")).toBeNull();
  });
});

describe("fileLinksIn", () => {
  const files = (...lines: string[]) =>
    fileLinksIn({
      role: "user",
      content: JSON.stringify([{ type: "text", content: lines.join("\n") }]),
    }).map(({ label, file }) => [label, file]);

  it("reads links, pictures and pictures fences, and leaves out code", () => {
    expect(
      files(
        "[b](</projects/a/b (1).md>) `[no](/projects/a/no.md)` ``[no](/projects/a/no.md)``",
        "```pictures grid",
        `![Map](${ASSET}) note [no](/projects/a/no.md)`,
        "[no](/projects/a/no.md)",
        "```",
        "Then [between](/projects/a/between.md).",
        "```pictures",
        "![Two](/projects/a/two.png)",
        "![no](/projects/a/no.mp4)",
        "```",
        "- [after](/projects/a/after.md)",
        "```pictures-example",
        "![no](/projects/a/no.png)",
        "```",
        "~~~md",
        "[no](/projects/a/no.md)",
        "~~~",
      ),
    ).toEqual([
      ["b", "/projects/a/b (1).md"],
      ["Map", ASSET],
      ["between", "/projects/a/between.md"],
      ["Two", "/projects/a/two.png"],
      ["after", "/projects/a/after.md"],
    ]);
  });

  it("reads a table's link, a reference, and both ends of a linked picture", () => {
    expect(
      files(
        "See [plan][p], ![Map [no](/projects/a/no.csv)](/projects/a/map.png).",
        "[no](/projects/a/not a link.md)",
        "",
        "[p]: /projects/a/plan.md",
        "",
        "| File |",
        "| --- |",
        "| [cell](/projects/a/cell.csv) |",
        "",
        "[![cover](/projects/a/cover.png)](/projects/a/report.pdf)",
      ).map(([, file]) => file),
    ).toEqual([
      "/projects/a/plan.md",
      "/projects/a/map.png",
      "/projects/a/cell.csv",
      "/projects/a/report.pdf",
      "/projects/a/cover.png",
    ]);
  });

  it("reads a comment's note, not what it quotes", () => {
    const comment = {
      type: "comment",
      note: "[plan](/projects/a/plan.md)",
      quotes: [{ quote: "[no](/projects/a/no.md)" }],
    };
    expect(
      fileLinksIn({ role: "user", content: JSON.stringify([comment]) }).map(({ file }) => file),
    ).toEqual(["/projects/a/plan.md"]);
  });

  it("reads a character reference once, as the chat does", () => {
    expect(
      files(
        "[a](/projects/a/a&amp;b.md) [b](/projects/a/a&#38;b&#x2d;c.md)",
        "[c](/projects/a/a&amp;lt;b.md) [d](/projects/a/a%26amp;b.md)",
      ).map(([, file]) => file),
    ).toEqual([
      "/projects/a/a&b.md",
      "/projects/a/a&b-c.md",
      "/projects/a/a&lt;b.md",
      "/projects/a/a&amp;b.md",
    ]);
  });

  it("reads an upload under a fence its message leaves open", () => {
    expect(files("```ts", "const a = 1;", "", `- File 1: [a.png](<${ASSET}>)`)).toEqual([
      ["a.png", ASSET],
    ]);
  });

  it("reads a person's text parts as the one body their bubble shows", () => {
    const parts = ["```md", "[a](/projects/demo/a.md)\n```\n[b](/projects/demo/b.md)"];
    const content = JSON.stringify(parts.map((part) => ({ type: "text", content: part })));
    expect(fileLinksIn({ role: "user", content }).map(({ file }) => file)).toEqual([
      "/projects/demo/b.md",
    ]);
  });

  it("ends a bare address at Chinese punctuation, and leaves a written link whole", () => {
    const read = (content: string) =>
      fileLinksIn({ role: "assistant", content }, "me.test").map(({ file }) => file);
    const url = "https://me.test/projects/demo";
    expect(read(`报告：${url}/a.pdf。${url}/b.pdf，好`)).toEqual([
      "/projects/demo/a.pdf",
      "/projects/demo/b.pdf",
    ]);
    // The rest is text: no Markdown link in it opens.
    expect(read(`${url}/a.pdf，另见[b](/projects/demo/b.pdf)`)).toEqual(["/projects/demo/a.pdf"]);
    expect(read(`${url}/a.pdf，参见${url}/b.pdf`)).toEqual(["/projects/demo/a.pdf"]);
    expect(read(`${url}/a&amp;b.pdf`)).toEqual(["/projects/demo/a&amp;b.pdf"]);
    expect(read(`[报告](${url}/a，b.pdf)`)).toEqual(["/projects/demo/a，b.pdf"]);
  });

  it("takes no upload from a comment's note", () => {
    const note = `- File 1: [a.png](<${ASSET}>)`;
    expect(uploadsIn(JSON.stringify([{ type: "comment", note }]))).toEqual([]);
    expect(uploadsIn(JSON.stringify([{ type: "text", content: note }]))).toHaveLength(1);
  });

  it("reads an old message's plain text, and an upload's escaped name", () => {
    expect(fileLinksIn({ role: "user", content: `- File 1: [a \\[1\\].png](<${ASSET}>)` })).toEqual(
      [{ label: "a [1].png", file: ASSET }],
    );
  });
});

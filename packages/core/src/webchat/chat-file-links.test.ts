import { describe, expect, it } from "@rstest/core";
import { fileOfChatLink } from "@rome/api-types/chat-file-links";
import { fileLinksIn } from "./message-file-links.js";

const ASSET = "/api/assets/0f3c2a9d7b1e4c6a8d5f2b7e9a1c3d4e.png";

describe("fileOfChatLink", () => {
  it.each([
    ["/projects/a/b.md", "/projects/a/b.md"],
    ["/projects/a/%E8%AE%A1%E5%88%92%20%26.md?tab=1#x", "/projects/a/计划 &.md"],
    ["/projects/a/100%.md", "/projects/a/100%.md"],
    ["/projects/a/", "/projects/a"],
    ["file:///Users/me/Makefile", "/Users/me/Makefile"],
    ["https://me.romeos.cc/projects/a/b.md", "/projects/a/b.md"],
    [`${ASSET}?w=900`, ASSET],
    ["/api/projects/asset/a%20b.png?path=projects%2Fx%2Fa%20b.png", "/projects/x/a b.png"],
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
  ])("takes %s for no file", (href) => {
    expect(fileOfChatLink(href, "me.romeos.cc")).toBeNull();
  });
});

describe("fileLinksIn", () => {
  const files = (...lines: string[]) =>
    fileLinksIn(JSON.stringify([{ type: "text", content: lines.join("\n") }])).map(
      ({ label, file }) => [label, file],
    );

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

  it("reads a link with spaces, a table's link, and both ends of a linked picture", () => {
    expect(
      files(
        "See [plan](/projects/a/my plan.md).",
        "",
        "| File |",
        "| --- |",
        "| [cell](/projects/a/cell.csv) |",
        "",
        "[![cover](/projects/a/cover.png)](/projects/a/report.pdf)",
      ).map(([, file]) => file),
    ).toEqual([
      "/projects/a/my plan.md",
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
    expect(fileLinksIn(JSON.stringify([comment])).map(({ file }) => file)).toEqual([
      "/projects/a/plan.md",
    ]);
  });

  it("reads an old message's plain text, and an upload's escaped name", () => {
    expect(fileLinksIn(`- File 1: [a \\[1\\].png](<${ASSET}>)`)).toEqual([
      { label: "a [1].png", file: ASSET },
    ]);
  });
});

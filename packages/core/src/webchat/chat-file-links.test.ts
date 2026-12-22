import { describe, expect, it } from "@rstest/core";
import { fileLinksIn, fileOfChatLink } from "@rome/api-types/chat-file-links";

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
  it("reads pictures fences and leaves out code", () => {
    const text = [
      "[b](</projects/a/b (1).md>) `[no](/projects/a/no.md)`",
      "```pictures grid",
      `![Map](${ASSET}) note`,
      "```",
      "```",
      "[no](/projects/a/no.md)",
      "```",
    ].join("\n");
    const content = JSON.stringify([{ type: "text", content: text }]);
    expect(fileLinksIn(content)).toEqual([
      { label: "b", file: "/projects/a/b (1).md" },
      { label: "Map", file: ASSET },
    ]);
  });
});

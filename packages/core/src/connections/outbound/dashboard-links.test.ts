import { describe, expect, it } from "@rstest/core";
import { dashboardLinks } from "./dashboard-links.js";

const origin = "https://acme.romeos.cc";

describe("dashboardLinks", () => {
  it("opens a task link's task chat and a root-relative link on the public address", () => {
    expect(
      dashboardLinks(
        [
          "[Flights](#rome-task=01a2-b3) is done.",
          'See [plan](</projects/demo/plan.md>) and [app](/apps/notes "Notes").',
          "",
          "[n]: /memory/notes.md",
        ].join("\n"),
        origin,
      ),
    ).toBe(
      [
        "[Flights](https://acme.romeos.cc/chat/01a2-b3) is done.",
        'See [plan](<https://acme.romeos.cc/projects/demo/plan.md>) and [app](https://acme.romeos.cc/apps/notes "Notes").',
        "",
        "[n]: https://acme.romeos.cc/memory/notes.md",
      ].join("\n"),
    );
  });

  it("keeps only a link's text without a public address, and a definition as written", () => {
    expect(
      dashboardLinks(
        "[Flights](#rome-task=01a2-b3): [plan](/projects/demo/plan.md), [notes][n]\n\n[n]: /memory/notes.md",
        null,
      ),
    ).toBe("Flights: plan, notes\n\n[n]: /memory/notes.md");
  });

  it("keeps only a device link's text, with a public address or without", () => {
    const markdown = "Saved on [@Macbook](#rome-device=24674d86).";
    expect(dashboardLinks(markdown, origin)).toBe("Saved on @Macbook.");
    expect(dashboardLinks(markdown, null)).toBe("Saved on @Macbook.");
  });

  it("leaves external links, other hosts, other fragments and code samples as written", () => {
    const markdown = [
      "[docs](https://example.com/docs) [cdn](//cdn.example/x) [top](#top)",
      "",
      "Write `[Flights](#rome-task=01a2)` to name a task:",
      "",
      "```md",
      "[plan](/projects/demo/plan.md)",
      "```",
    ].join("\n");
    expect(dashboardLinks(markdown, origin)).toBe(markdown);
    expect(dashboardLinks(markdown, null)).toBe(markdown);
  });

  it("leaves a link as written where its source text also sits in a code sample", () => {
    const markdown = "Write `[a](/memory/a.md)` for [a](/memory/a.md).";
    expect(dashboardLinks(markdown, origin)).toBe(markdown);
  });
});

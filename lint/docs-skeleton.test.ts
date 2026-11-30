import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { docsSkeletonGaps, judge } from "./docs-skeleton.js";

let repo: string;

async function write(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
  await writeFile(path.join(repo, file), text);
}

const FOLDER = "packages/core/src/connections";
const AGENTS = `${FOLDER}/AGENTS.md`;
const LIST = "docs/design/components.md";
const DOC = "docs/design/components/connections.md";

const componentDoc = [
  "# Connections",
  "",
  "## Purpose",
  "",
  "Connections holds the access that the guardian gave Rome to external accounts.",
  "",
  "## Concepts",
  "",
  "The guardian **connects** an **account**.",
  "",
  "| Word | What it is |",
  "| --- | --- |",
  "| Account | A presence on a platform that Rome reaches. |",
  "",
  "## Constraints",
  "",
  "- **One connection, one account.** A connection never moves to another account.",
  "",
  "## Behavior at the edges",
  "",
  "1. **It delivers a chat's messages in order.**",
  "",
  "## What it uses",
  "",
  "- **Apps.** Connections uses its action contract to offer each kind's tools.",
  "",
  "## Design decisions",
  "",
  "### Chosen",
  "",
  "- **A fix makes a new grant.** What the guardian allowed under one grant ends with it.",
].join("\n");

const listItem = `- [Connections](components/connections.md): \`${FOLDER}\``;
const agentsDoc = `# ${FOLDER}/\n\n## Playbook\n\n- Before a change here, read [the doc](/${DOC}).\n`;

/** A skeleton with one component, and nothing missing. */
async function writeSkeleton(): Promise<void> {
  await write("docs/design/purpose.md", "# Purpose\n\nRome is an agent a team shares.\n");
  await write("docs/design/never.md", "# Never\n\n- An upgrade loses chats.\n");
  await write("docs/design/together.md", "# Together\n\n- A message starts a turn.\n");
  await write(LIST, `# Components\n\n${listItem}\n`);
  await write(DOC, componentDoc);
  await write(AGENTS, agentsDoc);
}

beforeEach(async () => {
  repo = await mkdtemp(path.join(tmpdir(), "docs-skeleton-lint-"));
  await promisify(execFile)("git", ["init", "-q"], { cwd: repo });
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

describe("docsSkeletonGaps", () => {
  it("finds no gap in a skeleton with one component", async () => {
    await writeSkeleton();

    expect(docsSkeletonGaps(repo)).toEqual([]);
  });

  it("lists every piece of the skeleton in a repo that has none", () => {
    expect(docsSkeletonGaps(repo)).toEqual([
      "docs/design/purpose.md: missing",
      "docs/design/never.md: missing",
      "docs/design/together.md: missing",
      `${LIST}: missing`,
    ]);
  });

  it("reports a doc for the whole product that holds only its title", async () => {
    await writeSkeleton();
    await write("docs/design/never.md", "# Never\n");

    expect(docsSkeletonGaps(repo)).toEqual(["docs/design/never.md: empty"]);
  });

  it("reports a doc for the whole product that holds only its title and a comment", async () => {
    await writeSkeleton();
    await write("docs/design/together.md", "# Together\n\n<!-- TODO: write\nthis -->\n");

    expect(docsSkeletonGaps(repo)).toEqual(["docs/design/together.md: empty"]);
  });

  it("reports a listed component that has no link to a doc, and one whose doc does not exist", async () => {
    await writeSkeleton();
    await write(
      LIST,
      `${listItem}\n- Chats\n- [Agents](components/agents.md): \`packages/core/src/agent\`\n`,
    );

    expect(docsSkeletonGaps(repo)).toEqual([
      `${LIST}: component "Chats" has no link to its doc in docs/design/components/`,
      "docs/design/components/agents.md: missing",
      "packages/core/src/agent/AGENTS.md: no link to docs/design/components/agents.md",
    ]);
  });

  it("reports a listed component that names no folder of code", async () => {
    await writeSkeleton();
    await write(LIST, "- [Connections](components/connections.md)\n");

    expect(docsSkeletonGaps(repo)).toEqual([
      `${LIST}: component "Connections" names no folder of code`,
      `${LIST}: no component covers ${FOLDER}`,
    ]);
  });

  it("reports a folder that two components name, and a doc that two components link", async () => {
    await writeSkeleton();
    await write("docs/design/components/accounts.md", componentDoc);
    await write(
      AGENTS,
      `${agentsDoc}- Also read [accounts](/docs/design/components/accounts.md).\n`,
    );
    await write(
      LIST,
      [
        listItem,
        `- [Accounts](components/accounts.md): \`${FOLDER}/\``,
        "- [Devices](components/connections.md): `packages/core/src/devices`",
      ].join("\n"),
    );
    await write("packages/core/src/devices/AGENTS.md", agentsDoc);

    expect(docsSkeletonGaps(repo)).toEqual([
      `${LIST}: ${FOLDER} is named by two components`,
      `${LIST}: ${DOC} is the doc of two components`,
    ]);
  });

  it("reports a component doc that the list does not name", async () => {
    await writeSkeleton();
    await write("docs/design/components/chats.md", componentDoc);

    expect(docsSkeletonGaps(repo)).toEqual([
      `docs/design/components/chats.md: not listed in ${LIST}`,
    ]);
  });

  it("reports a folder whose AGENTS.md does not link to the component's doc", async () => {
    await writeSkeleton();
    await write("packages/core/src/devices/AGENTS.md", "# packages/core/src/devices/\n");
    await write(LIST, `${listItem}, \`packages/core/src/devices/\`\n`);

    expect(docsSkeletonGaps(repo)).toEqual([
      `packages/core/src/devices/AGENTS.md: no link to ${DOC}`,
    ]);
  });

  it("reports each section a component doc lacks, one that is not of the six, and a wrong order", async () => {
    await writeSkeleton();
    await write(
      DOC,
      [
        "# Connections",
        "## Concepts",
        "| Word | What it is |",
        "| --- | --- |",
        "| Account | A presence on a platform. |",
        "## Purpose",
        "Connections holds access.",
        "## Notes",
        "Written last week.",
      ].join("\n"),
    );

    expect(docsSkeletonGaps(repo)).toEqual([
      `${DOC}: no "Constraints"`,
      `${DOC}: no "Behavior at the edges"`,
      `${DOC}: no "What it uses"`,
      `${DOC}: no "Design decisions"`,
      `${DOC}: "Notes" is not one of the six sections`,
      `${DOC}: the sections are out of order`,
    ]);
  });

  it("reports an empty section, except Design decisions", async () => {
    await writeSkeleton();
    await write(
      DOC,
      componentDoc.replace(/- \*\*One connection.*\n/, "").replace(/### Chosen[\s\S]*$/, ""),
    );

    expect(docsSkeletonGaps(repo)).toEqual([`${DOC}: "Constraints" is empty`]);
  });

  it("reports Concepts with no table of words, and Behavior at the edges with no numbered line", async () => {
    await writeSkeleton();
    await write(
      DOC,
      componentDoc.replace(/\| Word[\s\S]*?reaches\. \|\n/, "").replace("1. **It", "- **It"),
    );

    expect(docsSkeletonGaps(repo)).toEqual([
      `${DOC}: "Concepts" has no table of words`,
      `${DOC}: "Behavior at the edges" has no numbered line`,
    ]);
  });

  it("reports a line of Behavior at the edges that has no number", async () => {
    await writeSkeleton();
    await write(
      DOC,
      componentDoc.replace(/(1\. \*\*It delivers.*)/, "$1\n- **It refuses a second account.**"),
    );

    expect(docsSkeletonGaps(repo)).toEqual([
      `${DOC}: "Behavior at the edges" has a line with no number: "**It refuses a second account.**"`,
    ]);
  });

  it("reports a paragraph of Behavior at the edges that stands outside the numbered list", async () => {
    await writeSkeleton();
    await write(
      DOC,
      componentDoc.replace(
        /(1\. \*\*It delivers.*)/,
        "What code outside can rely on.\nA number is an id.\n\n$1\nIt keeps the order.\n\n   A repeat has the same id.",
      ),
    );

    expect(docsSkeletonGaps(repo)).toEqual([
      `${DOC}: "Behavior at the edges" has a line with no number: "What code outside can rely"`,
    ]);
  });

  it("reports a component doc that breaks the rules while the list is still missing", async () => {
    await write(DOC, "# Connections\n\n## Purpose\n\nConnections holds access.\n");

    expect(docsSkeletonGaps(repo)).toEqual([
      "docs/design/purpose.md: missing",
      "docs/design/never.md: missing",
      "docs/design/together.md: missing",
      `${LIST}: missing`,
      `${DOC}: not listed in ${LIST}`,
      `${DOC}: no "Concepts"`,
      `${DOC}: no "Constraints"`,
      `${DOC}: no "Behavior at the edges"`,
      `${DOC}: no "What it uses"`,
      `${DOC}: no "Design decisions"`,
    ]);
  });

  it("reads a doc with Windows line endings like any other", async () => {
    await writeSkeleton();
    await write(LIST, `# Components\r\n\r\n${listItem}\r\n`);
    await write(DOC, componentDoc.replaceAll("\n", "\r\n"));

    expect(docsSkeletonGaps(repo)).toEqual([]);
  });

  it("does not count a header with no delimiter row, or a row that stands apart, as the table of words", async () => {
    await writeSkeleton();
    await write(DOC, componentDoc.replace("| --- | --- |", "The words follow."));

    expect(docsSkeletonGaps(repo)).toEqual([`${DOC}: "Concepts" has no table of words`]);

    await write(DOC, componentDoc.replace(/(\| --- \| --- \|)\n/, "$1\n\nA note.\n\n"));

    expect(docsSkeletonGaps(repo)).toEqual([`${DOC}: "Concepts" has no table of words`]);
  });

  it("reports a number that two lines of Behavior at the edges share", async () => {
    await writeSkeleton();
    await write(
      DOC,
      componentDoc.replace(/(1\. \*\*It delivers.*)/, "$1\n1. **It refuses a second account.**"),
    );

    expect(docsSkeletonGaps(repo)).toEqual([
      `${DOC}: "Behavior at the edges" gives the number 1 to two lines`,
    ]);
  });

  it("reports an item with no lead in bold, and a part of Design decisions that is not one of its three", async () => {
    await writeSkeleton();
    await write(
      DOC,
      componentDoc
        .replace("- **One connection, one account.** A", "- A")
        .replace("### Chosen", "### Rejected"),
    );

    expect(docsSkeletonGaps(repo)).toEqual([
      `${DOC}: an item under "Constraints" opens with no lead in bold: "A connection never moves to"`,
      `${DOC}: "Design decisions" has a part "Rejected" that is not one of its three`,
    ]);
  });

  it("reports a decision that stands under none of the three parts", async () => {
    await writeSkeleton();
    await write(DOC, componentDoc.replace("### Chosen\n\n", ""));

    expect(docsSkeletonGaps(repo)).toEqual([
      `${DOC}: "Design decisions" has an entry under none of its three parts: "**A fix makes a new"`,
    ]);

    await write(
      DOC,
      componentDoc.replace("### Chosen", "**Rome signs in once.** A paragraph.\n\n### Chosen"),
    );

    expect(docsSkeletonGaps(repo)).toEqual([
      `${DOC}: "Design decisions" has an entry under none of its three parts: "**Rome signs in once.** A"`,
    ]);
  });

  it("does not count a section that only appears in a code example", async () => {
    await writeSkeleton();
    await write(DOC, componentDoc.replace("## Constraints", "```\n## Constraints\n```"));

    expect(docsSkeletonGaps(repo)).toEqual([`${DOC}: no "Constraints"`]);
  });

  it("does not count a section that only a comment fills, or a section inside a comment", async () => {
    await writeSkeleton();
    await write(
      DOC,
      componentDoc
        .replace(/Connections holds the access.*/, "<!-- TODO -->")
        .replace(/(## What it uses\n\n.*)/, "<!--\n$1\n-->"),
    );

    expect(docsSkeletonGaps(repo)).toEqual([
      `${DOC}: no "What it uses"`,
      `${DOC}: "Purpose" is empty`,
    ]);
  });

  it("reads a comment opener in inline code or in a code block as text", async () => {
    await writeSkeleton();
    await write(
      DOC,
      componentDoc.replace(
        "## Concepts",
        "A doc never holds `<!--` in a line.\n\n```\n<!--\n```\n\n## Concepts",
      ),
    );

    expect(docsSkeletonGaps(repo)).toEqual([]);
  });

  it("reads a fence inside a comment as part of the comment", async () => {
    await writeSkeleton();
    await write(DOC, `<!--\n\`\`\`\nTODO example\n-->\n${componentDoc}`);

    expect(docsSkeletonGaps(repo)).toEqual([]);
  });

  it("does not count a section inside a tilde block, or inside a block that a shorter fence cannot close", async () => {
    await writeSkeleton();
    await write(
      DOC,
      componentDoc
        .replace("## Purpose", "~~~\n## Purpose\n~~~\n")
        .replace("## Constraints", "````\n```\n## Constraints\n```\n````\n"),
    );

    expect(docsSkeletonGaps(repo)).toEqual([`${DOC}: no "Purpose"`, `${DOC}: no "Constraints"`]);
  });

  it("reads an indented item of the list as a note, not as a component", async () => {
    await writeSkeleton();
    await write(LIST, `${listItem}\n  - owns accounts\n`);

    expect(docsSkeletonGaps(repo)).toEqual([]);
  });

  it("reads an item of the list that runs over several lines as one item", async () => {
    await writeSkeleton();
    await write("packages/web/src/main.ts", "");
    await write(
      LIST,
      [
        "- [Connections](components/connections.md):",
        `  \`${FOLDER}\``,
        "",
        "## Not components",
        "",
        "- `packages/web/`:",
        "  the dashboard has no doc yet.",
      ].join("\n"),
    );

    expect(docsSkeletonGaps(repo)).toEqual([]);
  });

  it("reports each folder of code that no component covers, except one named under Not components or one git ignores", async () => {
    await writeSkeleton();
    await write("packages/core/src/chats/index.ts", "");
    await write("packages/core/src/test/kit.ts", "");
    await write("packages/core/drizzle/0001.sql", "");
    await write("packages/web/src/main.ts", "");
    await write("packages/ui/src/button.ts", "");
    await write("docs/design/components/ui.md", componentDoc);
    await write(
      "packages/ui/AGENTS.md",
      "# packages/ui/\n\n[UI kit](/docs/design/components/ui.md)\n",
    );
    await write(".gitignore", "node_modules\n");
    await write("packages/old/node_modules/left/index.js", "");
    await write(
      LIST,
      [
        listItem,
        "- [UI kit](components/ui.md): `packages/ui/`",
        "",
        "## Not components",
        "",
        "- `packages/core/src/test/`: helpers for tests.",
      ].join("\n"),
    );

    expect(docsSkeletonGaps(repo)).toEqual([
      `${LIST}: no component covers packages/web`,
      `${LIST}: no component covers packages/core/drizzle`,
      `${LIST}: no component covers packages/core/src/chats`,
    ]);
  });

  it("reports a folder named under Not components with no reason", async () => {
    await writeSkeleton();
    await write("packages/web/src/main.ts", "");
    await write(LIST, `${listItem}\n\n## Not components\n\n- \`packages/web/\`\n`);

    expect(docsSkeletonGaps(repo)).toEqual([
      `${LIST}: "Not components" names packages/web with no reason`,
    ]);
  });

  it("does not follow a link that sits in inline code, in the list or in an AGENTS.md", async () => {
    await writeSkeleton();
    await write(LIST, `${listItem}\n- \`[UI](components/ui.md)\`\n`);
    await write(AGENTS, agentsDoc.replace(/(\[the doc\]\(.*\))/, "`$1`"));

    expect(docsSkeletonGaps(repo)).toEqual([
      `${AGENTS}: no link to ${DOC}`,
      `${LIST}: component "\`[UI](components/ui.md)\`" has no link to its doc in docs/design/components/`,
    ]);
  });

  it("reads a relative link from the folder of the file that holds it", async () => {
    await writeSkeleton();
    await write(AGENTS, agentsDoc.replace(`/${DOC}`, `../../../../${DOC}`));

    expect(docsSkeletonGaps(repo)).toEqual([]);
  });
});

describe("judge", () => {
  it("passes when the gaps found are exactly the known ones", () => {
    expect(judge(["a: missing"], ["a: missing"])).toEqual({ fresh: [], closed: [] });
  });

  it("fails on a gap that is not listed, and on a listed gap that is closed", () => {
    expect(judge(["b: missing"], ["a: missing"])).toEqual({
      fresh: ["b: missing"],
      closed: ["a: missing"],
    });
  });
});

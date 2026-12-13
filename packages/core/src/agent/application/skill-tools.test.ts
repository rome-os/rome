import { describe, expect, it } from "@rstest/core";
import type { Skill, SkillCatalog } from "../domain/skill.js";
import { romeToolRunner } from "./rome-tool-runner.js";
import { appSkills, skillTools } from "./skill-tools.js";

const getPrDiff: Skill = {
  name: "code-review:get-pr-diff",
  localName: "get-pr-diff",
  description: "Fetch a PR diff",
  content: "# get-pr-diff",
  ownerType: "app",
  ownerId: "code-review",
};

// Stands in for the catalog's own resolution, tested in app-host/skill-loader.test.ts.
const catalog: SkillCatalog = {
  list: () => [getPrDiff],
  find: (name) => (name === getPrDiff.name || name === getPrDiff.localName ? getPrDiff : undefined),
};

const log = { info: () => {}, warn: () => {}, error: () => {} };

async function readSkill(skillName: string) {
  const tool = skillTools(catalog, romeToolRunner(log)).find((t) => t.name === "read_skill")!;
  return await tool.handler({ skill_name: skillName });
}

describe("read_skill", () => {
  it("reads a skill by its full id", async () => {
    const result = await readSkill("code-review:get-pr-diff");
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual({
      name: "code-review:get-pr-diff",
      content: "# get-pr-diff",
    });
  });

  it("reads a skill by a short name the catalog resolves, and answers with the full id", async () => {
    const result = await readSkill("get-pr-diff");
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual({
      name: "code-review:get-pr-diff",
      content: "# get-pr-diff",
    });
  });

  it("fails for a name the catalog does not resolve", async () => {
    const result = await readSkill("code-review-expert");
    expect(result).toEqual({
      content: [{ type: "text", text: "Unknown skill: code-review-expert" }],
      isError: true,
    });
  });
});

describe("list_skills", () => {
  it("lists skill names only, so a large catalog still fits in one tool result", async () => {
    const tool = skillTools(catalog, romeToolRunner(log)).find((t) => t.name === "list_skills")!;
    const result = await tool.handler({});
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual([{ name: "code-review:get-pr-diff" }]);
  });
});

describe("appSkills", () => {
  const other: Skill = { ...getPrDiff, name: "notes:howto", localName: "howto", ownerId: "notes" };
  const shipped: Skill = { ...getPrDiff, directory: "/apps/code-review/skills/x", files: ["a.md"] };
  const both: SkillCatalog = {
    list: () => [shipped, other],
    find: (name) => [shipped, other].find((skill) => skill.name === name),
  };

  it("reads the chat's app's own skills alone, without the folder they ship in", () => {
    const skills = appSkills(both, "code-review");
    expect(skills.list()).toEqual([getPrDiff]);
    expect(skills.find("code-review:get-pr-diff")).toEqual(getPrDiff);
    expect(skills.find("notes:howto")).toBeUndefined();
  });

  it("reads none in a chat with no app", () => {
    expect(appSkills(both, undefined).list()).toEqual([]);
  });
});

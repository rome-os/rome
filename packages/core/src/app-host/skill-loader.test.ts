import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "@rstest/core";
import type { Skill } from "../agent/index.js";
import { createEmptyLegacyArtifactBindings, type ArtifactId } from "../apps/artifact-id.js";
import { findSkill, listCompanionFiles } from "./skill-loader.js";

function skill(name: string): Skill {
  const [ownerId, localName] = name.split(":");
  return { name, localName, description: "", content: `# ${name}`, ownerType: "app", ownerId };
}

describe("findSkill", () => {
  const review = skill("code-review:get-pr-diff");
  const other = skill("other-app:get-pr-diff");
  const skills = [review, other];
  const bindings = createEmptyLegacyArtifactBindings();
  bindings.skill["get-pr-diff"] = "code-review:get-pr-diff" as ArtifactId;

  it("finds a skill by its full id", () => {
    expect(findSkill(skills, "code-review:get-pr-diff", bindings)).toBe(review);
    expect(findSkill(skills, "other-app:get-pr-diff", bindings)).toBe(other);
  });

  it("finds the skill a short name is bound to", () => {
    expect(findSkill(skills, "get-pr-diff", bindings)).toBe(review);
    expect(findSkill(skills, " get-pr-diff ", bindings)).toBe(review);
  });

  it("finds nothing for an unbound short name, an unknown full id or an empty name", () => {
    expect(findSkill(skills, "code-review-expert", bindings)).toBeUndefined();
    expect(findSkill(skills, "code-review:missing", bindings)).toBeUndefined();
    expect(findSkill(skills, "", bindings)).toBeUndefined();
  });

  it("finds nothing for a short name bound to a skill that is no longer installed", () => {
    expect(findSkill([other], "get-pr-diff", bindings)).toBeUndefined();
  });
});

describe("listCompanionFiles", () => {
  it("lists every visible file beside SKILL.md, sorted, with nested paths", async () => {
    const dir = await mkdtemp(join(tmpdir(), "skill-companions-"));
    try {
      await writeFile(join(dir, "SKILL.md"), "---\nname: a\ndescription: b\n---");
      await writeFile(join(dir, "SHARING.md"), "x");
      await writeFile(join(dir, "PUBLISHING.md"), "x");
      await mkdir(join(dir, "music"));
      await writeFile(join(dir, "music", "track.md"), "x");
      await mkdir(join(dir, "node_modules", "pkg"), { recursive: true });
      await writeFile(join(dir, "node_modules", "pkg", "index.js"), "x");
      await writeFile(join(dir, ".env"), "SECRET=x");
      await mkdir(join(dir, ".git"));
      await writeFile(join(dir, ".git", "HEAD"), "x");

      expect(await listCompanionFiles(dir)).toEqual([
        "PUBLISHING.md",
        "SHARING.md",
        "music/track.md",
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns an empty list for a SKILL.md-only or missing directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "skill-companions-"));
    try {
      await writeFile(join(dir, "SKILL.md"), "x");
      expect(await listCompanionFiles(dir)).toEqual([]);
      expect(await listCompanionFiles(join(dir, "missing"))).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/**
 * `applyGuardianProfile` — the one write path for the guardian profile. Pins:
 *   - a blank name with nothing stored writes nothing;
 *   - a write names the guardian's person, and writes the settings and the
 *     profile notes, and no row of People's `persons`;
 *   - a rename refreshes the notes from the merge of stored and given fields,
 *     so a name-only write does not drop the timezone or the agent purpose
 *     from the notes;
 *   - a timezone goes through the shared timezone write;
 *   - a later write keeps what the memory agents added to the notes;
 *   - only the profile's own keys reach the settings KV.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, rs } from "@rstest/core";

const state = rs.hoisted(() => ({ memoryDir: "" }));

// The profile memory root is a temp dir per test, so the path helpers resolve
// against it rather than against the real profile dir.
rs.mock("../../../profile-memory.js", () => ({
  ensureProfileMemoryInitialized: rs.fn(() => state.memoryDir),
  getRelationshipDir: rs.fn(() => `${state.memoryDir}/relationship`),
  getGuardianProfileFile: rs.fn(() => `${state.memoryDir}/relationship/GUARDIAN.md`),
  GUARDIAN_PROFILE_PATH: "memory/relationship/GUARDIAN.md",
}));

import { persons, settings } from "../../../db/schema.js";
import { SettingsRepository } from "../../../db/repositories/settings.js";
import { GUARDIAN_TIMEZONE_SETTING_KEY } from "../../timezone.js";
import { createTestDb } from "../../../test/db.js";
import { guardianAuth } from "../../../db/schema.js";
import {
  repairGuardianName,
  applyGuardianName,
  applyAgentName,
  applyGuardianProfile,
  applySetupDefaults,
  defaultGuardianName,
  writeGuardianBackground,
} from "./guardian-profile.js";
import { AGENT_PRESETS } from "../../../lib/agent-presets.js";

const testDb = createTestDb();
afterAll(() => testDb.close());

let settingsRepo: SettingsRepository;
let reactivateFloating: ReturnType<typeof rs.fn>;
let renamed: string[];

beforeEach(() => {
  testDb.db.delete(persons).run();
  testDb.db.delete(settings).run();
  state.memoryDir = mkdtempSync(join(tmpdir(), "guardian-profile-"));
  settingsRepo = new SettingsRepository(testDb.db);
  reactivateFloating = rs.fn(async () => {});
  renamed = [];
});

function deps() {
  return {
    db: testDb.db,
    settingsRepo,
    reactivateFloating,
    renameGuardian: async (name: string) => {
      renamed.push(name);
    },
  };
}

function personsRows() {
  return testDb.db.select().from(persons).all();
}

function writeNotes(relativePath: string, body: string): void {
  const path = join(state.memoryDir, relativePath);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
}

describe("applySetupDefaults", () => {
  beforeEach(() => {
    testDb.db.delete(guardianAuth).run();
    testDb.db
      .insert(guardianAuth)
      .values({ id: "g1", userId: "u", passwordHash: "x", createdAt: new Date() })
      .run();
  });

  it("repairs a stored account ID once and leaves later names alone", async () => {
    testDb.db.update(guardianAuth).set({ accountId: "old-id" }).run();
    await settingsRepo.set("guardianName", "old-id");
    writeNotes("relationship/GUARDIAN.md", "# Guardian Profile\n**Name:** old-id\nKeep this");
    await repairGuardianName(deps());
    expect(await settingsRepo.get("guardianName")).toBe("Guardian");
    expect(readFileSync(join(state.memoryDir, "relationship/GUARDIAN.md"), "utf8")).toContain(
      "**Name:** Guardian\nKeep this",
    );
    await settingsRepo.set("guardianName", "Alice");
    await repairGuardianName(deps());
    expect(renamed).toEqual(["Guardian"]);
    expect(await settingsRepo.get("guardianName")).toBe("Alice");
  });

  it("gives the agent a random preset's name and purpose by default", async () => {
    await applySetupDefaults("Alex", deps());

    const name = await settingsRepo.get<string>("agentName");
    const preset = AGENT_PRESETS.find((candidate) => candidate.name === name);
    expect(preset).toBeDefined();
    expect(await settingsRepo.get("agentPurpose")).toBe(preset?.purpose);
    expect(testDb.db.select().from(guardianAuth).all()[0].onboardingComplete).toBe(true);
  });

  it("writes the name the guardian chose, trimmed, without a preset's purpose", async () => {
    await applySetupDefaults("Alex", deps(), { agentName: " Bolt " });

    expect(await settingsRepo.get("agentName")).toBe("Bolt");
    expect(await settingsRepo.get("agentPurpose")).toBeNull();
    const identity = readFileSync(join(state.memoryDir, "IDENTITY.md"), "utf8");
    expect(identity).toContain("**Agent Name:** Bolt");
    expect(identity).not.toContain("## Purpose");
  });

  it("falls back to a preset for a blank chosen name", async () => {
    await applySetupDefaults("Alex", deps(), { agentName: "  " });

    const name = await settingsRepo.get<string>("agentName");
    expect(AGENT_PRESETS.some((candidate) => candidate.name === name)).toBe(true);
  });
});

describe("writeGuardianBackground", () => {
  const guardianFile = () => join(state.memoryDir, "relationship", "GUARDIAN.md");

  it("adds a Background section after the profile lines it finds", () => {
    writeNotes("relationship/GUARDIAN.md", "# Guardian Profile\n\n**Name:** Alex\n");

    writeGuardianBackground("- Profession: Design");

    expect(readFileSync(guardianFile(), "utf8")).toBe(
      "# Guardian Profile\n\n**Name:** Alex\n\n## Background\n\n- Profession: Design\n",
    );
  });

  it("creates the file when there is none", () => {
    writeGuardianBackground("- Profession: Design");

    expect(readFileSync(guardianFile(), "utf8")).toContain("## Background\n\n- Profession: Design");
  });

  it("leaves an existing Background section alone, so a second call never duplicates it", () => {
    writeGuardianBackground("- Profession: Design");
    writeGuardianBackground("- Profession: Something else");

    const notes = readFileSync(guardianFile(), "utf8");
    expect(notes.match(/## Background/g)).toHaveLength(1);
    expect(notes).toContain("- Profession: Design");
    expect(notes).not.toContain("Something else");
  });
});

describe("applyGuardianProfile", () => {
  it("rejects a blank name with nothing stored and writes nothing", async () => {
    const result = await applyGuardianProfile({ guardianName: "  ", agentName: "Atlas" }, deps());

    expect(result).toEqual({ ok: false, error: "guardian_name_required" });
    expect(renamed).toEqual([]);
    expect(await settingsRepo.get("agentName")).toBeNull();
    expect(existsSync(join(state.memoryDir, "IDENTITY.md"))).toBe(false);
  });

  it("keeps what the memory agents wrote when a later write updates the names", async () => {
    // What the box looks like after a while: the Concierge has folded the
    // guardian's answers into GUARDIAN.md and `dream` has added to IDENTITY.md.
    writeNotes(
      "relationship/GUARDIAN.md",
      [
        "# Guardian Profile",
        "",
        "**Name:** Alex",
        "",
        "## Goals & current focus",
        "",
        "- Shipping the Rome onboarding rewrite",
        "",
      ].join("\n"),
    );
    writeNotes(
      "IDENTITY.md",
      ["# Identity", "", "**Agent Name:** Atlas", "", "## Values", "", "- Answer briefly", ""].join(
        "\n",
      ),
    );

    // A rename in the profile settings.
    const result = await applyGuardianProfile(
      { guardianName: "Alexandra", agentName: "Nova" },
      deps(),
    );

    expect(result).toMatchObject({ ok: true });
    const guardian = readFileSync(join(state.memoryDir, "relationship", "GUARDIAN.md"), "utf8");
    expect(guardian).toContain("**Name:** Alexandra");
    expect(guardian).not.toContain("**Name:** Alex\n");
    expect(guardian).toContain("## Goals & current focus");
    expect(guardian).toContain("- Shipping the Rome onboarding rewrite");
    const identity = readFileSync(join(state.memoryDir, "IDENTITY.md"), "utf8");
    expect(identity).toContain("**Agent Name:** Nova");
    expect(identity).toContain("## Values");
    expect(identity).toContain("- Answer briefly");
  });

  it("writes only the profile's own settings keys", async () => {
    const result = await applyGuardianProfile(
      { guardianName: "Alex Doe", onboardingComplete: true } as never,
      deps(),
    );

    expect(result).toMatchObject({ ok: true });
    expect(await settingsRepo.get("guardianName")).toBe("Alex Doe");
    expect(await settingsRepo.get("onboardingComplete")).toBeNull();
  });

  it("names the guardian's person, and writes the settings and the profile notes but no `persons` row", async () => {
    const result = await applyGuardianProfile(
      { guardianName: " Alex Doe ", agentName: "Atlas", agentPurpose: "A creature of weight." },
      deps(),
    );

    expect(result).toEqual({ ok: true, guardianName: "Alex Doe" });
    expect(renamed).toEqual(["Alex Doe"]);
    expect(personsRows()).toEqual([]);
    expect(await settingsRepo.get("guardianName")).toBe("Alex Doe");
    expect(await settingsRepo.get("agentName")).toBe("Atlas");
    expect(await settingsRepo.get("agentPurpose")).toBe("A creature of weight.");
    expect(readFileSync(join(state.memoryDir, "relationship", "GUARDIAN.md"), "utf8")).toContain(
      "**Name:** Alex Doe",
    );
    const identity = readFileSync(join(state.memoryDir, "IDENTITY.md"), "utf8");
    expect(identity).toContain("**Agent Name:** Atlas");
    expect(identity).toContain("A creature of weight.");
  });

  it("renames the guardian's person and keeps stored fields in the notes on a partial write", async () => {
    await applyGuardianProfile(
      {
        guardianName: "Alex",
        agentName: "Atlas",
        agentPurpose: "A creature of weight.",
        guardianTimezone: "Asia/Tokyo",
      },
      deps(),
    );

    const result = await applyGuardianProfile(
      { guardianName: "Alexandra", agentName: "Nova" },
      deps(),
    );

    expect(result).toMatchObject({ ok: true, guardianName: "Alexandra" });
    expect(renamed).toEqual(["Alex", "Alexandra"]);
    expect(personsRows()).toEqual([]);
    expect(await settingsRepo.get("guardianName")).toBe("Alexandra");
    expect(await settingsRepo.get("agentName")).toBe("Nova");
    expect(await settingsRepo.get("agentPurpose")).toBe("A creature of weight.");
    const guardianNotes = readFileSync(
      join(state.memoryDir, "relationship", "GUARDIAN.md"),
      "utf8",
    );
    expect(guardianNotes).toContain("**Name:** Alexandra");
    expect(guardianNotes).toContain("**Timezone:** Asia/Tokyo");
    const identity = readFileSync(join(state.memoryDir, "IDENTITY.md"), "utf8");
    expect(identity).toContain("**Agent Name:** Nova");
    expect(identity).toContain("A creature of weight.");
  });

  it("keeps the stored name when the write carries only the agent name", async () => {
    await applyGuardianProfile({ guardianName: "Alex" }, deps());

    const result = await applyGuardianProfile({ agentName: "Nova" }, deps());

    expect(result).toMatchObject({ ok: true, guardianName: "Alex" });
    expect(await settingsRepo.get("guardianName")).toBe("Alex");
    expect(await settingsRepo.get("agentName")).toBe("Nova");
  });

  it("routes the timezone through the shared write and reschedules floating routines", async () => {
    await applyGuardianProfile({ guardianName: "Alex", guardianTimezone: "Asia/Tokyo" }, deps());

    expect(await settingsRepo.get(GUARDIAN_TIMEZONE_SETTING_KEY)).toBe("Asia/Tokyo");
    expect(reactivateFloating).toHaveBeenCalledOnce();
  });

  it("skips an invalid timezone without failing the write", async () => {
    const result = await applyGuardianProfile(
      { guardianName: "Alex", guardianTimezone: "Mars/Olympus" },
      deps(),
    );

    expect(result).toMatchObject({ ok: true });
    expect(await settingsRepo.get(GUARDIAN_TIMEZONE_SETTING_KEY)).toBeNull();
    expect(reactivateFloating).not.toHaveBeenCalled();
  });
});

it("renames the person and agent without replaying the other setup fields", async () => {
  writeNotes(
    "relationship/GUARDIAN.md",
    ["# Guardian Profile", "**Name:** Previous", "Keep my note"].join("\n"),
  );
  writeNotes(
    "IDENTITY.md",
    ["# Identity", "**Agent Name:** Previous", "Keep my purpose"].join("\n"),
  );
  await applyGuardianName("Alex", deps());
  await applyAgentName("Nova", settingsRepo);
  expect(renamed).toEqual(["Alex"]);
  expect(await settingsRepo.get("guardianName")).toBe("Alex");
  expect(await settingsRepo.get("agentName")).toBe("Nova");
  expect(readFileSync(join(state.memoryDir, "relationship/GUARDIAN.md"), "utf8")).toContain(
    "**Name:** Alex\nKeep my note",
  );
  expect(readFileSync(join(state.memoryDir, "IDENTITY.md"), "utf8")).toContain(
    "**Agent Name:** Nova\nKeep my purpose",
  );
});

describe("defaultGuardianName", () => {
  it("never greets a prepared guardian by their placeholder email", () => {
    expect(defaultGuardianName({ email: "account-id@setup.invalid" })).toBe("Guardian");
  });
  it("prefers the name claim, then the email local part, then Guardian", () => {
    expect(defaultGuardianName({ name: " Alex Doe ", email: "alex@example.com" })).toBe("Alex Doe");
    expect(defaultGuardianName({ email: "alex.doe@example.com" })).toBe("alex.doe");
    expect(defaultGuardianName({ name: "  ", email: "" })).toBe("Guardian");
    expect(defaultGuardianName({})).toBe("Guardian");
  });
});

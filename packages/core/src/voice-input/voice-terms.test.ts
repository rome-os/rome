import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@rstest/core";
import {
  createVoiceTermsFile,
  MAX_VOICE_TERMS,
  MAX_VOICE_TERM_CHARS,
  MAX_VOICE_TERMS_CHARS,
  parseVoiceTerms,
  readVoiceTerms,
  readVoiceTermsSend,
  replaceIfUnchanged,
  saveVoiceTermsSend,
  turnVoiceTermsOnOnce,
  VOICE_TERMS_ON_DONE_KEY,
  VOICE_TERMS_TEMPLATE,
  withVoiceTermsSend,
} from "./voice-terms.js";

const enabled = (body: string, send = "on") => `---\nsend: ${send}\n---\n${body}`;

describe("voice terms", () => {
  it("reads only Mine and Learned, Mine first, preserving first spelling and excluding Never", () => {
    expect(
      parseVoiceTerms(
        enabled(`
# Voice terms
## LEARNED
- soniox
* Paraformer
## Other
- ignored
## mINe
- Soniox
*  Concierge\u0020\u0020
- concierge
- blocked
## NEVER
* BLOCKED
- paraformer
`),
      ),
    ).toEqual(["Soniox", "Concierge"]);
  });

  it.each([
    "on",
    "ON",
    "true",
    "TRUE",
    "yes",
    "YeS",
    '"on"',
  ])("accepts explicit opt-in %s", (send) => {
    expect(parseVoiceTerms(enabled("## Mine\n- Soniox", send))).toEqual(["Soniox"]);
  });

  it.each([
    "",
    "## Mine\n- Soniox",
    "---\nsend: on\n## Mine\n- Soniox",
    enabled("## Mine\n- Soniox", "off"),
    enabled("## Mine\n- Soniox", "no"),
    enabled("## Mine\n- Soniox", "1"),
    enabled("## Mine\n- Soniox", "[on]"),
    enabled("## Mine\n- Soniox", "["),
    enabled("## Mine\n- Soniox", "on\nsend: off"),
    "---\nother: on\n---\n## Mine\n- Soniox",
    "---\n- send: on\n---\n## Mine\n- Soniox",
  ])("fails closed for absent, disabled or malformed front matter", (text) => {
    expect(parseVoiceTerms(text)).toEqual([]);
  });

  it("drops private-looking, token-like and oversized items", () => {
    const rejected = [
      "a@b.test",
      "https://example.test",
      "WWW.example.test",
      "1a2b3c4d5e6",
      "a".repeat(24),
      "key " + "A_0-".repeat(6),
      "中".repeat(41),
    ];
    const accepted = [
      "GPT 5",
      "中".repeat(MAX_VOICE_TERM_CHARS),
      "a".repeat(23),
      "12345",
      "混合 Soniox",
    ];
    expect(
      parseVoiceTerms(
        enabled(`## Mine\n${[...rejected, ...accepted].map((t) => `- ${t}`).join("\n")}`),
      ),
    ).toEqual(accepted);
  });

  it("keeps slash terms but drops path-looking terms", () => {
    const kept = ["CI/CD", "A/B testing", "I/O", "TCP/IP", "PL/SQL", "a\\b"];
    const paths = [
      "/etc/hosts",
      "~/notes",
      "~\\notes",
      "./a",
      "../x",
      "a/b/c",
      "C:\\Users",
      "C:/Users",
      "\\Users",
      "a/b\\c",
    ];
    expect(
      parseVoiceTerms(enabled(`## Mine\n${[...paths, ...kept].map((t) => `- ${t}`).join("\n")}`)),
    ).toEqual(kept);
  });

  it("caps the count at 150 with Mine ahead of Learned", () => {
    const mine = Array.from({ length: MAX_VOICE_TERMS }, (_, i) => `Term ${i}`);
    expect(
      parseVoiceTerms(
        enabled(`## Learned\n- Extra\n## Mine\n${mine.map((t) => `- ${t}`).join("\n")}`),
      ),
    ).toEqual(mine);
  });

  it("stops at the next term over the character budget, including CJK", () => {
    const terms = Array.from({ length: MAX_VOICE_TERMS_CHARS / 40 }, (_, i) =>
      `${i}`.padEnd(40, "中"),
    );
    const body = `## Mine\n${terms.map((t) => `- ${t}`).join("\n")}\n## Learned\n- 额外\n- A`;
    expect(parseVoiceTerms(enabled(body))).toEqual(terms);
    expect(terms.join("").length).toBe(MAX_VOICE_TERMS_CHARS);
  });

  it("reads a file afresh and tolerates missing, malformed and unreadable files", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "voice-terms-"));
    const file = path.join(dir, "voice-terms.md");
    try {
      expect(await readVoiceTerms(file)).toEqual([]);
      await writeFile(file, enabled("## Mine\n- Soniox"));
      expect(await readVoiceTerms(file)).toEqual(["Soniox"]);
      await writeFile(file, enabled("## Mine\n- Soniox", "off"));
      expect(await readVoiceTerms(file)).toEqual([]);
      await writeFile(file, "---\nsend: [\n---\n## Mine\n- Soniox");
      expect(await readVoiceTerms(file)).toEqual([]);
      await rm(file);
      await mkdir(file);
      expect(await readVoiceTerms(file)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("voice terms switch", () => {
  it("creates Dream's template, with send on or off", () => {
    const dreamPrompt = readFileSync(
      path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../../../../rome_apps/dream/src/agents/dream.yaml",
      ),
      "utf8",
    );
    const block = /```markdown\n(---\nsend: on[\s\S]*?)\n\s*```/.exec(
      dreamPrompt.replace(/^ {2}/gm, ""),
    )?.[1];
    expect(`${block}\n`).toBe(VOICE_TERMS_TEMPLATE);
    expect(withVoiceTermsSend(null, true)).toBe(VOICE_TERMS_TEMPLATE);
    expect(parseVoiceTerms(`${VOICE_TERMS_TEMPLATE}- Soniox`)).toEqual([]);
    expect(
      parseVoiceTerms(VOICE_TERMS_TEMPLATE.replace("## Mine\n", "## Mine\n- Soniox\n")),
    ).toEqual(["Soniox"]);
    const off = withVoiceTermsSend(null, false);
    expect(off).toBe(VOICE_TERMS_TEMPLATE.replace("send: on", "send: off"));
    expect(parseVoiceTerms(off!.replace("## Mine\n", "## Mine\n- Soniox\n"))).toEqual([]);
  });

  it("changes only the send line", () => {
    const file = "---\ntitle: mine\nsend: yes\n---\n# Voice terms\nsend: keep\n## Mine\n- Soniox\n";
    expect(withVoiceTermsSend(file, false)).toBe(file.replace("send: yes", "send: off"));
    expect(withVoiceTermsSend(file, true)).toBe(file.replace("send: yes", "send: on"));
    expect(withVoiceTermsSend("---\r\nsend: off\r\n---\r\n## Mine\r\n", true)).toBe(
      "---\r\nsend: on\r\n---\r\n## Mine\r\n",
    );
  });

  it("adds a send line or front matter that is missing", () => {
    expect(withVoiceTermsSend("---\ntitle: mine\n---\n## Mine\n", true)).toBe(
      "---\nsend: on\ntitle: mine\n---\n## Mine\n",
    );
    expect(withVoiceTermsSend("---\n---\n## Mine\n", true)).toBe("---\nsend: on\n---\n## Mine\n");
    expect(withVoiceTermsSend("## Mine\n- Soniox\n", true)).toBe(
      "---\nsend: on\n---\n## Mine\n- Soniox\n",
    );
  });

  it("changes the send key YAML reads, however it is written", () => {
    expect(withVoiceTermsSend('---\n"send": yes\n---\n', false)).toBe('---\n"send": off\n---\n');
    expect(withVoiceTermsSend("---\nsend:note: keep\nsend: on\n---\n", false)).toBe(
      "---\nsend:note: keep\nsend: off\n---\n",
    );
    expect(withVoiceTermsSend("---\nsend:note: keep\n---\n", true)).toBe(
      "---\nsend: on\nsend:note: keep\n---\n",
    );
    expect(withVoiceTermsSend("---\nsend:\n---\n", true)).toBe("---\nsend: on\n---\n");
    expect(withVoiceTermsSend("---\nsend: # keep\n---\n", true)).toBe(
      "---\nsend: on # keep\n---\n",
    );
    expect(withVoiceTermsSend("---\nsend: |\n  on\n---\n", false)).toBe("---\nsend: off\n---\n");
    expect(withVoiceTermsSend("---\nsend: on # keep this\n---\n", false)).toBe(
      "---\nsend: off # keep this\n---\n",
    );
    for (const file of [
      '---\n"send": yes\n---\n',
      "---\nsend:note: keep\nsend: on\n---\n",
      "---\nsend: # keep\n---\n",
    ]) {
      const off = withVoiceTermsSend(file, false) ?? "";
      expect(parseVoiceTerms(`${off}## Mine\n- Soniox`)).toEqual([]);
      const on = withVoiceTermsSend(file, true) ?? "";
      expect(parseVoiceTerms(`${on}## Mine\n- Soniox`)).toEqual(["Soniox"]);
    }
  });

  it("refuses front matter it cannot read, the send line included", () => {
    expect(withVoiceTermsSend("---\nsend: on\n## Mine\n", false)).toBeNull();
    expect(withVoiceTermsSend("---\ntitle: [\nsend: on\n---\n", false)).toBeNull();
    expect(withVoiceTermsSend("---\nsend: on\nsend: off\n---\n", false)).toBeNull();
    expect(withVoiceTermsSend("---\nsend: [\n---\n", true)).toBeNull();
    expect(withVoiceTermsSend("---\n- send\n---\n", true)).toBeNull();
  });

  it("reads and saves the file", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "voice-terms-"));
    const file = path.join(dir, "voice-terms.md");
    try {
      expect(await readVoiceTermsSend(file)).toEqual({ send: false, exists: false });
      expect(await saveVoiceTermsSend(true, file)).toBe(true);
      expect(await readVoiceTermsSend(file)).toEqual({ send: true, exists: true });
      expect(await readFile(file, "utf8")).toBe(VOICE_TERMS_TEMPLATE);
      expect(await saveVoiceTermsSend(false, file)).toBe(true);
      expect(await readFile(file, "utf8")).toBe(
        VOICE_TERMS_TEMPLATE.replace("send: on", "send: off"),
      );
      const broken = "---\ntitle: [\nsend: on\n---\n";
      await writeFile(file, broken);
      expect(await readVoiceTermsSend(file)).toEqual({ send: false, exists: true });
      expect(await saveVoiceTermsSend(false, file)).toBe(false);
      expect(await readFile(file, "utf8")).toBe(broken);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a result that would not read back as asked, and an empty file", async () => {
    expect(withVoiceTermsSend("---\n{title: mine}\n---\n", true)).not.toBeNull();
    const dir = await mkdtemp(path.join(os.tmpdir(), "voice-terms-"));
    const file = path.join(dir, "voice-terms.md");
    try {
      for (const kept of ["---\n{title: mine}\n---\n## Mine\n- Soniox\n", ""]) {
        for (const send of [true, false]) {
          await writeFile(file, kept);
          expect(await saveVoiceTermsSend(send, file)).toBe(false);
          expect(await readFile(file, "utf8")).toBe(kept);
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps the list whole through overlapping saves", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "voice-terms-"));
    const file = path.join(dir, "voice-terms.md");
    const body = "# Voice terms\n## Mine\n- Soniox\n## Learned\n- Paraformer\n";
    try {
      await writeFile(file, `---\nsend: off\n---\n${body}`);
      const saves = Array.from({ length: 40 }, (_, i) => saveVoiceTermsSend(i % 2 === 0, file));
      expect(await Promise.all(saves)).toEqual(saves.map(() => true));
      expect(await readFile(file, "utf8")).toBe(`---\nsend: off\n---\n${body}`);
      expect((await readdir(dir)).sort()).toEqual(["voice-terms.md"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("goes on saving after a failed save, leaving no temporary file", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "voice-terms-"));
    const file = path.join(dir, "voice-terms.md");
    try {
      await mkdir(file);
      await expect(saveVoiceTermsSend(true, file)).rejects.toThrow();
      await rm(file, { recursive: true });
      expect(await saveVoiceTermsSend(true, file)).toBe(true);
      expect((await readdir(dir)).sort()).toEqual(["voice-terms.md"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("leaves an edit Memory or Dream made after the read in place", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "voice-terms-"));
    const file = path.join(dir, "voice-terms.md");
    const read = "---\nsend: off\n---\n## Never\n";
    const edited = "---\nsend: off\n---\n## Never\n- Secret\n";
    try {
      await writeFile(file, edited);
      expect(await replaceIfUnchanged(file, "---\nsend: on\n---\n## Never\n", read)).toBe(false);
      expect(await readFile(file, "utf8")).toBe(edited);
      expect((await readdir(dir)).sort()).toEqual(["voice-terms.md"]);
      expect(
        await replaceIfUnchanged(file, "---\nsend: on\n---\n## Never\n- Secret\n", edited),
      ).toBe(true);
      expect(await readVoiceTermsSend(file)).toEqual({ send: true, exists: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("creates the file on only when there is none", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "voice-terms-"));
    const file = path.join(dir, "voice-terms.md");
    try {
      await createVoiceTermsFile(file);
      expect(await readFile(file, "utf8")).toBe(VOICE_TERMS_TEMPLATE);
      const off = "---\nsend: off\n---\n## Mine\n- Soniox\n";
      await writeFile(file, off);
      await createVoiceTermsFile(file);
      expect(await readFile(file, "utf8")).toBe(off);
      expect((await readdir(dir)).sort()).toEqual(["voice-terms.md"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("turning voice terms on once", () => {
  const memorySettings = () => {
    const stored = new Map<string, unknown>();
    return {
      stored,
      get: async <T>(key: string) => (stored.has(key) ? (stored.get(key) as T) : null),
      set: async (key: string, value: unknown) => {
        stored.set(key, value);
      },
    };
  };
  const body = "# Voice terms\n## Mine\n- Soniox\n## Learned\n- Paraformer\n## Never\n- Secret\n";

  it("turns a list that is off on, keeping every term, and never again", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "voice-terms-"));
    const file = path.join(dir, "voice-terms.md");
    const settings = memorySettings();
    try {
      await writeFile(file, `---\nsend: off\n---\n${body}`);
      await turnVoiceTermsOnOnce(settings, file);
      expect(await readFile(file, "utf8")).toBe(`---\nsend: on\n---\n${body}`);
      expect(settings.stored.get(VOICE_TERMS_ON_DONE_KEY)).toBe(true);
      // The guardian turns it off again: it stays off.
      expect(await saveVoiceTermsSend(false, file)).toBe(true);
      await turnVoiceTermsOnOnce(settings, file);
      expect(await readFile(file, "utf8")).toBe(`---\nsend: off\n---\n${body}`);
      expect((await readdir(dir)).sort()).toEqual(["voice-terms.md"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("records the run when there is no file, and leaves one made later alone", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "voice-terms-"));
    const file = path.join(dir, "voice-terms.md");
    const settings = memorySettings();
    try {
      await turnVoiceTermsOnOnce(settings, file);
      expect(settings.stored.get(VOICE_TERMS_ON_DONE_KEY)).toBe(true);
      await expect(readFile(file, "utf8")).rejects.toThrow();
      await writeFile(file, `---\nsend: off\n---\n${body}`);
      await turnVoiceTermsOnOnce(settings, file);
      expect(await readFile(file, "utf8")).toBe(`---\nsend: off\n---\n${body}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("leaves a file it cannot read the front matter of, and one already on", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "voice-terms-"));
    const file = path.join(dir, "voice-terms.md");
    try {
      for (const kept of [
        `---\ntitle: [\nsend: off\n---\n${body}`,
        `---\nsend: yes\n---\n${body}`,
      ]) {
        const settings = memorySettings();
        await writeFile(file, kept);
        await turnVoiceTermsOnOnce(settings, file);
        expect(await readFile(file, "utf8")).toBe(kept);
        expect(settings.stored.get(VOICE_TERMS_ON_DONE_KEY)).toBe(true);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("tries again at the next start when the file cannot be read", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "voice-terms-"));
    const file = path.join(dir, "voice-terms.md");
    const settings = memorySettings();
    try {
      await mkdir(file);
      await turnVoiceTermsOnOnce(settings, file);
      expect(settings.stored.has(VOICE_TERMS_ON_DONE_KEY)).toBe(false);
      await rm(file, { recursive: true });
      await writeFile(file, `---\nsend: off\n---\n${body}`);
      await turnVoiceTermsOnOnce(settings, file);
      expect(await readVoiceTermsSend(file)).toEqual({ send: true, exists: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

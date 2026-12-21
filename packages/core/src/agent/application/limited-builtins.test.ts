import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "@rstest/core";
import { isInternalAddress, limitedBuiltinRefusal } from "./limited-builtins.js";

describe("the builtins of a turn with limited tools", () => {
  let root: string;
  let attachmentDir: string;
  let secret: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "limited-builtins-"));
    attachmentDir = join(root, "channel-attachments", "discord_app", "900");
    await mkdir(join(attachmentDir, "msg-1"), { recursive: true });
    await writeFile(join(attachmentDir, "msg-1", "photo.png"), "png");
    secret = join(root, "rome.db");
    await writeFile(secret, "secret");
    await symlink(secret, join(attachmentDir, "msg-1", "link.png"));
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const refusal = (tool: string, input: unknown) =>
    limitedBuiltinRefusal(tool, input, {
      attachmentDir,
      addressesOf: async (host) =>
        host === "rebind.example"
          ? ["127.0.0.1"]
          : host === "nowhere.example"
            ? []
            : ["93.184.216.34"],
    });

  it("refuses the shell, writes and every builtin it does not name", async () => {
    expect(await refusal("Bash", { command: "rome-node device" })).toMatch(/no shell/);
    expect(await refusal("Write", { file_path: "/tmp/x", content: "x" })).toMatch(/no shell/);
    expect(await refusal("Edit", { file_path: "/tmp/x" })).toMatch(/no shell/);
    expect(await refusal("Glob", { pattern: "**" })).toMatch(/no shell/);
    expect(await refusal("Grep", { pattern: "token" })).toMatch(/no shell/);
    expect(await refusal("Task", { prompt: "go" })).toMatch(/no shell/);
  });

  it("lets web search and the plan through, and no other MCP server's tool", async () => {
    expect(await refusal("mcp__chromium__navigate", { url: "https://example.com" })).toMatch(
      /no shell/,
    );
    expect(await refusal("WebSearch", { query: "weather" })).toBeNull();
    expect(await refusal("TodoWrite", { todos: [] })).toBeNull();
    // Claude loads Rome's own deferred tools through it; each is checked when called.
    expect(await refusal("ToolSearch", { query: "say" })).toBeNull();
    // A turn with an output schema, such as the Concierge's triage, answers through it.
    expect(await refusal("StructuredOutput", { decision: "important" })).toBeNull();
  });

  it("reads a file sent in its own chat, and nothing outside it", async () => {
    expect(
      await refusal("Read", { file_path: join(attachmentDir, "msg-1", "photo.png") }),
    ).toBeNull();
    expect(await refusal("Read", { file_path: secret })).toMatch(/only a file/);
    expect(
      await refusal("Read", {
        file_path: join(attachmentDir, "msg-1", "..", "..", "..", "..", "rome.db"),
      }),
    ).toMatch(/only a file/);
    // A link inside the folder to a file outside it is refused.
    expect(await refusal("Read", { file_path: join(attachmentDir, "msg-1", "link.png") })).toMatch(
      /only a file/,
    );
    expect(await refusal("Read", { file_path: "relative.png" })).toMatch(/only a file/);
    expect(
      await limitedBuiltinRefusal(
        "Read",
        { file_path: join(attachmentDir, "msg-1", "photo.png") },
        {},
      ),
    ).toMatch(/only a file/);
  });

  it("fetches a public page, never this machine or its network", async () => {
    expect(await refusal("WebFetch", { url: "https://example.com/a" })).toBeNull();
    for (const url of [
      "http://127.0.0.1:4141/api/personal-data",
      "http://localhost:4141/",
      "http://[::1]:4141/",
      // Node writes a mapped IPv4 address in hex: ::ffff:7f00:1.
      "http://[::ffff:127.0.0.1]:4141/",
      "http://[::ffff:10.0.0.5]/",
      "http://[fd00::5]/",
      "http://10.0.0.5/",
      "http://192.168.1.2/",
      "http://169.254.169.254/latest/meta-data",
      "http://rome-node/",
      "http://printer.local/",
      "https://rebind.example/",
      "https://nowhere.example/",
      "not a url",
    ]) {
      expect(await refusal("WebFetch", { url })).toMatch(/public page/);
    }
  });

  it("tells internal addresses from public ones", () => {
    expect(isInternalAddress("127.0.0.1")).toBe(true);
    expect(isInternalAddress("::ffff:10.1.2.3")).toBe(true);
    expect(isInternalAddress("::ffff:7f00:1")).toBe(true);
    expect(isInternalAddress("::ffff:808:808")).toBe(false);
    expect(isInternalAddress("100.100.1.1")).toBe(true);
    expect(isInternalAddress("172.20.0.1")).toBe(true);
    expect(isInternalAddress("fd12::1")).toBe(true);
    expect(isInternalAddress("fe80::1")).toBe(true);
    expect(isInternalAddress("8.8.8.8")).toBe(false);
    expect(isInternalAddress("172.32.0.1")).toBe(false);
    expect(isInternalAddress("2606:4700::1111")).toBe(false);
  });
});

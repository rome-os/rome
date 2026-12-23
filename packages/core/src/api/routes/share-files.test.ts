import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { sql } from "drizzle-orm";
import type { ChatOutputsResponse } from "@rome/api-types/chat-outputs";
import type {
  ChatShareFilesResponse,
  ProjectFileShareState,
  SharedChatFile,
  ShareLinkSummary,
  SharedFilePayload,
} from "@rome/api-types/shares";
import { runWithSessionActor } from "../../access/session-actor.js";
import { MAX_ASSET_BYTES, storeAssetBytes, storeAssetFromPath } from "../../assets/store.js";
import { ChatOutputs } from "../../chats/outputs/chat-outputs.js";
import { getAssetsDir, getProfileMemoryDir } from "../../paths.js";
import { buildTestDeps, createTestDb, type TestDb, type TestDeps } from "../../test/helpers.js";
import { asGuardian } from "../../test/signed-in.js";
import { shareRoutes } from "./share.js";
import { createWebchatRuntime } from "./webchat.js";

const json = { "Content-Type": "application/json" };

/** Waits until `done` holds, for a second at most. */
async function waitFor(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
}
const admin = { kind: "visitor" as const, accountId: "acct-admin", email: "admin@example.com" };

describe("File links", () => {
  let home: string;
  let projects: string;
  let testDb: TestDb;
  let deps: TestDeps;
  let manage: ReturnType<typeof createWebchatRuntime>["routes"];
  let publicApp: ReturnType<typeof shareRoutes>;
  let report: string;

  /** Chat `chat-1`'s outputs, as its Outputs tab reads them. */
  const outputs = async () =>
    ((await (await manage.request("/chat/sessions/chat-1/outputs")).json()) as ChatOutputsResponse)
      .outputs;
  const outputNamed = async (name: string) => {
    const output = (await outputs()).find((candidate) => candidate.name === name);
    if (!output) throw new Error(`no output ${name}`);
    return output;
  };
  const share = async (name: string, body: object = {}) =>
    manage.request(`/chat/sessions/chat-1/outputs/${(await outputNamed(name)).id}/share`, {
      method: "POST",
      headers: json,
      body: JSON.stringify(body),
    });
  const tokenOf = async (response: Response) => ((await response.json()) as { id: string }).id;
  const copies = () => readdirSync(getAssetsDir()).filter((name) => !name.startsWith("."));

  /**
   * A tool call of chat-1 that wrote `path`, or showed the copy at `asset` of
   * it, which `core:show_file` says it read from `source`.
   */
  async function record(
    id: string,
    path: string,
    asset?: string,
    source?: string,
    sessionId = "chat-1",
  ) {
    const use = asset
      ? {
          type: "tool_use",
          id,
          tool: "execute_action",
          input: { action_name: "core:show_file", json_args: path ? { path } : {} },
        }
      : { type: "tool_use", id, tool: "Write", input: { file_path: path } };
    await deps.webchatRepo.appendTraceBlocks({
      messageId: `${id}-trace`,
      sessionId,
      turnId: id,
      startSeq: 0,
      blocks: [
        { type: "turn_start", turnId: id },
        use,
        {
          type: "tool_result",
          toolUseId: id,
          tool: use.tool,
          output: asset ? JSON.stringify({ url: asset, ...(source ? { source } : {}) }) : "ok",
        },
      ],
    });
  }

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "rome-share-files-"));
    rs.stubEnv("HOME", home);
    rs.stubEnv("ROME_PROFILE", "share-files-test");
    projects = join(home, "projects");
    rs.stubEnv("ROME_PROJECTS_ROOT", projects);
    mkdirSync(join(projects, "demo"), { recursive: true });
    mkdirSync(getProfileMemoryDir(), { recursive: true });
    testDb = createTestDb();
    deps = await buildTestDeps(testDb.db);
    await deps.webchatRepo.createSession("chat-1", "Chat");
    report = join(projects, "demo", "report.txt");
    writeFileSync(report, "first draft");
    await record("w1", report);
    manage = asGuardian(createWebchatRuntime(deps).routes);
    publicApp = shareRoutes(deps);
  });

  afterEach(() => {
    testDb.close();
    rs.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it("opens a copy of the file without signing in, never cached", async () => {
    const created = await share("report.txt");
    expect(created.status).toBe(201);
    const token = await tokenOf(created);

    const page = await publicApp.request(`/share/${token}`);
    expect((await page.json()) as SharedFilePayload).toMatchObject({
      kind: "file",
      title: "report.txt",
      file: { name: "report.txt", fileKind: "text", size: 11 },
      contentUrl: `/api/share/${token}/file`,
    });
    const file = await publicApp.request(`/share/${token}/file`);
    expect(file.status).toBe(200);
    expect(file.headers.get("Cache-Control")).toBe("no-store");
    expect(file.headers.get("Content-Disposition")).toMatch(/^attachment; filename="report.txt"/);
    expect(await file.text()).toBe("first draft");
    // A file link opens no project files.
    expect((await publicApp.request(`/share/${token}/projects/tree`)).status).toBe(404);
    expect(await outputNamed("report.txt")).toMatchObject({
      shareable: true,
      share: { id: token, url: `/share/${token}`, stale: false },
    });
  });

  it("keeps the copy when the file changes, and updates it only when asked", async () => {
    const token = await tokenOf(await share("report.txt"));
    const [firstCopy] = copies();
    writeFileSync(report, "second draft");
    expect(await (await publicApp.request(`/share/${token}/file`)).text()).toBe("first draft");

    const again = await share("report.txt");
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ link: { id: token, url: `/share/${token}` } });

    const updated = await share("report.txt", { update: true });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({ id: token, updated: true });
    expect(await (await publicApp.request(`/share/${token}/file`)).text()).toBe("second draft");
    // The old copy goes once the link opens the new one.
    expect(copies()).toHaveLength(1);
    expect(copies()).not.toContain(firstCopy);
  });

  it("tells the file changed since its copy by its bytes, not its modified time", async () => {
    const token = await tokenOf(await share("report.txt"));
    const stale = async () => (await outputNamed("report.txt")).share?.stale;
    expect(await stale()).toBe(false);
    // The same bytes written again, with a new modified time.
    writeFileSync(report, "first draft");
    utimesSync(report, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
    expect(await stale()).toBe(false);
    // Other bytes of the same size.
    writeFileSync(report, "first DRAFT");
    expect(await stale()).toBe(true);
    await share("report.txt", { update: true });
    expect(await stale()).toBe(false);
    // A file that went keeps its link, which then has nothing to update to.
    rmSync(report);
    expect(await outputNamed("report.txt")).toMatchObject({
      missing: true,
      shareable: false,
      share: { id: token, stale: false },
    });
  });

  it("lets a dashboard admin revoke a link the guardian made, and deletes its copy", async () => {
    const token = await tokenOf(await share("report.txt"));
    const revoked = await runWithSessionActor(admin, () =>
      createWebchatRuntime(deps).routes.request(`/chat/shares/${token}`, { method: "DELETE" }),
    );
    expect(revoked.status).toBe(200);
    expect((await publicApp.request(`/share/${token}/file`)).status).toBe(404);
    expect(copies()).toEqual([]);
    expect(await outputNamed("report.txt")).toMatchObject({ share: null });
    // Sharing it again makes a new link.
    const fresh = await share("report.txt");
    expect(fresh.status).toBe(201);
    expect(await tokenOf(fresh)).not.toBe(token);
  });

  it("lists file links beside chat links, each with its kind and what it opens", async () => {
    const token = await tokenOf(await share("report.txt"));
    const listed = (await (
      await manage.request("/chat/sessions/chat-1/shares")
    ).json()) as ShareLinkSummary[];
    expect(listed).toEqual([
      expect.objectContaining({
        id: token,
        title: "report.txt",
        url: `/share/${token}`,
        kind: "file",
        previewUrl: `/api/share/${token}/file`,
      }),
    ]);
    const all = (await (await manage.request("/chat/shares")).json()) as ShareLinkSummary[];
    expect(all.map((link) => [link.id, link.kind])).toEqual([[token, "file"]]);
  });

  it("opens pictures in the page and runs nothing", async () => {
    const page = join(projects, "demo", "page.html");
    const picture = join(projects, "demo", "chart.png");
    writeFileSync(page, "<script>alert(1)</script>");
    writeFileSync(picture, "png");
    await record("w2", page);
    await record("w3", picture);
    const html = await publicApp.request(`/share/${await tokenOf(await share("page.html"))}/file`);
    expect(html.headers.get("Content-Disposition")).toMatch(/^attachment;/);
    expect(html.headers.get("Content-Security-Policy")).toMatch(/sandbox$/);
    const pictureUrl = `/share/${await tokenOf(await share("chart.png"))}/file`;
    expect((await publicApp.request(pictureUrl)).headers.get("Content-Disposition")).toMatch(
      /^inline;/,
    );
    const download = await publicApp.request(`${pictureUrl}?download=1`);
    expect(download.headers.get("Content-Disposition")).toMatch(/^attachment;/);
  });

  it("refuses a file in memory and a shown copy that names no file", async () => {
    const note = join(getProfileMemoryDir(), "note.md");
    writeFileSync(note, "private");
    await record("w4", note);
    // A name that starts with dots is still inside memory.
    const dotted = join(getProfileMemoryDir(), "..plans.md");
    writeFileSync(dotted, "private");
    await record("w5", dotted);
    // So is a file written through a project link into memory.
    const linked = join(projects, "demo", "linked.md");
    symlinkSync(note, linked);
    await record("w6", linked);
    const copy = await storeAssetBytes(Buffer.from("png"), "loose.png");
    await record("s1", "", copy.url);

    for (const [name, reason] of [
      ["note.md", "memory"],
      ["..plans.md", "memory"],
      ["linked.md", "memory"],
      [copy.fileName, "unknown_source"],
    ]) {
      expect(await outputNamed(name)).toMatchObject({ shareable: false });
      const refused = await share(name);
      expect(refused.status).toBe(422);
      expect(await refused.json()).toMatchObject({ reason });
    }
    expect(existsSync(join(getAssetsDir(), copy.fileName))).toBe(true);
    expect(copies()).toEqual([copy.fileName]);
  });

  it("refuses a shown copy of a link into memory, after the link is gone too", async () => {
    const note = join(getProfileMemoryDir(), "trip-notes.md");
    writeFileSync(note, "private");
    const alias = join(projects, "demo", "alias.md");
    symlinkSync(note, alias);
    const copy = await storeAssetFromPath(alias);
    await record("s3", alias, copy.url, copy.sourcePath);
    rmSync(alias);

    expect(await outputNamed("alias.md")).toMatchObject({ shareable: false });
    const refused = await share("alias.md");
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ reason: "memory" });
  });

  it("shares nothing from a chat on a connection, which still lists its files", async () => {
    // A link made while it was on the dashboard is not offered there either.
    expect((await share("report.txt")).status).toBe(201);
    testDb.db.run(
      sql`UPDATE rome_sessions SET type = 'channel', chat_platform = 'slack' WHERE id = 'chat-1'`,
    );
    expect(await outputNamed("report.txt")).toMatchObject({ shareable: false, share: null });
    const refused = await share("report.txt");
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ reason: "on_connection" });
  });

  it("deletes a file link's copy with its chat, and leaves the chat's own shown copy", async () => {
    const chart = join(projects, "demo", "chart.png");
    writeFileSync(chart, "png");
    const shown = await storeAssetBytes(Buffer.from("png"), "chart.png");
    await record("s4", chart, shown.url);
    await share("report.txt");
    expect(copies()).toHaveLength(2);
    await deps.webchatRepo.deleteSession("chat-1");
    await waitFor(() => copies().length === 1);
    expect(copies()).toEqual([shown.fileName]);
  });

  it("never offers to roll a link back to an older shown copy", async () => {
    const chart = join(projects, "demo", "chart.png");
    writeFileSync(chart, "v1");
    const shown = await storeAssetFromPath(chart);
    await record("s5", chart, shown.url);
    expect((await share("chart.png")).status).toBe(201);
    // Another chat writes the file again and gives the same link its bytes.
    await deps.webchatRepo.createSession("chat-2", "Other");
    writeFileSync(chart, "v2");
    await record("w7", chart, undefined, undefined, "chat-2");
    const other = (
      (await (await manage.request("/chat/sessions/chat-2/outputs")).json()) as ChatOutputsResponse
    ).outputs.find((output) => output.name === "chart.png");
    expect(other?.share).toMatchObject({ stale: true });
    const updated = await manage.request(`/chat/sessions/chat-2/outputs/${other?.id}/share`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ update: true }),
    });
    expect(updated.status).toBe(200);
    // This chat's shown copy is older than the link's: nothing to update.
    expect(await outputNamed("chart.png")).toMatchObject({ share: { stale: false } });
  });

  it("offers no Share for a file larger than a copy may be", async () => {
    const video = join(projects, "demo", "talk.mp4");
    writeFileSync(video, "");
    truncateSync(video, MAX_ASSET_BYTES + 1);
    await record("w8", video);
    expect(await outputNamed("talk.mp4")).toMatchObject({ shareable: false, share: null });
  });

  it("shares a shown copy as its own copy, which updating leaves alone", async () => {
    const chart = join(projects, "demo", "chart.png");
    writeFileSync(chart, "png");
    const shown = await storeAssetBytes(Buffer.from("png"), "chart.png");
    await record("s2", chart, shown.url);
    const token = await tokenOf(await share("chart.png"));
    expect(await (await share("chart.png", { update: true })).json()).toMatchObject({
      id: token,
    });
    // The chat's own copy stays; the link's first copy went.
    expect(copies()).toHaveLength(2);
    expect(copies()).toContain(shown.fileName);
  });
  describe("a project file, from the chat's Projects panel", () => {
    const state = async (path: string) =>
      (await (
        await manage.request(`/chat/sessions/chat-1/files/share?path=${encodeURIComponent(path)}`)
      ).json()) as ProjectFileShareState;
    const shareFileAt = (path: string, body: object = {}) =>
      manage.request("/chat/sessions/chat-1/files/share", {
        method: "POST",
        headers: json,
        body: JSON.stringify({ path, ...body }),
      });

    it("shares it, then copies its one link, updates it once it changed, and stops it", async () => {
      const notes = join(projects, "demo", "notes.md");
      writeFileSync(notes, "# Notes");
      expect(await state("projects/demo/notes.md")).toEqual({
        shareable: true,
        reason: null,
        share: null,
      });
      const created = await shareFileAt("projects/demo/notes.md");
      expect(created.status).toBe(201);
      const token = await tokenOf(created);
      expect((await shareFileAt("projects/demo/notes.md")).status).toBe(409);
      expect(await state("projects/demo/notes.md")).toMatchObject({
        share: { id: token, url: `/share/${token}`, stale: false },
      });

      writeFileSync(notes, "# Notes, longer");
      expect(await state("projects/demo/notes.md")).toMatchObject({ share: { stale: true } });
      const updated = await shareFileAt("projects/demo/notes.md", { update: true });
      expect(updated.status).toBe(200);
      expect(await tokenOf(updated)).toBe(token);
      expect(await (await publicApp.request(`/share/${token}/file`)).text()).toBe(
        "# Notes, longer",
      );

      expect((await manage.request(`/chat/shares/${token}`, { method: "DELETE" })).status).toBe(
        200,
      );
      expect(await state("projects/demo/notes.md")).toMatchObject({ share: null });
    });

    it("keeps one link with the same file shared as an output", async () => {
      const token = await tokenOf(await share("report.txt"));
      expect(await state("projects/demo/report.txt")).toMatchObject({ share: { id: token } });
      const again = await shareFileAt("projects/demo/report.txt");
      expect(again.status).toBe(409);
      expect(await again.json()).toMatchObject({ link: { id: token } });
    });

    it("refuses a link into memory or out of the projects folder, and anything outside it", async () => {
      const note = join(getProfileMemoryDir(), "private.md");
      writeFileSync(note, "private");
      symlinkSync(note, join(projects, "demo", "memo.md"));
      const outside = join(home, "secret.txt");
      writeFileSync(outside, "secret");
      symlinkSync(outside, join(projects, "demo", "secret.txt"));

      expect(await state("projects/demo/memo.md")).toMatchObject({
        shareable: false,
        reason: "memory",
      });
      expect(await (await shareFileAt("projects/demo/memo.md")).json()).toMatchObject({
        reason: "memory",
      });
      const refused = await shareFileAt("projects/demo/secret.txt");
      expect(refused.status).toBe(422);
      expect(await refused.json()).toMatchObject({ reason: "outside_projects" });
      expect((await shareFileAt("projects/../secret.txt")).status).toBe(404);
      expect((await shareFileAt("memory/private.md")).status).toBe(404);
      expect(await state("projects/demo")).toMatchObject({ shareable: false, reason: "missing" });
      // Nothing was copied for a file it refused.
      expect(existsSync(getAssetsDir()) ? copies() : []).toHaveLength(0);
    });

    it("refuses a file the asset store will not copy, alike on read and on share", async () => {
      writeFileSync(join(projects, "demo", "credentials.json"), "{}");
      expect(await state("projects/demo/credentials.json")).toMatchObject({
        shareable: false,
        reason: "sensitive",
      });
      const refused = await shareFileAt("projects/demo/credentials.json");
      expect(refused.status).toBe(422);
      expect(await refused.json()).toMatchObject({ reason: "sensitive" });
    });

    it("shares nothing from a chat on a connection", async () => {
      testDb.db.run(
        sql`UPDATE rome_sessions SET type = 'channel', chat_platform = 'slack' WHERE id = 'chat-1'`,
      );
      expect(await state("projects/demo/report.txt")).toMatchObject({
        shareable: false,
        reason: "on_connection",
      });
      expect((await shareFileAt("projects/demo/report.txt")).status).toBe(422);
    });
  });

  describe("carried by a chat link", () => {
    const say = (id: string, role: string, text: string, turnId = "t1") =>
      deps.webchatRepo.addMessage(
        id,
        "chat-1",
        role,
        JSON.stringify([{ type: "text", content: text }]),
        turnId,
      );
    const post = (path: string, body: object) =>
      manage.request(`/chat/sessions/chat-1/${path}`, {
        method: "POST",
        headers: json,
        body: JSON.stringify(body),
      });
    const list = async (turnIds = ["t1"]) =>
      ((await (await post("share/files", { turnIds })).json()) as ChatShareFilesResponse).files;
    const shareChat = async (names: string[]) => {
      const files = (await list()).filter((file) => names.includes(file.name));
      return post("share", { turnIds: ["t1"], files: files.map((file) => file.id) });
    };
    const read = async (token: string) =>
      (await (await publicApp.request(`/share/${token}`)).json()) as {
        snapshot: Record<string, unknown>;
        files: SharedChatFile[];
      };

    it("lists each linked file of the picked turns once, with why one cannot go along", async () => {
      const upload = await storeAssetBytes(Buffer.from("png"), "cat.png");
      writeFileSync(join(getProfileMemoryDir(), "notes.md"), "private");
      writeFileSync(join(projects, "demo", "credentials.json"), "{}");
      symlinkSync(join(getProfileMemoryDir(), "notes.md"), join(projects, "demo", "linked.md"));
      await say("u1", "user", `Look\n\n- File 1: [cat.png](<${upload.url}>)`);
      await say(
        "a1",
        "assistant",
        [
          `[Report](/projects/demo/report.txt), [again](${report})`,
          "[notes](/memory/notes.md) [linked](/projects/demo/linked.md)",
          "[keys](/projects/demo/credentials.json) [gone](/projects/demo/gone.md)",
          "[folder](/projects/demo) [mac](/Users/eric/plan.pdf)",
          "[app](/apps/studio) [web](https://example.com/a.pdf)",
          "```md\n[code](/projects/demo/code.md)\n```",
        ].join("\n"),
      );
      await say("a2", "assistant", "[later](/projects/demo/later.md)", "t2");

      const files = await list();
      expect(files.map(({ name, size, reason }) => [name, size, reason])).toEqual([
        ["cat.png", 3, null],
        ["report.txt", 11, null],
        ["notes.md", null, "memory"],
        ["linked.md", null, "memory"],
        ["credentials.json", null, "sensitive"],
        ["gone.md", null, "missing"],
        ["demo", null, "folder"],
        ["plan.pdf", null, "not_on_rome"],
      ]);
    });

    it("judges a stored file by its upload name, and refuses one of unknown origin", async () => {
      const env = await storeAssetBytes(Buffer.from("KEY=1"), ".env");
      const page = await storeAssetBytes(Buffer.from("png"), "cat.png");
      const stray = await storeAssetBytes(Buffer.from("png"), "stray.png");
      // A message that only mentions a stored file did not upload it.
      await say("u0", "user", `Look at [stray.png](${stray.url})`);
      await say("u1", "user", `- File 1: [.env](<${env.url}>)\n- File 2: [cat.png](<${page.url}>)`);
      await say(
        "a1",
        "assistant",
        `[yours](${env.url}) ![v2.0](${page.url}) ![s](${stray.url})`,
        "t2",
      );

      const files = await list(["t2"]);
      expect(files.map(({ name, reason }) => [name, reason])).toEqual([
        [".env", "sensitive"],
        ["cat.png", null],
        [stray.url.slice("/api/assets/".length), "unknown_source"],
      ]);
      const asked = await post("share", { turnIds: ["t2"], files: [files[0].id] });
      expect(asked.status).toBe(422);
      expect(copies()).toHaveLength(3);
    });

    it("copies nothing when a project file leads elsewhere once it is copied", async () => {
      const stored = await storeAssetBytes(Buffer.from("other"), "other.txt");
      const moved = join(projects, "demo", "moved.txt");
      symlinkSync(join(getAssetsDir(), stored.url.slice("/api/assets/".length)), moved);
      // The check saw a project file; the path leads out of the folder by the copy.
      const check = rs.spyOn(ChatOutputs.prototype, "projectFileShareSource").mockResolvedValue({
        path: moved,
        name: "moved.txt",
        key: "projects/demo/moved.txt",
      });
      await say("a1", "assistant", "[Moved](/projects/demo/moved.txt)");
      const files = await list();
      expect(files[0]).toMatchObject({ link: "/projects/demo/moved.txt", reason: null });
      const asked = await post("share", { turnIds: ["t1"], files: [files[0].id] });
      expect(asked.status).toBe(422);
      expect(await asked.json()).toMatchObject({ reason: "outside_projects" });
      expect(copies()).toHaveLength(1);
      check.mockRestore();
    });

    it("makes no link once the chat is gone, and leaves no copy", async () => {
      await say("a1", "assistant", "[Report](/projects/demo/report.txt)");
      const create = deps.webchatRepo.createSharedChat.bind(deps.webchatRepo);
      rs.spyOn(deps.webchatRepo, "createSharedChat").mockImplementation(async (input) => {
        await deps.webchatRepo.deleteSession("chat-1");
        return create(input);
      });
      expect((await shareChat(["report.txt"])).status).toBe(404);
      expect(copies()).toEqual([]);
    });

    it("opens the copies without signing in, and never says where they are kept", async () => {
      const upload = await storeAssetBytes(Buffer.from("png"), "cat.png");
      await say("u1", "user", `- File 1: [cat.png](<${upload.url}>)`);
      await say("a1", "assistant", `[Report](/projects/demo/report.txt) [same](${report})`);
      const created = await shareChat(["cat.png", "report.txt"]);
      expect(created.status).toBe(201);
      const token = await tokenOf(created);
      writeFileSync(report, "second draft");

      const page = await read(token);
      expect(page.snapshot).not.toHaveProperty("files");
      expect(page.files.map(({ name, links }) => [name, links])).toEqual([
        ["cat.png", [upload.url]],
        ["report.txt", ["/projects/demo/report.txt", report]],
      ]);
      for (const name of copies()) {
        if (!upload.url.endsWith(name)) expect(JSON.stringify(page)).not.toContain(name);
      }
      const [picture, text] = page.files;
      const opened = await publicApp.request(picture.contentUrl.replace("/api", ""));
      expect(opened.headers.get("Content-Type")).toBe("image/png");
      expect(opened.headers.get("Cache-Control")).toBe("no-store");
      expect(await opened.text()).toBe("png");
      expect(await (await publicApp.request(text.contentUrl.replace("/api", ""))).text()).toBe(
        "first draft",
      );
      expect((await publicApp.request(`/share/${token}/files/9.txt`)).status).toBe(404);
      expect((await publicApp.request(`/share/${token}/file`)).status).toBe(404);
      // The file's own link is apart: it has none yet.
      expect(await outputNamed("report.txt")).toMatchObject({ share: null });
    });

    it("carries only the files its owner left in, and none a client does not name", async () => {
      writeFileSync(join(projects, "demo", "other.txt"), "other");
      await say("a1", "assistant", "[a](/projects/demo/report.txt) [b](/projects/demo/other.txt)");
      const one = await read(await tokenOf(await shareChat(["other.txt"])));
      expect(one.files.map((file) => file.name)).toEqual(["other.txt"]);
      const none = await read(await tokenOf(await post("share", { turnIds: ["t1"] })));
      expect(none.files).toEqual([]);
      expect(copies()).toHaveLength(1);
    });

    it("makes no link and keeps no copy when a file cannot go along any more", async () => {
      writeFileSync(join(projects, "demo", "other.txt"), "other");
      await say("a1", "assistant", "[a](/projects/demo/report.txt) [b](/projects/demo/other.txt)");
      const files = (await list()).map((file) => file.id);
      rmSync(join(projects, "demo", "other.txt"));
      const refused = await post("share", { turnIds: ["t1"], files });
      expect(refused.status).toBe(422);
      expect(await refused.json()).toMatchObject({ reason: "missing", name: "other.txt" });
      expect(copies()).toEqual([]);
      expect(await deps.webchatRepo.listSharedChatsBySession("chat-1")).toEqual([]);
      // A file only another turn links is not one of these.
      const stranger = await post("share", { turnIds: ["t1"], files: ["nope"] });
      expect(stranger.status).toBe(422);
    });

    it("refuses a shown copy of a memory file, and takes one of a project file", async () => {
      const note = join(getProfileMemoryDir(), "plan.md");
      writeFileSync(note, "private");
      const secret = await storeAssetFromPath(note);
      const shown = await storeAssetFromPath(report);
      await record("s1", note, secret.url, note);
      await record("s2", report, shown.url, report);
      await say("a1", "assistant", `![Plan](${secret.url}) ![Report](${shown.url})`);
      expect((await list()).map(({ name, reason }) => [name, reason])).toEqual([
        ["plan.md", "memory"],
        ["report.txt", null],
      ]);
    });

    it("judges a project file by the name it is linked by too, and says where it is", async () => {
      writeFileSync(join(projects, "demo", "production.conf"), "KEY=1");
      symlinkSync(join(projects, "demo", "production.conf"), join(projects, "demo", ".env"));
      await say(
        "a1",
        "assistant",
        `[env](/projects/demo/.env) [r](${join(projects, "demo", "report.txt")})`,
      );
      const files = await list();
      expect(files.map(({ name, link, reason }) => [name, link, reason])).toEqual([
        [".env", "/projects/demo/.env", "sensitive"],
        ["report.txt", "/projects/demo/report.txt", null],
      ]);
      const asked = await post("share", { turnIds: ["t1"], files: [files[0].id] });
      expect(asked.status).toBe(422);
    });

    it("judges a second copy of a stored file by the first", async () => {
      const again = async (id: string, url: string) => {
        const path = join(getAssetsDir(), url.slice("/api/assets/".length));
        const copy = await storeAssetFromPath(path);
        // As the action records it, links resolved.
        await record(id, path, copy.url, realpathSync(path));
        return copy.url;
      };
      const env = await storeAssetBytes(Buffer.from("KEY=1"), ".env");
      const cat = await storeAssetBytes(Buffer.from("png"), "cat.png");
      const stray = await storeAssetBytes(Buffer.from("png"), "stray.png");
      await say("u1", "user", `- File 1: [.env](<${env.url}>)\n- File 2: [cat.png](<${cat.url}>)`);
      const [env2, cat2, stray2] = [
        await again("s1", env.url),
        await again("s2", cat.url),
        await again("s3", stray.url),
      ];
      await say("a1", "assistant", `[a](${env2}) ![b](${cat2}) ![c](${stray2})`, "t2");
      const files = await list(["t2"]);
      expect(files.map(({ name, reason }) => [name, reason])).toEqual([
        [".env", "sensitive"],
        ["cat.png", null],
        [stray.url.slice("/api/assets/".length), "unknown_source"],
      ]);
      const asked = await post("share", { turnIds: ["t2"], files: [files[0].id] });
      expect(asked.status).toBe(422);
    });

    it("deletes its copies when it is revoked, or its chat is deleted", async () => {
      await say("a1", "assistant", "[a](/projects/demo/report.txt)");
      const first = await tokenOf(await shareChat(["report.txt"]));
      const { contentUrl } = (await read(first)).files[0];
      await shareChat(["report.txt"]);
      expect(copies()).toHaveLength(2);
      await manage.request(`/chat/shares/${first}`, { method: "DELETE" });
      expect(copies()).toHaveLength(1);
      expect((await publicApp.request(contentUrl.replace("/api", ""))).status).toBe(404);
      await deps.webchatRepo.deleteSession("chat-1");
      await waitFor(() => copies().length === 0);
      expect(copies()).toEqual([]);
    });
  });
});

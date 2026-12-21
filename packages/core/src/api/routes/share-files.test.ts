import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
  ProjectFileShareState,
  ShareLinkSummary,
  SharedFilePayload,
} from "@rome/api-types/shares";
import { runWithSessionActor } from "../../access/session-actor.js";
import { MAX_ASSET_BYTES, storeAssetBytes, storeAssetFromPath } from "../../assets/store.js";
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
});

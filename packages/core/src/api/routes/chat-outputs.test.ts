import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import sharp from "sharp";
import type { ChatOutputsResponse } from "@rome/api-types/chat-outputs";
import { createTestDb, type TestDb } from "../../test/db.js";
import { ChatsWebChatRepository } from "../../webchat/chats-webchat-repository.js";
import { ChatOutputChanges } from "../../chats/outputs/changes.js";
import { ImageThumbnails, resizeAssetImage } from "../../assets/thumbnails.js";
import { chatOutputsRoutes, rangeOf } from "./chat-outputs.js";

describe("chat outputs content route", () => {
  let testDb: TestDb;
  let root: string;
  let saved: string | undefined;
  let app: ReturnType<typeof chatOutputsRoutes>;
  let contentUrl: string;
  let clip: string;

  beforeEach(async () => {
    testDb = createTestDb();
    root = mkdtempSync(join(tmpdir(), "rome-chat-outputs-route-test-"));
    const projects = join(root, "projects");
    mkdirSync(join(projects, "demo"), { recursive: true });
    saved = process.env.ROME_PROJECTS_ROOT;
    process.env.ROME_PROJECTS_ROOT = projects;
    const chats = new ChatsWebChatRepository(testDb.db);
    await chats.createSession("chat-1", "Chat");
    clip = join(projects, "demo", "clip.mp4");
    writeFileSync(clip, "0123456789");
    await chats.appendTraceBlocks({
      messageId: "t1-trace",
      sessionId: "chat-1",
      turnId: "t1",
      startSeq: 0,
      blocks: [
        { type: "turn_start", turnId: "t1" },
        { type: "tool_use", id: "u1", tool: "Write", input: { file_path: clip } },
        { type: "tool_result", toolUseId: "u1", tool: "Write", output: "ok" },
      ],
    });
    app = chatOutputsRoutes({ db: testDb.db, webchatRepo: chats, concierge: undefined } as never);
    const listed = (await (
      await app.request("/chat/sessions/chat-1/outputs")
    ).json()) as ChatOutputsResponse;
    expect(listed.outputs[0]).toMatchObject({ name: "clip.mp4", fileKind: "video" });
    contentUrl = (listed.outputs[0]?.contentUrl ?? "").replace(/^\/api/, "");
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.ROME_PROJECTS_ROOT;
    else process.env.ROME_PROJECTS_ROOT = saved;
    testDb.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("serves the whole file and says it takes ranges", async () => {
    const response = await app.request(contentUrl);
    expect(response.status).toBe(200);
    expect(response.headers.get("Accept-Ranges")).toBe("bytes");
    expect(response.headers.get("Content-Type")).toBe("video/mp4");
    expect(await response.text()).toBe("0123456789");
  });

  it("serves the part a player asks for", async () => {
    const response = await app.request(contentUrl, { headers: { Range: "bytes=2-5" } });
    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Range")).toBe("bytes 2-5/10");
    expect(response.headers.get("Content-Length")).toBe("4");
    expect(await response.text()).toBe("2345");
  });

  it("serves the whole file for several ranges or a malformed one", async () => {
    for (const range of ["bytes=0-1,4-5", "bytes=5-2", "items=0-1"]) {
      const response = await app.request(contentUrl, { headers: { Range: range } });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("0123456789");
    }
  });

  it("refuses a range past the end", async () => {
    const response = await app.request(contentUrl, { headers: { Range: "bytes=20-" } });
    expect(response.status).toBe(416);
    expect(response.headers.get("Content-Range")).toBe("bytes */10");
  });

  it("answers 304 to the file's ETag until the file changes", async () => {
    const first = await app.request(contentUrl);
    const etag = first.headers.get("ETag");
    expect(etag).toMatch(/^W\/"\d+-10"$/);

    const unchanged = await app.request(contentUrl, { headers: { "If-None-Match": etag ?? "" } });
    expect(unchanged.status).toBe(304);
    expect(unchanged.headers.get("ETag")).toBe(etag);
    expect(await unchanged.text()).toBe("");

    writeFileSync(clip, "0123456789ab");
    const changed = await app.request(contentUrl, { headers: { "If-None-Match": etag ?? "" } });
    expect(changed.status).toBe(200);
    expect(changed.headers.get("ETag")).not.toBe(etag);
    expect(await changed.text()).toBe("0123456789ab");
  });
});

describe("chat outputs thumbnail route", () => {
  let testDb: TestDb;
  let root: string;
  let cache: string;
  let saved: string | undefined;
  let chats: ChatsWebChatRepository;
  let resize: ReturnType<typeof rs.fn<typeof resizeAssetImage>>;
  let app: ReturnType<typeof chatOutputsRoutes>;

  /** Records a file chat-1's agent wrote, and answers its listed output. */
  async function written(name: string, bytes: Buffer | string) {
    const path = join(root, "projects", "demo", name);
    writeFileSync(path, bytes);
    await chats.appendTraceBlocks({
      messageId: `${name}-trace`,
      sessionId: "chat-1",
      turnId: name,
      startSeq: 0,
      blocks: [
        { type: "turn_start", turnId: name },
        { type: "tool_use", id: `${name}-u`, tool: "Write", input: { file_path: path } },
        { type: "tool_result", toolUseId: `${name}-u`, tool: "Write", output: "ok" },
      ],
    });
    const listed = (await (
      await app.request("/chat/sessions/chat-1/outputs")
    ).json()) as ChatOutputsResponse;
    const output = listed.outputs.find((entry) => entry.name === name);
    if (!output) throw new Error(`${name} not listed`);
    return { output, url: (output.thumbnailUrl ?? "").replace(/^\/api/, ""), listed };
  }

  beforeEach(async () => {
    testDb = createTestDb();
    root = mkdtempSync(join(tmpdir(), "rome-chat-thumbnails-test-"));
    cache = join(root, "cache");
    mkdirSync(join(root, "projects", "demo"), { recursive: true });
    saved = process.env.ROME_PROJECTS_ROOT;
    process.env.ROME_PROJECTS_ROOT = join(root, "projects");
    chats = new ChatsWebChatRepository(testDb.db);
    await chats.createSession("chat-1", "Chat");
    await chats.createSession("chat-2", "Other");
    resize = rs.fn(resizeAssetImage);
    app = chatOutputsRoutes({ db: testDb.db, webchatRepo: chats, concierge: undefined } as never, {
      thumbnails: new ImageThumbnails({ dir: cache, resize }),
      changes: new ChatOutputChanges({ listingChatsOf: (id) => [id] }),
    });
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.ROME_PROJECTS_ROOT;
    else process.env.ROME_PROJECTS_ROOT = saved;
    testDb.close();
    rmSync(root, { recursive: true, force: true });
  });

  const picture = (width: number, height: number) =>
    sharp({
      create: { width, height, channels: 3, background: { r: 200, g: 80, b: 40 } },
    })
      .png()
      .toBuffer();

  it("says the list's changes are pushed", async () => {
    const { listed } = await written("shot.png", await picture(10, 10));
    expect(listed.pushesChanges).toBe(true);
  });

  it("serves a small WebP made once, then from the cache and by its ETag", async () => {
    const { url } = await written("shot.png", await picture(1200, 800));
    const first = await app.request(`${url}?w=160`);
    expect(first.status).toBe(200);
    expect(first.headers.get("Content-Type")).toBe("image/webp");
    const etag = first.headers.get("ETag");
    expect(etag).toMatch(/^"[0-9a-f]{40}"$/);
    const meta = await sharp(Buffer.from(await first.arrayBuffer())).metadata();
    expect(meta.width).toBe(160);
    expect(meta.height).toBeLessThanOrEqual(160);

    const again = await app.request(`${url}?w=160`);
    expect(again.status).toBe(200);
    expect(again.headers.get("ETag")).toBe(etag);
    expect(resize).toHaveBeenCalledTimes(1);
    expect(readdirSync(cache).filter((name) => name.endsWith(".webp"))).toHaveLength(1);

    const revalidated = await app.request(`${url}?w=160`, {
      headers: { "If-None-Match": etag ?? "" },
    });
    expect(revalidated.status).toBe(304);
    // Another width is another thumbnail.
    expect((await app.request(`${url}?w=320`)).headers.get("ETag")).not.toBe(etag);
  });

  it("makes one thumbnail for asks that come together", async () => {
    const { url } = await written("shot.png", await picture(800, 800));
    const answers = await Promise.all([1, 2, 3].map(() => app.request(`${url}?w=160`)));
    expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200]);
    expect(resize).toHaveBeenCalledTimes(1);
  });

  it("makes a new thumbnail once the picture is rewritten", async () => {
    const { url } = await written("shot.png", await picture(400, 400));
    const before = (await app.request(`${url}?w=160`)).headers.get("ETag");
    writeFileSync(join(root, "projects", "demo", "shot.png"), await picture(300, 500));
    const after = await app.request(`${url}?w=160`);
    expect(after.status).toBe(200);
    expect(after.headers.get("ETag")).not.toBe(before);
    expect(resize).toHaveBeenCalledTimes(2);
  });

  it("serves the 600 older apps ask for as 900", async () => {
    const { url } = await written("shot.png", await picture(1200, 1200));
    const at900 = await app.request(`${url}?w=900`);
    const at600 = await app.request(`${url}?w=600`);
    expect(at600.status).toBe(200);
    expect(at600.headers.get("ETag")).toBe(at900.headers.get("ETag"));
    expect((await sharp(Buffer.from(await at600.arrayBuffer())).metadata()).width).toBe(900);
    expect(resize).toHaveBeenCalledTimes(1);
  });

  it("refuses a width it does not make", async () => {
    const { url } = await written("shot.png", await picture(50, 50));
    for (const width of ["", "100", "640", "abc"]) {
      expect((await app.request(`${url}?w=${width}`)).status).toBe(400);
    }
  });

  it("answers 404, never the picture, for what it cannot shrink", async () => {
    const { url } = await written("broken.png", "not a picture");
    expect(url).not.toBe("");
    expect((await app.request(`${url}?w=160`)).status).toBe(404);
    // Not tried again at once.
    expect((await app.request(`${url}?w=160`)).status).toBe(404);
    expect(resize).toHaveBeenCalledTimes(1);
  });

  it("serves no thumbnail of another chat's output, of a file, or of one gone", async () => {
    const { output, url } = await written("shot.png", await picture(50, 50));
    expect((await app.request(url.replace("/chat-1/", "/chat-2/") + "?w=160")).status).toBe(404);
    const notes = await written("notes.md", "# Notes");
    expect(notes.output.thumbnailUrl).toBeNull();
    const forced = `/chat/sessions/chat-1/outputs/${notes.output.id}/thumbnail?w=160`;
    expect((await app.request(forced)).status).toBe(404);
    rmSync(join(root, "projects", "demo", "shot.png"));
    expect(
      (await app.request(`/chat/sessions/chat-1/outputs/${output.id}/thumbnail?w=160`)).status,
    ).toBe(404);
  });
});

describe("ImageThumbnails", () => {
  it("removes the thumbnails used longest ago once the folder outgrows its limit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rome-thumbnail-trim-test-"));
    try {
      const thumbnails = new ImageThumbnails({ dir, maxBytes: 25 });
      for (const [name, age] of [
        ["old", 3],
        ["middle", 2],
        ["new", 1],
      ] as const) {
        const path = join(dir, `${name}.webp`);
        writeFileSync(path, "0123456789");
        const when = new Date(Date.now() - age * 60_000);
        const { utimesSync } = await import("node:fs");
        utimesSync(path, when, when);
      }
      await thumbnails.trim();
      expect(readdirSync(dir).sort()).toEqual(["middle.webp", "new.webp"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("rangeOf", () => {
  it("reads one range, a suffix and an open end", () => {
    expect(rangeOf("bytes=2-5", 10)).toEqual({ start: 2, end: 5 });
    expect(rangeOf("bytes=-3", 10)).toEqual({ start: 7, end: 9 });
    expect(rangeOf("bytes=4-", 10)).toEqual({ start: 4, end: 9 });
    expect(rangeOf("bytes=10-", 10)).toBe("unsatisfiable");
    expect(rangeOf("bytes=0-1,4-5", 10)).toBeNull();
    expect(rangeOf(undefined, 10)).toBeNull();
  });
});

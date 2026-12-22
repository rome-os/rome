import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActionRegistryImpl } from "../../apps/actions/registry.js";
import { getAssetsDir } from "../../paths.js";
import { withForwardedApprovalId } from "../approved-send.js";
import type { ConnectionRegistry } from "../registry.js";
import { GMAIL_DOWNLOAD_ACTION, GMAIL_SEND_ACTION, GMAIL_TOOLS } from "./actions.js";
import { createGmailActor, gmailSendSchema } from "./api.js";
import { registerConnectionTools } from "../tool.js";
import { acting } from "../test-fixtures.js";

let home: string;
const bytes = Buffer.from([0, 255, 250, 239]);
const digest = createHash("sha256").update(bytes).digest("hex");
const download = { connectionId: "google-1", messageId: "m1", partId: "1.2" };
const message = {
  connectionId: "google-1",
  from: "me@example.org",
  to: ["you@example.org"],
  cc: ["a@example.org", "b@example.org"],
  bcc: ["c@example.org"],
  subject: "Re: docs",
  threadId: "thread1",
  inReplyTo: "<doc@example.org>",
  body: "files",
};
function file() {
  return {
    filename: "报告.pdf",
    path: join(home, "projects", "input.pdf"),
    sha256: digest,
    size: bytes.length,
  };
}
const request = rs.fn();
function actions(scopes = ["gmail.readonly", "gmail.send"]) {
  const registry = new ActionRegistryImpl();
  const act = acting(
    createGmailActor(
      { material: { accessToken: "test-token" }, expiresAt: "never" },
      { connectionId: "gmail" },
    ),
  );
  registerConnectionTools(
    registry,
    GMAIL_TOOLS,
    {
      find: () => [{ id: "google-1", state: () => "working", act }],
      grantOf: async () => ({
        profile: { scopes: scopes.map((scope) => "https://www.googleapis.com/auth/" + scope) },
      }),
    } as unknown as ConnectionRegistry,
    { claimApproval: async () => true },
  );
  return { send: registry.get(GMAIL_SEND_ACTION)!, save: registry.get(GMAIL_DOWNLOAD_ACTION)! };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "gmail-files-"));
  mkdirSync(join(home, "projects"));
  rs.stubEnv("HOME", home);
  rs.stubEnv("ROME_PROJECTS_ROOT", join(home, "projects"));
  rs.stubEnv("ROME_PROFILE", "gmail-test");
  rs.stubGlobal("fetch", request);
});
afterEach(() => {
  rs.restoreAllMocks();
  request.mockReset();
  rs.unstubAllGlobals();
  rs.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it("sends approved multipart bytes, folded Cc, Bcc and reply headers only after approval", async () => {
  writeFileSync(file().path, bytes);
  const { send } = actions();
  const input = { ...message, attachments: [file(), { ...file(), filename: "a b.bin" }] };
  expect(await send.execute(input)).toMatchObject({ status: "error" });
  expect(request).not.toHaveBeenCalled();
  request
    .mockResolvedValueOnce(Response.json({ emailAddress: message.from }))
    .mockResolvedValueOnce(Response.json({ id: "sent" }));
  expect(await withForwardedApprovalId("approved", () => send.execute(input))).toMatchObject({
    status: "ok",
  });
  expect(request).toHaveBeenCalledTimes(2);
  const [url, init] = request.mock.calls[1];
  expect(url.href).toBe(
    "https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=multipart",
  );
  expect(init.method).toBe("POST");
  const outer = init.headers["Content-Type"].match(/^multipart\/related; boundary="([^"]+)"$/)[1];
  const [, metadata, media, close] = init.body.split("--" + outer);
  expect(JSON.parse(metadata.split("\r\n\r\n")[1])).toEqual({ threadId: "thread1" });
  expect(media).toMatch(/^\r\nContent-Type: message\/rfc822\r\n\r\n/);
  expect(close).toBe("--\r\n");
  const raw = media.split("message/rfc822\r\n\r\n")[1].slice(0, -2);
  const boundary = raw.match(/boundary="([^"]+)"/)![1];
  const [headers, body, pdf, bin, end] = raw.split("--" + boundary);
  expect(headers).toContain("Cc: a@example.org,\r\n b@example.org\r\nBcc: c@example.org\r\n");
  expect(headers).toContain("In-Reply-To: <doc@example.org>");
  expect(body).toContain(Buffer.from(message.body).toString("base64"));
  expect(pdf).toContain("Content-Type: application/pdf");
  expect(pdf).toContain("filename*=UTF-8''" + encodeURIComponent(file().filename));
  expect(bin).toContain('filename="a b.bin"');
  for (const part of [pdf, bin])
    expect(Buffer.from(part.split("\r\n\r\n")[1], "base64")).toEqual(bytes);
  expect(end).toBe("--\r\n");
  expect(raw).not.toContain(home);
});

it("refuses changed files and links outside projects before posting", async () => {
  request.mockImplementation(async () => Response.json({ emailAddress: message.from }));
  const { send } = actions();
  writeFileSync(file().path, Buffer.alloc(bytes.length));
  const outside = join(home, "outside");
  writeFileSync(outside, bytes);
  symlinkSync(outside, file().path + ".link");
  for (const path of [file().path, file().path + ".link", outside]) {
    expect(
      await withForwardedApprovalId("approved", () =>
        send.execute({ ...message, attachments: [{ ...file(), path }] }),
      ),
    ).toMatchObject({ status: "error", error: expect.stringContaining("Nothing was sent") });
  }
  expect(request.mock.calls.every(([, init]) => init.method === "GET")).toBe(true);
});

it("rejects header injection, unsafe names, excess recipients and oversized sends", () => {
  for (const extra of [
    { cc: ["a@example.org\r\nBcc: other@example.org"] },
    { bcc: Array(50).fill("a@example.org") },
    ...["../a.pdf", "x\r\nBcc: a@example.org", "a\u202eb.exe", 'a"b'].map((filename) => ({
      attachments: [{ ...file(), filename }],
    })),
    { attachments: [{ ...file(), size: 10 * 1024 * 1024 }, file()] },
    { attachments: Array(11).fill(file()) },
    { attachments: [{ ...file(), sha256: "abc" }] },
  ])
    expect(gmailSendSchema.safeParse({ ...message, ...extra }).success).toBe(false);
});

it("uploads 10 MiB once and reports a non-JSON 413 instead of an uncertain send", async () => {
  const timeout = rs.spyOn(AbortSignal, "timeout");
  const payload = Buffer.alloc(10 * 1024 * 1024, 0xab);
  writeFileSync(file().path, payload);
  const attachment = {
    ...file(),
    size: payload.length,
    sha256: createHash("sha256").update(payload).digest("hex"),
  };
  const { send } = actions();
  request
    .mockResolvedValueOnce(Response.json({ emailAddress: message.from }))
    .mockResolvedValueOnce(new Response("Too large", { status: 413 }));
  const { threadId: _thread, ...fresh } = message;
  const result = await withForwardedApprovalId("approved", () =>
    send.execute({ ...fresh, attachments: [attachment] }),
  );
  expect(result).toMatchObject({ status: "error", error: expect.stringContaining("413") });
  expect(request).toHaveBeenCalledTimes(2);
  const [url, init] = request.mock.calls[1];
  expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([30_000, 150_000]);
  expect(url.pathname).toBe("/upload/gmail/v1/users/me/messages/send");
  expect(init.body).toContain("\r\n\r\n{}\r\n");
  expect(Buffer.byteLength(init.body)).toBeLessThan(15 * 1024 * 1024);
});

function mail(body: unknown, filename = "photo.jpg") {
  return Response.json({
    payload: {
      body: { size: 0 },
      parts: [{ partId: "1", body: { size: 0 }, parts: [{ partId: "1.2", filename, body }] }],
    },
  });
}

it("saves external and inline parts with readonly scope, safe random names and no bytes in the action result", async () => {
  const { save } = actions(["gmail.readonly"]);
  const body = { size: bytes.length, data: bytes.toString("base64url") + "==" };
  request
    .mockResolvedValueOnce(mail({ size: bytes.length, attachmentId: "att_-2" }))
    .mockResolvedValueOnce(Response.json(body))
    .mockResolvedValueOnce(mail(body, "../../bad"));
  for (const [filename, ext] of [
    ["photo.jpg", "jpg"],
    ["attachment.bin", "bin"],
  ]) {
    const result = await save.execute(download);
    expect(result).toMatchObject({
      status: "ok",
      data: { filename, size: bytes.length, sha256: digest, connectionId: "google-1" },
    });
    if (result.status !== "ok") throw new Error("Expected an asset");
    const asset = result.data as { path: string; url: string };
    expect(asset.url).toMatch(/^\/api\/assets\/[a-f0-9]{32}\.(jpg|bin)$/);
    expect(asset.path).toBe(join(getAssetsDir(), asset.url.split("/").pop()!));
    expect(asset.path.endsWith("." + ext)).toBe(true);
    expect(readFileSync(asset.path)).toEqual(bytes);
    expect(JSON.stringify(result)).not.toContain(body.data);
  }
  expect(request.mock.calls.map(([url, init]) => init.method + " " + url.pathname)).toEqual([
    "GET /gmail/v1/users/me/messages/m1",
    "GET /gmail/v1/users/me/messages/m1/attachments/att_-2",
    "GET /gmail/v1/users/me/messages/m1",
  ]);
});

it("blocks stale, ungranted, malformed and oversized downloads", async () => {
  const { save } = actions();
  expect(await actions(["gmail.send"]).save.execute(download)).toMatchObject({ status: "error" });
  for (const extra of [
    { connectionId: "old" },
    { messageId: "../profile" },
    { path: "/tmp/target" },
  ]) {
    expect(await save.execute({ ...download, ...extra })).toMatchObject({ status: "error" });
  }
  expect(request).not.toHaveBeenCalled();
  for (const body of [
    { size: 1, data: "!" },
    { size: 2, data: "YQ==" },
    { size: 1, attachmentId: "../../x" },
    { size: 10485761, attachmentId: "big" },
  ]) {
    request.mockResolvedValueOnce(mail(body));
    expect(await save.execute(download)).toMatchObject({ status: "error" });
  }
  expect(request).toHaveBeenCalledTimes(4);
});

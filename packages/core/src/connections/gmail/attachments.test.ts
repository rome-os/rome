import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActionRegistryImpl } from "../../apps/actions/registry.js";
import { withForwardedApprovalId } from "../approved-send.js";
import type { ConnectionRegistry } from "../registry.js";
import { GMAIL_SEND_ACTION, registerGmailActions } from "./actions.js";
import { createGmailActor, gmailSendSchema } from "./api.js";

let home: string;
const bytes = Buffer.from([0, 255, 250, 239]);
const digest = createHash("sha256").update(bytes).digest("hex");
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
  const act = createGmailActor({ material: { accessToken: "test-token" }, expiresAt: "never" });
  registerGmailActions(
    registry,
    {
      find: () => [{ id: "google-1", state: () => "working", act }],
      grantOf: async () => ({
        profile: { scopes: scopes.map((scope) => "https://www.googleapis.com/auth/" + scope) },
      }),
    } as unknown as ConnectionRegistry,
    { claimApprovedSend: async () => true },
  );
  return { send: registry.get(GMAIL_SEND_ACTION)! };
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
  const payload = JSON.parse(request.mock.calls[1][1].body);
  expect(payload.threadId).toBe("thread1");
  const raw = Buffer.from(payload.raw, "base64url").toString();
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

import { describe, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import { feishuAppAccessGuidance } from "./documents.js";
import { openFeishu } from "./test-fakes.js";
import { CredentialRejected } from "../../errors.js";
import { NoAnswer } from "../../service.js";
rs.mock("@larksuiteoapi/node-sdk", () => ({
  Domain: { Feishu: "https://open.feishu.cn", Lark: "https://open.larksuite.com" },
  DefaultCache: class {},
  defaultHttpInstance: {
    create: () => ({ interceptors: { request: { use: () => {} }, response: { use: () => {} } } }),
  },
  Client: class {
    constructor(private options: Record<string, unknown>) {}
    async request(input: Record<string, unknown>) {
      return {
        code: 0,
        data: {
          content: JSON.stringify({
            domain: this.options.domain,
            method: input.method,
            url: input.url,
            timeout: input.timeout,
            maxContentLength: input.maxContentLength,
            maxRedirects: input.maxRedirects,
          }),
        },
      };
    }
  },
}));
const material = { appId: "cli_fixture", appSecret: "synthetic-only", domain: "feishu" as const };
const DOCUMENT_READ = "feishu.document.read";
const call = [DOCUMENT_READ, { documentId: "DocumentA" }] as const;
describe("Feishu app access guidance", () => {
  it("uses only valid public profile fields and never exposes secrets or untrusted app IDs", () => {
    expect(
      feishuAppAccessGuidance({ appId: "https://untrusted.example", domain: "unknown" }),
    ).toEqual({
      consoleUrl: "https://open.feishu.cn/app",
      scopesUrl: "https://open.feishu.cn/app",
      docsUrl: "https://open.feishu.cn/document/server-docs/application-scope/introduction",
      scopeCheckOperation: "feishu.scopes.list",
    });
    expect(
      feishuAppAccessGuidance({
        appId: "cli_fixture",
        domain: "lark",
        secret: "SYNTHETIC_NOT_FOR_UI",
      }),
    ).toEqual({
      consoleUrl: "https://open.larksuite.com/app/cli_fixture",
      scopesUrl: "https://open.larksuite.com/app/cli_fixture/auth",
      docsUrl: "https://open.larksuite.com/document/server-docs/application-scope/introduction",
      scopeCheckOperation: "feishu.scopes.list",
    });
  });
});

describe("Feishu document reads", () => {
  it("exposes document.read with its bounded schema and required scopes", () => {
    expect(
      openFeishu(material).tools.find((tool) => tool.name === DOCUMENT_READ)?.rome?.appAccess,
    ).toEqual({
      sideEffects: "read-only",
      requiredScopes: ["docx:document:readonly"],
      requiredScopeGroups: [["docx:document:readonly", "docx:document"]],
      approvalPreview: {
        summary: "Read Feishu document",
        fields: [{ label: "Document ID", inputPointer: "/documentId" }],
      },
    });
  });
  it("returns only bounded plain text", async () => {
    let seen: unknown;
    const actor = openFeishu(material, (endpoint) =>
      Effect.sync(() => {
        seen = endpoint;
        return {
          code: 0,
          data: { content: "synthetic document", extra: "not returned" },
          extra: "not returned",
        };
      }),
    );
    expect(await actor.invoke(...call)).toEqual({
      documentId: "DocumentA",
      content: "synthetic document",
      format: "plain_text",
      complete: true,
    });
    expect(seen).toEqual({
      method: "GET",
      url: "/open-apis/docx/v1/documents/DocumentA/raw_content",
    });
  });
  it("rejects URLs, traversal, extra inputs and other operations before the network", async () => {
    let calls = 0;
    const actor = openFeishu(material, () =>
      Effect.sync(() => {
        calls++;
        return {};
      }),
    );
    for (const input of [
      { documentId: "../D" },
      { documentId: "https://evil.test/D" },
      { documentId: "D", path: "/anything" },
    ])
      await expect(actor.invoke(DOCUMENT_READ, input)).rejects.toThrow();
    await expect(actor.invoke("raw.http", call[1])).rejects.toThrow("There is no tool");
    expect(calls).toBe(0);
  });
  it("distinguishes scope, resource, missing document and authentication failures without provider messages", async () => {
    for (const [code, reason] of [
      [99991672, "provider_scope_required"],
      [99991676, "provider_scope_required"],
      [1770032, "provider_resource_denied"],
      [1770002, "provider_not_found"],
    ] as const) {
      const actor = openFeishu(material, () =>
        Effect.succeed({ code, msg: "SYNTHETIC_PRIVATE_PROVIDER_MESSAGE" }),
      );
      await expect(actor.invoke(...call)).rejects.toMatchObject({ reason, retryable: false });
    }
    const refused = openFeishu(material, () => Effect.succeed({ code: 99991663 }));
    await expect(refused.invoke(...call)).rejects.toBeInstanceOf(CredentialRejected);
  });
  it("maps the Axios response ceiling to a permanent size failure, not a retryable outage", async () => {
    const actor = openFeishu(material, () =>
      Effect.fail(
        Object.assign(new Error("maxContentLength size of 262144 exceeded"), {
          code: "ERR_BAD_RESPONSE",
        }),
      ),
    );
    await expect(actor.invoke(...call)).rejects.toMatchObject({
      reason: "provider_response_too_large",
      retryable: false,
    });
    const unrelated = openFeishu(material, () =>
      Effect.fail(Object.assign(new Error("unrelated failure"), { code: "ERR_BAD_RESPONSE" })),
    );
    await expect(unrelated.invoke(...call)).rejects.toEqual(
      new NoAnswer({ cause: new Error("ERR_BAD_RESPONSE") }),
    );
  });
  it("does not degrade the bot for missing document permission, but rejects invalid app tokens", async () => {
    await expect(
      openFeishu(material, () => Effect.succeed({ code: 99991679 })).invoke(...call),
    ).rejects.toMatchObject({ reason: "provider_scope_required", retryable: false });
    await expect(
      openFeishu(material, () => Effect.succeed({ code: 99991664 })).invoke(...call),
    ).rejects.toBeInstanceOf(CredentialRejected);
  });
  it("rejects oversized, partial and malformed responses, never claiming a truncated result is complete", async () => {
    for (const value of [
      { code: 0 },
      { data: { content: "x" } },
      { code: 0, data: { content: 42 } },
    ]) {
      await expect(
        openFeishu(material, () => Effect.succeed(value)).invoke(...call),
      ).rejects.toMatchObject({ reason: "provider_response_invalid" });
    }
    await expect(
      openFeishu(material, () =>
        Effect.succeed({ code: 0, data: { content: "界".repeat(50000) } }),
      ).invoke(...call),
    ).rejects.toMatchObject({ reason: "provider_response_too_large" });
  });
  it("discards thrown request details and stops in-flight reads on revocation", async () => {
    const unsafe = openFeishu(material, () =>
      Effect.fail({ config: { headers: { Authorization: "SYNTHETIC_AUTH" } } }),
    );
    await expect(unsafe.invoke(...call)).rejects.toEqual(
      new NoAnswer({ cause: new Error("no answer") }),
    );
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const actor = openFeishu(material, () => Effect.andThen(Effect.sync(started), Effect.never));
    const pending = actor.invoke(...call);
    await ready;
    void actor.close();
    await expect(pending).rejects.toThrow();
    await expect(actor.invoke(...call)).rejects.toThrow();
  });
  it("uses only the fixed official GET path with bounded transport on both provider domains", async () => {
    for (const domain of ["feishu", "lark"] as const) {
      const actor = openFeishu({ ...material, domain });
      const result = (await actor.invoke(...call)) as { content: string };
      expect(JSON.parse(result.content)).toEqual({
        domain: domain === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn",
        method: "GET",
        url: "/open-apis/docx/v1/documents/DocumentA/raw_content",
        timeout: 15000,
        maxContentLength: 262144,
        maxRedirects: 0,
      });
    }
  });
});

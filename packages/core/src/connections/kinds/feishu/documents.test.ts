import { describe, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import { createFeishuActor, FEISHU_OPERATIONS } from "./actor.js";
import { FEISHU_DOCUMENT_READ, feishuAppAccessGuidance } from "./documents.js";
import { CredentialRejected, ProviderOperationError } from "../../errors.js";
import { acting } from "../../test-fixtures.js";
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
const call = { operation: FEISHU_DOCUMENT_READ, input: { documentId: "DocumentA" } };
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
    expect(FEISHU_OPERATIONS.find((op) => op.name === FEISHU_DOCUMENT_READ)?.appAccess).toEqual({
      sideEffects: "read-only",
      requiredScopes: ["docx:document:readonly"],
      requiredScopeGroups: [["docx:document:readonly", "docx:document"]],
      approvalPreview: {
        summary: "Read Feishu document",
        fields: [{ label: "Document ID", inputPointer: "/documentId" }],
      },
    });
  });
  it("uses the selected bot and returns only bounded plain text", async () => {
    let seen: unknown;
    const actor = acting(
      createFeishuActor(material, (credential, id) =>
        Effect.sync(() => {
          seen = { appId: credential.appId, id };
          return {
            code: 0,
            data: { content: "synthetic document", extra: "not returned" },
            extra: "not returned",
          };
        }),
      ),
    );
    expect(await actor.invoke(call)).toEqual({
      documentId: "DocumentA",
      content: "synthetic document",
      format: "plain_text",
      complete: true,
    });
    expect(seen).toEqual({ appId: "cli_fixture", id: "DocumentA" });
  });
  it("rejects URLs, traversal, extra inputs and other operations before the network", async () => {
    let calls = 0;
    const actor = acting(
      createFeishuActor(material, () =>
        Effect.sync(() => {
          calls++;
          return {};
        }),
      ),
    );
    for (const input of [
      { documentId: "../D" },
      { documentId: "https://evil.test/D" },
      { documentId: "D", path: "/anything" },
    ])
      await expect(actor.invoke({ ...call, input })).rejects.toThrow();
    await expect(actor.invoke({ ...call, operation: "raw.http" })).rejects.toThrow(
      "operation_not_found",
    );
    expect(calls).toBe(0);
  });
  it("distinguishes scope, resource, missing document and authentication failures without provider messages", async () => {
    for (const [code, reason] of [
      [99991672, "provider_scope_required"],
      [99991676, "provider_scope_required"],
      [1770032, "provider_resource_denied"],
      [1770002, "provider_not_found"],
    ] as const) {
      const actor = acting(
        createFeishuActor(material, () =>
          Effect.succeed({ code, msg: "SYNTHETIC_PRIVATE_PROVIDER_MESSAGE" }),
        ),
      );
      await expect(actor.invoke(call)).rejects.toThrow(reason);
    }
    const refused = acting(createFeishuActor(material, () => Effect.succeed({ code: 99991663 })));
    await expect(refused.invoke(call)).rejects.toBeInstanceOf(CredentialRejected);
  });
  it("maps the Axios response ceiling to a permanent size failure, not a retryable outage", async () => {
    const actor = acting(
      createFeishuActor(material, () =>
        Effect.fail(
          Object.assign(new Error("maxContentLength size of 262144 exceeded"), {
            code: "ERR_BAD_RESPONSE",
          }),
        ),
      ),
    );
    await expect(actor.invoke(call)).rejects.toEqual(
      new ProviderOperationError("provider_response_too_large"),
    );
    const unrelated = acting(
      createFeishuActor(material, () =>
        Effect.fail(Object.assign(new Error("unrelated failure"), { code: "ERR_BAD_RESPONSE" })),
      ),
    );
    await expect(unrelated.invoke(call)).rejects.toEqual(
      new ProviderOperationError("provider_unavailable", true),
    );
  });
  it("does not degrade the bot for missing document permission, but rejects invalid app tokens", async () => {
    await expect(
      acting(createFeishuActor(material, () => Effect.succeed({ code: 99991679 }))).invoke(call),
    ).rejects.toEqual(new ProviderOperationError("provider_scope_required"));
    await expect(
      acting(createFeishuActor(material, () => Effect.succeed({ code: 99991664 }))).invoke(call),
    ).rejects.toBeInstanceOf(CredentialRejected);
  });
  it("rejects oversized, partial and malformed responses, never claiming a truncated result is complete", async () => {
    for (const value of [
      { code: 0 },
      { data: { content: "x" } },
      { code: 0, data: { content: 42 } },
    ]) {
      await expect(
        acting(createFeishuActor(material, () => Effect.succeed(value))).invoke(call),
      ).rejects.toThrow("provider_response_invalid");
    }
    await expect(
      acting(
        createFeishuActor(material, () =>
          Effect.succeed({ code: 0, data: { content: "界".repeat(50000) } }),
        ),
      ).invoke(call),
    ).rejects.toThrow("provider_response_too_large");
  });
  it("discards thrown request details and stops in-flight reads on revocation", async () => {
    const unsafe = acting(
      createFeishuActor(material, () =>
        Effect.fail({ config: { headers: { Authorization: "SYNTHETIC_AUTH" } } }),
      ),
    );
    await expect(unsafe.invoke(call)).rejects.toEqual(
      new ProviderOperationError("provider_unavailable", true),
    );
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const actor = acting(
      createFeishuActor(material, () => Effect.andThen(Effect.sync(started), Effect.never)),
    );
    const pending = actor.invoke(call);
    await ready;
    actor.stop?.();
    await expect(pending).rejects.toThrow();
    await expect(actor.invoke(call)).rejects.toThrow();
  });
  it("uses only the fixed official GET path with bounded transport on both provider domains", async () => {
    for (const domain of ["feishu", "lark"] as const) {
      const actor = acting(createFeishuActor({ ...material, domain }));
      const result = (await actor.invoke(call)) as { content: string };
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

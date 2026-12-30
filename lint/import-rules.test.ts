import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "@rstest/core";
import { checkImports, formatImportViolation } from "./import-rules.js";
import { connectionLayerRules } from "./rules/connection-layer.js";
import { contextEntryRules, contextRules } from "./rules/contexts.js";
import { deviceRules } from "./rules/devices.js";
import { featureRulesFor } from "./rules/features.js";
import { messagingRules } from "./rules/messaging.js";
import { kindRulesFor } from "./rules/kinds.js";
import { layerRules, layerRulesFor } from "./rules/layers.js";
import { libraryRules } from "./rules/library.js";
import { routineRules } from "./rules/routines.js";
import { serviceRules } from "./rules/services.js";

const root = mkdtempSync(join(tmpdir(), "import-rules-"));

function write(path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

write("package.json", JSON.stringify({ type: "module" }));
write(
  "tsconfig.json",
  JSON.stringify({
    compilerOptions: {
      module: "NodeNext",
      moduleResolution: "NodeNext",
      paths: { "@/*": ["./src/*"] },
    },
  }),
);
write("src/logger.ts", "export const log = 1;\n");
write("src/agent/index.ts", 'export * from "./domain/session.js";\n');
write("src/agent/domain/session.ts", "export type Session = { id: string };\n");
write("src/agent/application/use.ts", "export const use = 1;\n");
write("src/agent/infrastructure/model/adapter.ts", "export const adapter = 1;\n");
write(
  "src/agent/domain/probe.ts",
  [
    'import "./session.js";',
    'import "zod";',
    'import "../index.js";',
    'import "@/logger.js";',
    'type T = import("../../logger.js").X;',
    'import "./x/../../infrastructure/model/adapter.js";',
    "const name = 'x'; void import(name);",
  ].join("\n"),
);
write(
  "src/agent/application/sub/probe.ts",
  [
    'import "../../domain/session.js";',
    'import "../use.js";',
    'import "../../infrastructure/model/adapter.js";',
  ].join("\n"),
);
write(
  "src/agent/infrastructure/model/probe.ts",
  [
    'import "../../domain/session.js";',
    'import "@/logger.js";',
    'import "../../index.js";',
    'import "../../../agent/./application/use.js";',
  ].join("\n"),
);
write(
  "src/concierge/probe.ts",
  [
    'import "../agent/index.js";',
    'import "../agent/./domain/session.js";',
    'export * from "@/agent//infrastructure/model/adapter.js";',
    'import "../agent/domain/nope.js";',
  ].join("\n"),
);

write("src/apps/catalog.ts", "export type AppCatalog = { size: number };\n");
write(
  "src/agent/infrastructure/apps-probe.ts",
  ['import type { AppCatalog } from "../../apps/catalog.js";', 'import "@/apps/catalog.js";'].join(
    "\n",
  ),
);
write("src/routines/agent-probe.ts", 'import "../agent/index.js";\n');
write("src/lib/clock.ts", "export const now = 1;\n");
write(
  "src/lib/probe.test.ts",
  [
    'import type { AppCatalog } from "../apps/catalog.js";',
    'import "@/agent/index.js";',
    'import "./clock.js";',
    'import "../logger.js";',
  ].join("\n"),
);

write("src/shop/read.ts", 'import "./cart/index.js";\n');
write("src/shop/model/item.ts", "export type Item = { id: string };\n");
write("src/shop/infrastructure/repo.ts", 'import "drizzle-orm";\nimport "../model/item.js";\n');
write("src/shop/cart/index.ts", 'export * from "./edit.js";\n');
write(
  "src/shop/cart/edit.ts",
  ['import "../read.js";', 'import "../orders/index.js";', 'import "drizzle-orm";'].join("\n"),
);
write("src/shop/cart/edit.test.ts", 'import "drizzle-orm";\n');
write("src/shop/cart/list.ts", 'import "hono";\n');
write("src/shop/cart/http/items.ts", 'import "hono";\nimport "../list.js";\n');
write(
  "src/shop/cart/application/edit.ts",
  'import "../http/items.js";\nimport "../../model/item.js";\n',
);
write(
  "src/shop/cart/actions/list.ts",
  'import "../http/items.js";\nimport "../application/edit.js";\n',
);
write("src/shop/orders/index.ts", "export const orders = 1;\n");
write("src/identity/account-code/index.ts", "export const code = 1;\n");
write(
  "src/chats/shop-probe.ts",
  [
    'import "../shop/read.js";',
    'import "../shop/cart/index.js";',
    'import "../shop/cart/edit.js";',
  ].join("\n"),
);
write("src/chats/shop-probe.test.ts", 'import "../shop/cart/index.js";\n');
write("src/api/routes/shop/cart.ts", 'import "../../../shop/cart/index.js";\n');
write("src/index.ts", 'import "./shop/cart/index.js";\n');
write(
  "src/connections/kinds/discord/discord.ts",
  'import "../../../identity/account-code/index.js";\n',
);

write("src/connections/registry.ts", 'import "./kinds/slack/index.js";\n');
write("src/connections/registry.test.ts", 'import "./kinds/slack/slack.js";\n');
write("src/connections/kinds/slack/index.ts", 'export * from "./slack.js";\n');
write(
  "src/connections/kinds/slack/slack.ts",
  ['import "../../registry.js";', 'import "../discord/discord.js";', 'import "hono";'].join("\n"),
);
write(
  "src/connections/kinds/slack/http/routes.ts",
  'import "hono";\nimport "../actions/post.js";\n',
);
write("src/connections/kinds/slack/actions/post.ts", "export const post = 1;\n");
write("src/connections/kinds/slack/application/send.ts", 'import "../http/routes.js";\n');
write("src/connections/kinds/slack/infrastructure/store.ts", 'import "drizzle-orm";\n');
write("src/connections/kinds/slack/store.ts", 'import "drizzle-orm";\n');
write(
  "src/chats/slack-probe.ts",
  'import "../connections/kinds/slack/index.js";\nimport "../connections/kinds/slack/slack.js";\n',
);
write("src/test/kit/slack.ts", 'import "../../connections/kinds/slack/slack.js";\n');
write("src/chats/slack-probe.test.ts", 'import "../connections/kinds/slack/slack.js";\n');

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("checkImports with the layer rules", () => {
  it("judges each import by the file it resolves to", () => {
    const lines = checkImports(join(root, "src"), join(root, "tsconfig.json"), layerRules)
      .map(formatImportViolation)
      .map((line) => line.replace(/: .*$/, ""))
      .filter((line) => line.startsWith("agent/") || line.startsWith("concierge/"));
    expect(lines).toEqual([
      "agent/application/sub/probe.ts:3 → ../../infrastructure/model/adapter.js (agent/infrastructure/model/adapter.ts) [application-imports-inward]",
      "agent/domain/probe.ts:3 → ../index.js (agent/index.ts) [domain-imports-domain]",
      "agent/domain/probe.ts:4 → @/logger.js (logger.ts) [domain-imports-domain]",
      "agent/domain/probe.ts:5 → ../../logger.js (logger.ts) [domain-imports-domain]",
      "agent/domain/probe.ts:6 → ./x/../../infrastructure/model/adapter.js (agent/infrastructure/model/adapter.ts) [domain-imports-domain]",
      "agent/domain/probe.ts:7 → <computed> [literal-imports-in-contexts]",
      "agent/infrastructure/model/probe.ts:3 → ../../index.js (agent/index.ts) [infrastructure-imports-inward]",
      "agent/infrastructure/model/probe.ts:4 → ../../../agent/./application/use.js (agent/application/use.ts) [infrastructure-imports-inward]",
      "concierge/probe.ts:2 → ../agent/./domain/session.js (agent/domain/session.ts) [enter-through-index]",
      "concierge/probe.ts:3 → @/agent//infrastructure/model/adapter.js (agent/infrastructure/model/adapter.ts) [enter-through-index]",
      "concierge/probe.ts:4 → ../agent/domain/nope.js [unresolved]",
    ]);
  });

  it("skips a listed crossing and reports a listed crossing that no longer occurs", () => {
    const crossing = (from: string, to: string) => ({
      rule: "application-imports-inward",
      from,
      to,
      ticket: "ZHA-0",
      why: "fixture",
    });
    const lines = checkImports(join(root, "src"), join(root, "tsconfig.json"), layerRules, [
      crossing("agent/application/sub/probe.ts", "agent/infrastructure/model/adapter.ts"),
      crossing("agent/application/use.ts", "logger.ts"),
    ])
      .map(formatImportViolation)
      .map((line) => line.replace(/: .*$/, ""))
      .filter((line) => line.startsWith("agent/application/"));
    expect(lines).toEqual(["agent/application/use.ts → logger.ts [stale-listing]"]);
  });
});

describe("checkImports with the context rules", () => {
  it("rejects every import from agent/ into apps/, type-only included, and allows one a context may make", () => {
    const lines = checkImports(join(root, "src"), join(root, "tsconfig.json"), contextRules)
      .map(formatImportViolation)
      .map((line) => line.replace(/: .*$/, ""))
      .filter((line) => !line.includes("[unresolved]"));
    expect(lines).toEqual([
      "agent/infrastructure/apps-probe.ts:1 → ../../apps/catalog.js (apps/catalog.ts) [agent-never-imports-apps]",
      "agent/infrastructure/apps-probe.ts:2 → @/apps/catalog.js (apps/catalog.ts) [agent-never-imports-apps]",
      "connections/kinds/discord/discord.ts:1 → ../../../identity/account-code/index.js (identity/account-code/index.ts) [connections-never-imports-identity]",
    ]);
  });
});

describe("checkImports with the rules around a connection's message", () => {
  const at = mkdtempSync(join(tmpdir(), "import-rules-message-"));
  afterAll(() => rmSync(at, { recursive: true, force: true }));
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(at, path)), { recursive: true });
    writeFileSync(join(at, path), text);
  };
  put("package.json", JSON.stringify({ type: "module" }));
  put(
    "tsconfig.json",
    JSON.stringify({ compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext" } }),
  );
  put("src/chats/connected-accounts/channel-message.ts", "export const of = 1;\n");
  put("src/chats/connected-accounts/connection-ports.ts", 'import "./channel-message.js";\n');
  put("src/chats/history/reader.ts", 'import "../connected-accounts/channel-message.js";\n');
  put("src/participation/addressing.ts", "export const addressing = 1;\n");
  put("src/identity/person.ts", "export const person = 1;\n");
  put(
    "src/connections/kinds/x/x.ts",
    [
      'import "../../../participation/addressing.js";',
      'import "../../../identity/person.js";',
      'import "../../../chats/connected-accounts/channel-message.js";',
      "",
    ].join("\n"),
  );
  put(
    "src/connections/kinds/x/x.test.ts",
    'import "../../../chats/connected-accounts/channel-message.js";\n',
  );
  put("src/test/kit.ts", 'import "../chats/connected-accounts/channel-message.js";\n');

  const lines = checkImports(join(at, "src"), join(at, "tsconfig.json"), [
    ...contextRules,
    ...contextEntryRules,
  ])
    .map(formatImportViolation)
    .map((line) => line.replace(/ \(.*\)/, "").replace(/: .*$/, ""));

  it("rejects a connection that imports Participation, Identity or Chats, and lets its tests reach Chats", () => {
    expect(lines.filter((line) => line.startsWith("connections/"))).toEqual([
      "connections/kinds/x/x.ts:1 → ../../../participation/addressing.js [connections-never-imports-participation]",
      "connections/kinds/x/x.ts:2 → ../../../identity/person.js [connections-never-imports-identity]",
      "connections/kinds/x/x.ts:3 → ../../../chats/connected-accounts/channel-message.js [connections-never-imports-chats]",
      "connections/kinds/x/x.ts:3 → ../../../chats/connected-accounts/channel-message.js [channel-message-built-in-one-place]",
    ]);
  });

  it("builds what an app receives only in connection-ports.ts, tests and the test kit", () => {
    expect(lines.filter((line) => line.includes("[channel-message-built-in-one-place]"))).toEqual([
      "chats/history/reader.ts:1 → ../connected-accounts/channel-message.js [channel-message-built-in-one-place]",
      "connections/kinds/x/x.ts:3 → ../../../chats/connected-accounts/channel-message.js [channel-message-built-in-one-place]",
    ]);
  });
});

describe("checkImports with the chat rule declarations", () => {
  const at = mkdtempSync(join(tmpdir(), "import-rules-chat-rules-"));
  afterAll(() => rmSync(at, { recursive: true, force: true }));
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(at, path)), { recursive: true });
    writeFileSync(join(at, path), text);
  };
  put("package.json", JSON.stringify({ type: "module" }));
  put(
    "tsconfig.json",
    JSON.stringify({ compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext" } }),
  );
  put("src/chat-settings/rules.ts", "export const rules = 1;\n");
  put("src/chat-settings/service.ts", "export const service = 1;\n");
  put("src/chat-settings/repository.ts", "export const repository = 1;\n");
  put(
    "src/connections/kinds/x/x.ts",
    [
      'import "../../../chat-settings/rules.js";',
      'import "../../../chat-settings/service.js";',
      'import "../../../chat-settings/repository.js";',
      "",
    ].join("\n"),
  );
  put("src/connections/kinds/x/x.test.ts", 'import "../../../chat-settings/service.js";\n');

  it("lets a kind import only the rules it declares, and its tests reach the service", () => {
    const lines = checkImports(join(at, "src"), join(at, "tsconfig.json"), contextEntryRules)
      .map(formatImportViolation)
      .map((line) => line.replace(/ \(.*\)/, "").replace(/: .*$/, ""));
    expect(lines).toEqual([
      "connections/kinds/x/x.ts:2 → ../../../chat-settings/service.js [connections-declare-chat-rules-only]",
      "connections/kinds/x/x.ts:3 → ../../../chat-settings/repository.js [connections-declare-chat-rules-only]",
    ]);
  });
});

describe("checkImports with the library rule", () => {
  it("rejects every import from lib/ into a context, type-only and tests included, and allows the rest", () => {
    const lines = checkImports(join(root, "src"), join(root, "tsconfig.json"), libraryRules)
      .map(formatImportViolation)
      .map((line) => line.replace(/: .*$/, ""))
      .filter((line) => !line.includes("[unresolved]"));
    expect(lines).toEqual([
      "lib/probe.test.ts:1 → ../apps/catalog.js (apps/catalog.ts) [lib-imports-no-context]",
      "lib/probe.test.ts:2 → @/agent/index.js (agent/index.ts) [lib-imports-no-context]",
    ]);
  });
});

describe("checkImports with the feature rules", () => {
  it("keeps features apart and off the root, and lets only the wiring, tests and listed files use them", () => {
    const shop = { shop: ["cart", "orders"] };
    const lines = checkImports(join(root, "src"), join(root, "tsconfig.json"), [
      ...featureRulesFor(shop),
      ...layerRulesFor(shop),
    ])
      .map(formatImportViolation)
      .map((line) => line.replace(/: .*$/, ""))
      .filter(
        (line) =>
          line.startsWith("shop/") ||
          line.startsWith("chats/") ||
          line.startsWith("api/") ||
          line.startsWith("connections/") ||
          line.startsWith("index.ts"),
      );
    expect(lines).toEqual([
      "api/routes/shop/cart.ts:1 → ../../../shop/cart/index.js (shop/cart/index.ts) [features-used-from-wiring]",
      "chats/shop-probe.ts:2 → ../shop/cart/index.js (shop/cart/index.ts) [features-used-from-wiring]",
      "chats/shop-probe.ts:3 → ../shop/cart/edit.js (shop/cart/edit.ts) [features-used-from-wiring]",
      "chats/shop-probe.ts:3 → ../shop/cart/edit.js (shop/cart/edit.ts) [enter-through-index]",
      "shop/cart/actions/list.ts:1 → ../http/items.js (shop/cart/http/items.ts) [adapters-import-inward]",
      "shop/cart/application/edit.ts:1 → ../http/items.js (shop/cart/http/items.ts) [adapters-import-inward]",
      "shop/cart/application/edit.ts:1 → ../http/items.js (shop/cart/http/items.ts) [application-imports-inward]",
      "shop/cart/edit.ts:2 → ../orders/index.js (shop/orders/index.ts) [features-import-no-sibling]",
      "shop/cart/edit.ts:3 → drizzle-orm [drizzle-stays-in-infrastructure]",
      "shop/cart/list.ts:1 → hono [hono-stays-in-http]",
      "shop/read.ts:1 → ./cart/index.js (shop/cart/index.ts) [domain-root-imports-no-feature]",
    ]);
  });
});

describe("checkImports with the kind rules", () => {
  it("keeps kinds apart and off the Connections root, and lets outside code in only through index.ts", () => {
    const lines = checkImports(
      join(root, "src"),
      join(root, "tsconfig.json"),
      kindRulesFor(["discord", "slack"]),
    )
      .map(formatImportViolation)
      .map((line) => line.replace(/: .*$/, ""))
      .filter((line) => !line.endsWith("[unresolved]"));
    expect(lines).toEqual([
      "chats/slack-probe.ts:2 → ../connections/kinds/slack/slack.js (connections/kinds/slack/slack.ts) [kinds-enter-through-index]",
      "connections/kinds/slack/application/send.ts:1 → ../http/routes.js (connections/kinds/slack/http/routes.ts) [kind-adapters-import-inward]",
      "connections/kinds/slack/http/routes.ts:2 → ../actions/post.js (connections/kinds/slack/actions/post.ts) [kind-adapters-import-inward]",
      "connections/kinds/slack/slack.ts:2 → ../discord/discord.js (connections/kinds/discord/discord.ts) [kinds-import-no-sibling]",
      "connections/kinds/slack/slack.ts:2 → ../discord/discord.js (connections/kinds/discord/discord.ts) [kinds-enter-through-index]",
      "connections/kinds/slack/slack.ts:3 → hono [kind-hono-stays-in-http]",
      "connections/kinds/slack/store.ts:1 → drizzle-orm [kind-drizzle-stays-in-infrastructure]",
      "connections/registry.ts:1 → ./kinds/slack/index.js (connections/kinds/slack/index.ts) [connections-root-names-no-kind]",
    ]);
  });
});

describe("checkImports with the connection layer rule", () => {
  const at = mkdtempSync(join(tmpdir(), "import-rules-connection-layer-"));
  afterAll(() => rmSync(at, { recursive: true, force: true }));
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(at, path)), { recursive: true });
    writeFileSync(join(at, path), text);
  };
  put("package.json", JSON.stringify({ type: "module" }));
  put(
    "tsconfig.json",
    JSON.stringify({ compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext" } }),
  );
  put("src/connections/service-adapter.ts", "export type ServiceAdapter = { id: string };\n");
  put("src/connections/registry.ts", "export type Registry = { id: string };\n");
  put("src/connections/gmail/adapter.ts", "export const gmail = 1;\n");
  put("src/connections/connection-layer/names.ts", "export const names = 1;\n");
  const text = [
    'import "./names.js";',
    'import type { ServiceAdapter } from "../service-adapter.js";',
    'import type { Registry } from "../registry.js";',
    'import "../gmail/adapter.js";',
  ].join("\n");
  put("src/connections/connection-layer/connections.ts", text);
  put("src/connections/connection-layer/connections.test.ts", text);

  it("lets the connection layer reach a service only by its adapter interface, tests excepted", () => {
    const lines = checkImports(join(at, "src"), join(at, "tsconfig.json"), connectionLayerRules)
      .map(formatImportViolation)
      .map((line) => line.replace(/: .*$/, ""));
    expect(lines).toEqual([
      "connections/connection-layer/connections.ts:3 → ../registry.js (connections/registry.ts) [connection-layer-knows-services-by-interface]",
      "connections/connection-layer/connections.ts:4 → ../gmail/adapter.js (connections/gmail/adapter.ts) [connection-layer-knows-services-by-interface]",
    ]);
  });
});

describe("checkImports with the service folder rule", () => {
  const at = mkdtempSync(join(tmpdir(), "import-rules-services-"));
  afterAll(() => rmSync(at, { recursive: true, force: true }));
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(at, path)), { recursive: true });
    writeFileSync(join(at, path), text);
  };
  put("package.json", JSON.stringify({ type: "module" }));
  put(
    "tsconfig.json",
    JSON.stringify({ compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext" } }),
  );
  put("src/connections/oauth/providers.ts", "export const providers = 1;\n");
  put("src/connections/gmail/adapter.ts", "export type Gmail = { id: string };\n");
  put("src/connections/github-app/watch.ts", "export const watch = 1;\n");
  put("src/connections/kinds/slack-app/index.ts", 'import "./run.js";\n');
  put("src/connections/kinds/slack-app/run.ts", "export const run = 1;\n");
  const outside = [
    'import type { Gmail } from "../connections/gmail/adapter.js";',
    'import "../connections/kinds/slack-app/index.js";',
    'import "../connections/kinds/slack-app/run.js";',
    'import "../connections/oauth/providers.js";',
  ].join("\n");
  put("src/chats/probe.ts", outside);
  put("src/chats/probe.test.ts", outside);
  put("src/test/probe.ts", outside);
  put("src/wiring/connection-kinds.ts", outside);
  put("src/connections/github/watch.ts", 'import "../github-app/watch.js";\n');
  put("src/connections/outlook/api.ts", 'import "../gmail/adapter.js";\n');

  it("closes a service's folder to all but what registers services, its own files and tests", () => {
    const lines = checkImports(join(at, "src"), join(at, "tsconfig.json"), serviceRules)
      .map(formatImportViolation)
      .map((line) => line.replace(/: .*$/, ""));
    expect(lines).toEqual([
      "chats/probe.ts:1 → ../connections/gmail/adapter.js (connections/gmail/adapter.ts) [service-folders-stay-closed]",
      "chats/probe.ts:3 → ../connections/kinds/slack-app/run.js (connections/kinds/slack-app/run.ts) [service-folders-stay-closed]",
      "connections/outlook/api.ts:1 → ../gmail/adapter.js (connections/gmail/adapter.ts) [service-folders-stay-closed]",
    ]);
  });
});

describe("checkImports with the Connections state rule", () => {
  const at = mkdtempSync(join(tmpdir(), "import-rules-connections-state-"));
  afterAll(() => rmSync(at, { recursive: true, force: true }));
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(at, path)), { recursive: true });
    writeFileSync(join(at, path), text);
  };
  put("package.json", JSON.stringify({ type: "module" }));
  put(
    "tsconfig.json",
    JSON.stringify({ compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext" } }),
  );
  put("src/connections/registry.ts", "export const registry = 1;\n");
  put("src/connections/setup/manager.ts", "export const manager = 1;\n");
  put("src/connections/index.ts", 'export * from "./registry.js";\n');
  put(
    "src/chats/probe.ts",
    [
      'import "../connections/index.js";',
      'import "../connections/registry.js";',
      'import "../connections/setup/manager.js";',
      "",
    ].join("\n"),
  );
  put("src/chats/probe.test.ts", 'import "../connections/registry.js";\n');
  put("src/test/kit.ts", 'import "../connections/setup/manager.js";\n');

  it("keeps the state files inside connections/, tests excepted", () => {
    const lines = checkImports(join(at, "src"), join(at, "tsconfig.json"), contextEntryRules)
      .map(formatImportViolation)
      .map((line) => line.replace(/ \(.*\)/, "").replace(/: .*$/, ""));
    expect(lines).toEqual([
      "chats/probe.ts:2 → ../connections/registry.js [connections-state-through-index]",
      "chats/probe.ts:3 → ../connections/setup/manager.js [connections-state-through-index]",
    ]);
  });
});

describe("checkImports with the device rules", () => {
  const at = mkdtempSync(join(tmpdir(), "import-rules-devices-"));
  afterAll(() => rmSync(at, { recursive: true, force: true }));
  const put = (path: string, ...lines: string[]) => {
    mkdirSync(dirname(join(at, path)), { recursive: true });
    writeFileSync(join(at, path), `${lines.join("\n")}\n`);
  };
  put("package.json", JSON.stringify({ type: "module" }));
  put(
    "tsconfig.json",
    JSON.stringify({ compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext" } }),
  );
  put("src/logger.ts", "export const log = 1;");
  put("src/db/schema/devices.ts", "export const table = 1;");
  put("src/db/schema.ts", 'export * from "./schema/devices.js";');
  put("src/devices/devices.ts", 'import "effect";', 'import "zod";', 'import "./store.js";');
  put(
    "src/devices/store.ts",
    'import "@rome-os/node-core/client";',
    'import "../db/schema/devices.js";',
    'import "../logger.js";',
    'import "../api/probe.js";',
  );
  put("src/devices/index.ts", 'import "./store.js";');
  const outside = [
    'import type { Devices } from "../devices/devices.js";',
    'import "../devices/index.js";',
    'import type { Store } from "../devices/store.js";',
    'import "@rome-os/node-core/client";',
    'import "../db/schema/devices.js";',
  ];
  put("src/api/probe.ts", ...outside);
  put("src/api/probe.test.ts", ...outside);
  put("src/wiring/probe.ts", 'import "../devices/index.js";', 'import "../devices/store.js";');
  put("src/connections/probe.ts", 'import type { Devices } from "../devices/devices.js";');
  put("src/desktops/node-console-server.ts", 'import "@rome-os/node-core/client";');

  it("lets outside code know devices only by the interface, and the wiring make them", () => {
    const lines = checkImports(join(at, "src"), join(at, "tsconfig.json"), deviceRules)
      .map(formatImportViolation)
      .map((line) => line.replace(/ \(.*?\)/, "").replace(/: .*$/, ""));
    expect(lines).toEqual([
      "api/probe.ts:2 → ../devices/index.js [devices-used-by-interface]",
      "api/probe.ts:3 → ../devices/store.js [devices-used-by-interface]",
      "api/probe.ts:4 → @rome-os/node-core/client [node-client-stays-in-devices]",
      "api/probe.ts:5 → ../db/schema/devices.js [device-table-stays-in-devices]",
      "connections/probe.ts:1 → ../devices/devices.js [connections-never-import-devices]",
      "db/schema.ts:1 → ./schema/devices.js [device-table-stays-in-devices]",
      "devices/devices.ts:2 → zod [devices-interface-stands-alone]",
      "devices/devices.ts:3 → ./store.js [devices-interface-stands-alone]",
      "devices/store.ts:4 → ../api/probe.js [devices-import-nothing-above]",
      "wiring/probe.ts:2 → ../devices/store.js [devices-used-by-interface]",
    ]);
  });
});

describe("checkImports with the Messaging rules", () => {
  const at = mkdtempSync(join(tmpdir(), "import-rules-messaging-"));
  afterAll(() => rmSync(at, { recursive: true, force: true }));
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(at, path)), { recursive: true });
    writeFileSync(join(at, path), text);
  };
  put("package.json", JSON.stringify({ type: "module" }));
  put(
    "tsconfig.json",
    JSON.stringify({ compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext" } }),
  );
  put("src/connections/errors.ts", "export const errors = 1;\n");
  put("src/connections/registry.ts", "export type Registry = { id: string };\n");
  put("src/connections/kinds/telegram/client.ts", "export const telegram = 1;\n");
  put("src/connections/messaging/adapter.ts", "export const adapter = 1;\n");
  put("src/chats/chats.ts", "export type Chats = { id: string };\n");
  put("src/participation/listen.ts", "export const listen = 1;\n");
  const text = [
    'import "./adapter.js";',
    'import "../errors.js";',
    'import type { Registry } from "../registry.js";',
    'import "../kinds/telegram/client.js";',
    'import type { Chats } from "../../chats/chats.js";',
    'import "../../participation/listen.js";',
  ].join("\n");
  put("src/connections/messaging/messaging.ts", text);
  put("src/connections/messaging/messaging.test.ts", text);

  it("keeps kinds, the registry, Chats and Participation out of Messaging, tests excepted", () => {
    const lines = checkImports(join(at, "src"), join(at, "tsconfig.json"), messagingRules)
      .map(formatImportViolation)
      .map((line) => line.replace(/: .*$/, ""));
    expect(lines).toEqual([
      "connections/messaging/messaging.ts:3 → ../registry.js (connections/registry.ts) [messaging-knows-apps-by-interface]",
      "connections/messaging/messaging.ts:4 → ../kinds/telegram/client.js (connections/kinds/telegram/client.ts) [messaging-knows-apps-by-interface]",
      "connections/messaging/messaging.ts:5 → ../../chats/chats.js (chats/chats.ts) [messaging-below-chats]",
      "connections/messaging/messaging.ts:6 → ../../participation/listen.js (participation/listen.ts) [messaging-below-chats]",
    ]);
  });
});

describe("checkImports with the Routines rule", () => {
  const at = mkdtempSync(join(tmpdir(), "import-rules-routines-"));
  afterAll(() => rmSync(at, { recursive: true, force: true }));
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(at, path)), { recursive: true });
    writeFileSync(join(at, path), text);
  };
  put("package.json", JSON.stringify({ type: "module" }));
  put(
    "tsconfig.json",
    JSON.stringify({ compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext" } }),
  );
  put("src/connections/connection-layer/connections.ts", "export type Source = { id: string };\n");
  put("src/events/events.ts", "export const events = 1;\n");
  const text = [
    'import "../events/events.js";',
    'import type { Source } from "../connections/connection-layer/connections.js";',
  ].join("\n");
  put("src/routines/provider.ts", text);
  put("src/routines/provider.test.ts", text);

  it("keeps Connections out of Routines, tests excepted", () => {
    const lines = checkImports(join(at, "src"), join(at, "tsconfig.json"), routineRules)
      .map(formatImportViolation)
      .map((line) => line.replace(/: .*$/, ""));
    expect(lines).toEqual([
      "routines/provider.ts:2 → ../connections/connection-layer/connections.js (connections/connection-layer/connections.ts) [routines-below-connections]",
    ]);
  });
});

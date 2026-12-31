import { Effect } from "effect";
import type { ServiceCase } from "../../../test/service-cases.js";
import { createFeishuDescriptor } from "./descriptor.js";
import { createFeishuRequest } from "./transport.js";

/** The SDK's HTTP over the `fetch` the contract tests watch. It answers the
 *  request for an app's token itself, and fails as Node's HTTP does. */
const overFetch: Parameters<typeof createFeishuRequest>[2] = async (config) => {
  const answer = (data: unknown, status = 200) => ({
    data,
    status,
    statusText: "",
    headers: {},
    config,
  });
  if (config.url?.includes("/tenant_access_token/"))
    return answer({
      code: 0,
      expire: 7200,
      tenant_access_token: `t-${JSON.parse(config.data).app_id}`,
    });
  try {
    const response = await fetch(config.url!, {
      method: config.method,
      headers: { Authorization: String(config.headers.get("Authorization")) },
    });
    return answer(await response.json(), response.status);
  } catch (error) {
    const { cause } = error as { cause?: { code?: string } };
    throw Object.assign(new Error("request failed", { cause }), {
      code: cause?.code ?? "ECONNABORTED",
    });
  }
};

export const feishuCase: ServiceCase = {
  kind: "feishu",
  descriptor: () =>
    createFeishuDescriptor({
      chatSettings: {} as never,
      listAgents: () => [],
      // Only the tools are under test, so no account opens a long connection.
      createChannel: () =>
        ({
          on: () => () => {},
          connect: () => new Promise(() => {}),
          disconnect: async () => {},
        }) as never,
      probeCredentials: () => Effect.void,
      requestAs: (address, app) => createFeishuRequest(address, app, overFetch),
    }),
  account: (which) => ({
    credential: {
      material: { appId: `cli_${which}`, appSecret: "synthetic-only", domain: "feishu" },
      expiresAt: "never",
    },
    account: {
      id: `cli_${which}`,
      name: `Rome (cli_${which})`,
      handle: `cli_${which}`,
      displayName: "Rome",
    },
    // Two apps of one name are two accounts.
    name: `Rome (cli_${which})`,
  }),
  id: "feishu",
  call: {
    tool: "document.update",
    args: { documentId: "DocumentA", mode: "append", content: "x" },
  },
  connectWith: "settings",
  answers: () => Response.json({ code: 0, data: { document_revision_id: 3 } }),
  refusesSignIn: () => Response.json({ code: 99991663, msg: "invalid access token" }),
  isFrom: ({ url, headers }, which) =>
    url.host === "open.feishu.cn" && headers.get("authorization") === `Bearer t-cli_${which}`,
};

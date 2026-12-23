import type { ServiceCase } from "../connectors/test-services.js";
import { oauthDescriptor } from "../oauth/test-descriptor.js";

const workspace = (which: string) => `${which} space`;

export const notionCase: ServiceCase = {
  descriptor: () => oauthDescriptor("notion"),
  account: (which) => ({
    credential: { material: { accessToken: `token-${which}` }, expiresAt: "never" },
    profile: { subject: `bot-${which}`, login: workspace(which), displayName: "Owner" },
    accountId: `bot-${which}`,
    name: workspace(which),
  }),
  secondPrefix: "notion-second-space",
  call: { tool: "call", args: { path: "/v1/pages", method: "POST", body: { properties: {} } } },
  answers: () => Response.json({ object: "page" }),
  refusesSignIn: () => Response.json({ code: "unauthorized" }, { status: 401 }),
  isFrom: ({ url, headers }, which) =>
    url.host === "api.notion.com" && headers.get("authorization") === `Bearer token-${which}`,
};

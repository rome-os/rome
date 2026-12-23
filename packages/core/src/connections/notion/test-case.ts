import type { ServiceCase } from "../../test/connector-services.js";
import { oauthDescriptor } from "../oauth/test-descriptor.js";

// Two workspaces that share a name, each connected by another person.
const person = (which: string) => `${which}@example.com`;

export const notionCase: ServiceCase = {
  descriptor: () => oauthDescriptor("notion"),
  account: (which) => ({
    credential: { material: { accessToken: `token-${which}` }, expiresAt: "never" },
    profile: {
      subject: `bot-${which}`,
      login: "Acme",
      displayName: "Owner",
      email: person(which),
    },
    name: `Acme (${person(which)})`,
  }),
  id: "notion",
  call: { tool: "call", args: { path: "/v1/pages", method: "POST", body: { properties: {} } } },
  approved: {
    tool: "write",
    args: { operation: "reply", discussionId: "0123456789abcdef0123456789abcdef", comment: "Yes." },
    invalid: { operation: "reply", discussionId: "not-an-id", comment: "Yes." },
  },
  connectWith: "connect_service",
  old: [
    {
      saved: {
        name: "core:notion_call",
        args: { host: "api.notion.com", path: "/v1/search", method: "POST" },
      },
      now: { tool: "call", args: { path: "/v1/search", method: "POST" } },
    },
  ],
  answers: () => Response.json({ object: "page" }),
  refusesSignIn: () => Response.json({ code: "unauthorized" }, { status: 401 }),
  isFrom: ({ url, headers }, which) =>
    url.host === "api.notion.com" && headers.get("authorization") === `Bearer token-${which}`,
};

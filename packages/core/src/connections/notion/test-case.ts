import type { ServiceCase } from "../../test/service-cases.js";
import { oauthDescriptor } from "../oauth/test-descriptor.js";

// Two workspaces that share a name, each connected by another person.
const person = (which: string) => `${which}@example.com`;

export const notionCase: ServiceCase = {
  kind: "notion",
  descriptor: () => oauthDescriptor("notion"),
  account: (which) => ({
    credential: { material: { accessToken: `token-${which}` }, expiresAt: "never" },
    account: {
      id: `bot-${which}`,
      name: `Acme (${person(which)})`,
      handle: "Acme",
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
  answers: () => Response.json({ object: "page" }),
  refusesSignIn: () => Response.json({ code: "unauthorized" }, { status: 401 }),
  isFrom: ({ url, headers }, which) =>
    url.host === "api.notion.com" && headers.get("authorization") === `Bearer token-${which}`,
};

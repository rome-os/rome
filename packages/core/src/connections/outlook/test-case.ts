import type { ServiceCase } from "../../test/connector-services.js";
import { oauthDescriptor } from "../oauth/test-descriptor.js";

const address = (which: string) => `${which}@example.com`;

export const outlookCase: ServiceCase = {
  descriptor: () => oauthDescriptor("microsoft"),
  account: (which) => ({
    credential: { material: { accessToken: `token-${which}` }, expiresAt: "never" },
    profile: {
      subject: `microsoft-${which}`,
      email: address(which),
      scopes: ["User.Read", "Mail.Read", "Mail.Send"],
    },
    accountId: `microsoft-${which}`,
    name: address(which),
  }),
  secondPrefix: "outlook-second-example-com",
  call: { tool: "read", args: { path: "/v1.0/me/messages" }, readOnly: true },
  approved: {
    tool: "send",
    args: { to: ["a@example.com"], subject: "s", body: "hi" },
    invalid: { to: [], subject: "s", body: "hi" },
  },
  connectWith: "connect_service",
  old: [
    {
      saved: {
        name: "core:outlook_read",
        args: { host: "graph.microsoft.com", path: "/v1.0/me/messages", query: { $top: 5 } },
      },
      now: { tool: "read", args: { path: "/v1.0/me/messages", query: { $top: 5 } } },
    },
    {
      saved: {
        name: "core:outlook_send",
        args: {
          connectionId: "c1",
          from: address("first"),
          to: ["a@example.com"],
          subject: "s",
          body: "hi",
        },
      },
      now: { tool: "send", args: { to: ["a@example.com"], subject: "s", body: "hi" } },
    },
  ],
  answers: () => Response.json({ mail: address("first"), value: [] }),
  refusesSignIn: () => Response.json({ error: { code: "x" } }, { status: 401 }),
  isFrom: ({ headers }, which) => headers.get("authorization") === `Bearer token-${which}`,
};

import type { ServiceCase } from "../../test/connector-services.js";
import { oauthDescriptor } from "../oauth/test-descriptor.js";

const address = (which: string) => `${which}@example.com`;

export const gmailCase: ServiceCase = {
  descriptor: () => oauthDescriptor("google"),
  account: (which) => ({
    credential: { material: { accessToken: `token-${which}` }, expiresAt: "never" },
    profile: {
      subject: `google-${which}`,
      email: address(which),
      scopes: ["gmail.readonly", "gmail.send"].map(
        (each) => `https://www.googleapis.com/auth/${each}`,
      ),
    },
    accountId: `google-${which}`,
    name: address(which),
  }),
  secondPrefix: "gmail-second-example-com",
  call: { tool: "download", args: { messageId: "m1", partId: "0" } },
  approved: {
    tool: "send",
    args: { from: "first@example.com", to: ["a@example.com"], subject: "s", body: "hi" },
    invalid: { from: "first@example.com", to: [], subject: "s", body: "hi" },
  },
  connectWith: "connect_service",
  // Those that named a connection are in tools.test.ts.
  old: [
    {
      saved: {
        name: "core:gmail_read",
        args: {
          host: "gmail.googleapis.com",
          path: "/gmail/v1/users/me/messages",
          query: { q: "x" },
        },
      },
      now: { tool: "read", args: { path: "/gmail/v1/users/me/messages", query: { q: "x" } } },
    },
  ],
  answers: () =>
    Response.json({
      // Each call reads what it needs of the one answer.
      emailAddress: "first@example.com",
      payload: { partId: "0", filename: "note.txt", body: { size: 2, data: "aGk" } },
    }),
  refusesSignIn: () => Response.json({ error: { code: 401 } }, { status: 401 }),
  isFrom: ({ headers }, which) => headers.get("authorization") === `Bearer token-${which}`,
};

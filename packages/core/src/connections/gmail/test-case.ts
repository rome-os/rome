import type { ServiceCase } from "../../test/service-cases.js";
import { oauthTestService } from "../oauth/test-service.js";

const address = (which: string) => `${which}@example.com`;

export const gmailCase: ServiceCase = {
  kind: "google",
  service: () => oauthTestService("google"),
  account: (which) => ({
    credential: {
      material: { accessToken: `token-${which}` },
      expiresAt: "never",
      scopes: ["gmail.readonly", "gmail.send"].map(
        (each) => `https://www.googleapis.com/auth/${each}`,
      ),
    },
    account: { id: `google-${which}`, name: address(which), email: address(which) },
    name: address(which),
  }),
  id: "gmail",
  call: { tool: "download", args: { messageId: "m1", partId: "0" } },
  approved: {
    tool: "send",
    args: { from: "first@example.com", to: ["a@example.com"], subject: "s", body: "hi" },
    invalid: { from: "first@example.com", to: [], subject: "s", body: "hi" },
  },
  connectWith: "connect_service",
  answers: () =>
    Response.json({
      // Each call reads what it needs of the one answer.
      emailAddress: "first@example.com",
      payload: { partId: "0", filename: "note.txt", body: { size: 2, data: "aGk" } },
    }),
  refusesSignIn: () => Response.json({ error: { code: 401 } }, { status: 401 }),
  isFrom: ({ headers }, which) => headers.get("authorization") === `Bearer token-${which}`,
};

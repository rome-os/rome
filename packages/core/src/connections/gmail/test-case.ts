import type { ServiceCase } from "../connectors/test-services.js";
import { oauthDescriptor } from "../oauth/test-descriptor.js";

const address = (which: string) => `${which}@example.com`;

export const gmailCase: ServiceCase = {
  descriptor: () => oauthDescriptor("google"),
  account: (which) => ({
    credential: { material: { accessToken: `token-${which}` }, expiresAt: "never" },
    profile: {
      subject: `google-${which}`,
      email: address(which),
      scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
    },
    accountId: `google-${which}`,
    name: address(which),
  }),
  secondPrefix: "gmail-second-example-com",
  call: { tool: "download", args: { messageId: "m1", partId: "0" } },
  answers: () =>
    Response.json({
      payload: { partId: "0", filename: "note.txt", body: { size: 2, data: "aGk" } },
    }),
  refusesSignIn: () => Response.json({ error: { code: 401 } }, { status: 401 }),
  isFrom: ({ headers }, which) => headers.get("authorization") === `Bearer token-${which}`,
};

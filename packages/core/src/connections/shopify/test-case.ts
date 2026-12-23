import type { ServiceCase } from "../../test/connector-services.js";
import { oauthDescriptor } from "../oauth/test-descriptor.js";

const domain = (which: string) => `${which}.myshopify.com`;

export const shopifyCase: ServiceCase = {
  descriptor: () => oauthDescriptor("shopify"),
  account: (which) => ({
    credential: { material: { accessToken: `token-${which}` }, expiresAt: "never" },
    profile: { subject: domain(which), login: domain(which), email: "owner@example.com" },
    name: domain(which),
  }),
  id: "shopify",
  call: {
    tool: "call",
    args: {
      path: "/admin/api/2026-10/graphql.json",
      method: "POST",
      body: { query: "mutation { x }" },
    },
  },
  connectWith: "connect_service",
  old: [
    {
      saved: {
        name: "system:call_shopify",
        args: { host: domain("first"), path: "/admin/api/2026-10/graphql.json", method: "POST" },
      },
      now: {
        account: domain("first"),
        tool: "call",
        args: { path: "/admin/api/2026-10/graphql.json", method: "POST" },
      },
    },
  ],
  answers: () => Response.json({ data: { shop: { name: "Acme" } } }),
  refusesSignIn: () => Response.json({ errors: "Invalid API key" }, { status: 401 }),
  isFrom: ({ url, headers }, which) =>
    url.host === domain(which) && headers.get("x-shopify-access-token") === `token-${which}`,
};

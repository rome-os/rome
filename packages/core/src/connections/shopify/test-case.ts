import type { ServiceCase } from "../../test/service-cases.js";
import { oauthDescriptor } from "../oauth/test-descriptor.js";

const domain = (which: string) => `${which}.myshopify.com`;

export const shopifyCase: ServiceCase = {
  kind: "shopify",
  descriptor: () => oauthDescriptor("shopify"),
  account: (which) => ({
    credential: { material: { accessToken: `token-${which}` }, expiresAt: "never" },
    account: {
      id: domain(which),
      name: domain(which),
      handle: domain(which),
      email: "owner@example.com",
    },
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
  answers: () => Response.json({ data: { shop: { name: "Acme" } } }),
  refusesSignIn: () => Response.json({ errors: "Invalid API key" }, { status: 401 }),
  isFrom: ({ url, headers }, which) =>
    url.host === domain(which) && headers.get("x-shopify-access-token") === `token-${which}`,
};

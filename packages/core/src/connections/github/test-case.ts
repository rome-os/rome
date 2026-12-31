import type { ServiceCase } from "../../test/service-cases.js";
import { oauthDescriptor } from "../oauth/test-descriptor.js";

const githubCase = (kind: "github" | "github_app"): ServiceCase => ({
  // Without the shell's sign-in, which would ask github.com about a fake token.
  kind,
  descriptor: () => oauthDescriptor(kind),
  account: (which) => ({
    credential: { material: { accessToken: `token-${which}` }, expiresAt: "never" },
    account: { id: `id-${which}`, name: which, handle: which, email: `${which}@example.com` },
    name: which,
  }),
  id: "github",
  call: {
    tool: "call",
    args: { path: "/repos/acme/widgets/issues", method: "POST", body: { title: "x" } },
  },
  connectWith: "connect_service",
  answers: () => Response.json({ number: 1 }, { status: 201 }),
  refusesSignIn: () => Response.json({ message: "Bad credentials" }, { status: 401 }),
  isFrom: ({ url, headers }, which) =>
    url.host === "api.github.com" && headers.get("authorization") === `Bearer token-${which}`,
});

export const GITHUB_CASES = [githubCase("github"), githubCase("github_app")];

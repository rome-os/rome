import type { ServiceCase } from "../../test/connector-services.js";
import { oauthDescriptor } from "../oauth/test-descriptor.js";

const user = { path: "/user", method: "GET" };

const githubCase = (kind: "github" | "github_app"): ServiceCase => ({
  // Without the shell's sign-in, which would ask github.com about a fake token.
  descriptor: () => ({ ...oauthDescriptor(kind), custody: undefined }),
  account: (which) => ({
    credential: { material: { accessToken: `token-${which}` }, expiresAt: "never" },
    profile: { subject: `id-${which}`, login: which, email: `${which}@example.com` },
    accountId: `id-${which}`,
    name: which,
  }),
  secondPrefix: "github-second",
  call: {
    tool: "call",
    args: { path: "/repos/acme/widgets/issues", method: "POST", body: { title: "x" } },
  },
  connectWith: "connect_service",
  old: [{ saved: { name: "system:call_github", args: user }, now: { tool: "call", args: user } }],
  answers: () => Response.json({ number: 1 }, { status: 201 }),
  refusesSignIn: () => Response.json({ message: "Bad credentials" }, { status: 401 }),
  isFrom: ({ url, headers }, which) =>
    url.host === "api.github.com" && headers.get("authorization") === `Bearer token-${which}`,
});

export const GITHUB_CASES = [githubCase("github"), githubCase("github_app")];

# Image agent tools

Core's package manifest and pnpm lockfile own Codex and the Claude Agent SDK.
Both production and dev images link Codex to Core's package entrypoint.
The dev link becomes available after the workspace dependency install.
This npm manifest and lockfile own the standalone Claude Code command.

Claude Code and the Agent SDK have independent version numbers, but the SDK
bundles one Claude Code and names it in its manifest as `claudeCodeVersion`.
`pnpm lint:agent-tools` fails when this manifest pins a different Claude Code,
so the image's `claude /login` and the SDK's turns run the same CLI. Both
images install Claude Code with npm ci. Production executes both global
commands at build time; dev uses Codex from its populated workspace.

Dependabot checks these three packages daily and opens pull requests. Its
`claude-code` group bumps the SDK and Claude Code in one pull request. A person
reviews and merges each update. No workflow enables auto-merge, uses a personal
token, or writes changes from a pull_request_target job.

When either version moves, CI runs the real Claude sign-in
(`pnpm --filter @rome/core test:claude-login`): it reaches Anthropic and fails
when Rome cannot read the sign-in link the bundled Claude Code prints.

Before merging an update, run the relevant adapter and bundled-binary tests.
Build the agent-tools image stage for amd64 and arm64 and check the CLI version.
A listed model does not prove account entitlement or a successful model turn.

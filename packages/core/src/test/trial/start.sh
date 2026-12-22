#!/usr/bin/env bash
# Runs the trial: this Rome, with stand-ins for Google, Telegram, Rome Cloud and
# the model. It keeps everything in a folder of its own and touches no real
# account. From the repository root, once `pnpm install`, `pnpm build:apps` and
# `pnpm --filter rome-web build` have run:
#   packages/core/src/test/trial/start.sh
# Then open http://localhost:4600. The MCP server to add is
# http://127.0.0.1:4701/mcp, and any bot token works for Telegram, such as 777:x.
# What happens outside is made to happen with:
#   curl localhost:4700/control/mail -H 'content-type: application/json' \
#     -d '{"mailbox":"work","from":"Lena <lena@acme.example>","subject":"Sign today","body":"By five."}'
#   curl localhost:4700/control/telegram -H 'content-type: application/json' -d '{"text":"Are you there?"}'
#   curl localhost:4700/control/state   # what each mailbox and the bot sent
set -euo pipefail
cd "$(dirname "$0")/../../.."
home="${TRIAL_HOME:-/tmp/rome-trial}"
web="${TRIAL_WEB_PORT:-4600}"
world="${TRIAL_PORT:-4700}"
mkdir -p "$home/projects"
trap 'kill 0' EXIT
TRIAL_PORT="$world" TRIAL_LOG="${TRIAL_LOG:-}" node --import tsx src/test/trial/world.ts &
# A clean environment, so no credential of the shell reaches this Rome.
passed=()
for name in HTTPS_PROXY HTTP_PROXY NO_PROXY NODE_EXTRA_CA_CERTS SSL_CERT_FILE; do
  if [ -n "${!name:-}" ]; then passed+=("$name=${!name}"); fi
done
env -i ${passed[@]+"${passed[@]}"} PATH="$PATH" HOME="$home" SHELL=/bin/bash LANG="${LANG:-C.UTF-8}" \
  NODE_ENV=development NODE_NO_WARNINGS=1 \
  ROME_PROFILE=trial ROME_PROJECTS_ROOT="$home/projects" \
  ROME_JWT_SECRET=trial-only-not-a-secret-0123456789abcdef \
  WEB_PORT="$web" INTERNAL_API_PORT="$web" INTERNAL_API_WEB_ROOT="$PWD/../web/dist" \
  PANTHEON_BASE_ORIGIN="http://localhost:$world" PANTHEON_INSTANCE_ORIGIN="http://localhost:$web" \
  ROME_INSTANCE_TOKEN=romeinst_trial FEATURE_GATE_ROME_CLOUD_AUTH=off \
  GOOGLE_GATEWAY_URL="http://localhost:$world" SHOW_GOOGLE_OAUTH=1 \
  ANTHROPIC_API_KEY=trial ANTHROPIC_BASE_URL="http://localhost:$world" \
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 TRIAL_WORLD="http://localhost:$world" \
  node --import tsx --import ./src/test/trial/reroute.mjs src/index.ts &
wait

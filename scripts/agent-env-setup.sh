#!/usr/bin/env bash
# Set up the Node.js and pnpm toolchain from package.json and install workspace
# dependencies. Cloud agent VMs run this on boot through .agents/environment.json.
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$repo_root"

nvm_dir="${NVM_DIR:-/opt/nvm}"
if [ -s "$nvm_dir/nvm.sh" ]; then
  export NVM_DIR="$nvm_dir"
  # shellcheck source=/dev/null
  . "$nvm_dir/nvm.sh"
  if ! nvm which 24 >/dev/null 2>&1; then
    nvm install 24
  fi
  nvm use 24 >/dev/null
  nvm alias default 24 >/dev/null

  node24_dir="$(dirname "$(dirname "$(nvm which 24)")")"
  ln -sfn "$node24_dir" "$nvm_dir/current"
  export PATH="$nvm_dir/current/bin:$PATH"
  hash -r

  # Agent command runners source ~/.bashrc via BASH_ENV in non-interactive shells,
  # where stock ~/.bashrc returns early. Prepending keeps that guard intact while
  # putting Node 24 on PATH for every shell.
  bashrc="$HOME/.bashrc"
  path_line="export PATH=\"${nvm_dir}/current/bin:\$PATH\""
  if [ ! -f "$bashrc" ]; then
    printf '%s\n' "$path_line" >"$bashrc"
  elif ! grep -qxF "$path_line" "$bashrc"; then
    tmp_bashrc="$(mktemp)"
    {
      printf '%s\n' "$path_line"
      cat "$bashrc"
    } >"$tmp_bashrc"
    cat "$tmp_bashrc" >"$bashrc"
    rm -f "$tmp_bashrc"
  fi
fi

pnpm_spec="$(node -p 'JSON.parse(require("node:fs").readFileSync("package.json", "utf8")).packageManager ?? ""')"
pnpm_spec="${pnpm_spec%%+*}"
case "$pnpm_spec" in
  pnpm@?*)
    pnpm_version="${pnpm_spec#pnpm@}"
    ;;
  *)
    echo "agent-env-setup: expected packageManager \"pnpm@<version>\" in package.json, got \"$pnpm_spec\"" >&2
    exit 1
    ;;
esac

if ! command -v pnpm >/dev/null 2>&1 ||
  [ "$(npm_config_manage_package_manager_versions=false pnpm -v 2>/dev/null || true)" != "$pnpm_version" ]; then
  npm install -g "$pnpm_spec"
fi

pnpm install --frozen-lockfile

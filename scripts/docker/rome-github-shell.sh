# shellcheck shell=bash  # sourced into the in-container rome shell, no shebang
ROME_GITHUB_TOKEN_FILE="${ROME_GITHUB_TOKEN_FILE:-/run/rome/github-oauth-token}"

# The token a command runs with: the default account's, unless GH_TOKEN holds the
# token of another account of this Rome. While there are others, a GH_TOKEN of
# nobody here may be one that was renewed or withdrawn since, so nothing runs as
# the default account then. Without others it is overwritten.
# Runs in a subshell, so the caller's own glob settings stay as they are.
__rome_github_token() (
  others="$ROME_GITHUB_TOKEN_FILE.others"
  if [ -n "${GH_TOKEN:-}" ] && [ -d "$others" ]; then
    set +f
    shopt -u failglob
    for file in "$ROME_GITHUB_TOKEN_FILE" "$others"/*; do
      [ -r "$file" ] || continue
      if [ "$(tr -d '\r\n' <"$file")" = "$GH_TOKEN" ]; then
        printf %s "$GH_TOKEN"
        exit
      fi
    done
    echo "GH_TOKEN is not the current token of a GitHub account connected to Rome. Read the account's token file again, or unset GH_TOKEN to use the default account." >&2
    exit 1
  fi
  if [ -r "$ROME_GITHUB_TOKEN_FILE" ]; then
    tr -d '\r\n' <"$ROME_GITHUB_TOKEN_FILE"
  fi
)

gh() {
  local token
  token="$(__rome_github_token)" || return
  GH_TOKEN="$token" \
    GH_PROMPT_DISABLED=1 \
    command gh "$@"
}

git() {
  local token
  token="$(__rome_github_token)" || return
  GH_TOKEN="$token" \
    GH_PROMPT_DISABLED=1 \
    GIT_CONFIG_COUNT=4 \
    GIT_CONFIG_KEY_0=credential.https://github.com.helper \
    GIT_CONFIG_VALUE_0='' \
    GIT_CONFIG_KEY_1=credential.https://github.com.helper \
    GIT_CONFIG_VALUE_1='!gh auth git-credential' \
    GIT_CONFIG_KEY_2=url.https://github.com/.insteadOf \
    GIT_CONFIG_VALUE_2=git@github.com: \
    GIT_CONFIG_KEY_3=url.https://github.com/.insteadOf \
    GIT_CONFIG_VALUE_3=ssh://git@github.com/ \
    command git "$@"
}

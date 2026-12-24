# shellcheck shell=bash  # sourced into the in-container rome shell, no shebang
ROME_GITHUB_TOKEN_FILE="${ROME_GITHUB_TOKEN_FILE:-/run/rome/github-oauth-token}"

# The token a command runs with: the default account's, unless GH_TOKEN holds the
# token of another account of this Rome. While there are others, a GH_TOKEN of
# nobody here may be one that was renewed since, so nothing runs as the default
# account then. Without others it is overwritten.
__rome_github_token() {
  local file others=
  if [ -n "${GH_TOKEN:-}" ]; then
    for file in "$ROME_GITHUB_TOKEN_FILE" "${ROME_GITHUB_TOKEN_FILE}s"/*; do
      [ -r "$file" ] || continue
      if [ "$(tr -d '\r\n' <"$file")" = "$GH_TOKEN" ]; then
        printf %s "$GH_TOKEN"
        return
      fi
      [ "$file" = "$ROME_GITHUB_TOKEN_FILE" ] || others=1
    done
    if [ -n "$others" ]; then
      echo "GH_TOKEN is not the current token of a GitHub account connected to Rome. Read the account's token file again, or unset GH_TOKEN to use the default account." >&2
      return 1
    fi
  fi
  if [ -r "$ROME_GITHUB_TOKEN_FILE" ]; then
    tr -d '\r\n' <"$ROME_GITHUB_TOKEN_FILE"
  fi
}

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

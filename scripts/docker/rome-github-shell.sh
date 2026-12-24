# shellcheck shell=bash  # sourced into the in-container rome shell, no shebang
ROME_GITHUB_TOKEN_FILE="${ROME_GITHUB_TOKEN_FILE:-/run/rome/github-oauth-token}"

# The token a command runs with: the default account's, unless GH_TOKEN holds the
# token of another account of this Rome. Any other GH_TOKEN is overwritten.
__rome_github_token() {
  local file
  if [ -n "${GH_TOKEN:-}" ]; then
    for file in "$ROME_GITHUB_TOKEN_FILE"-*; do
      if [ -r "$file" ] && [ "$(tr -d '\r\n' <"$file")" = "$GH_TOKEN" ]; then
        printf %s "$GH_TOKEN"
        return
      fi
    done
  fi
  if [ -r "$ROME_GITHUB_TOKEN_FILE" ]; then
    tr -d '\r\n' <"$ROME_GITHUB_TOKEN_FILE"
  fi
}

gh() {
  GH_TOKEN="$(__rome_github_token)" \
  GH_PROMPT_DISABLED=1 \
    command gh "$@"
}

git() {
  GH_TOKEN="$(__rome_github_token)" \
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

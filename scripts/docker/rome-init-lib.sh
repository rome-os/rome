# shellcheck shell=bash
# Account helpers that rome-init.sh and rome-init-tools.sh source. Both run as
# root.

ROME_DOCKER_USER_MODE="${ROME_DOCKER_USER_MODE:-multi}"
ROME_SINGLE_UID_MODE=0
if [ "$ROME_DOCKER_USER_MODE" = "root" ] || ! gosu rome true >/dev/null 2>&1; then
  ROME_SINGLE_UID_MODE=1
  if [ "$ROME_DOCKER_USER_MODE" != "root" ]; then
    echo "Using single-UID Docker mode: gosu cannot switch users in this container."
  fi
fi

safe_chown() {
  if [ "$ROME_SINGLE_UID_MODE" = "1" ]; then
    return 0
  fi
  chown "$@"
}

run_as_account() {
  local username="$1"
  local home_dir="$2"
  shift 2

  if [ "$ROME_SINGLE_UID_MODE" = "1" ]; then
    HOME="$home_dir" USER="$username" LOGNAME="$username" "$@"
    return
  fi

  gosu "$username" env HOME="$home_dir" USER="$username" LOGNAME="$username" "$@"
}

run_as_rome() {
  run_as_account rome /home/rome "$@"
}

run_as_user() {
  run_as_account user /home/user "$@"
}

# Hands the services a private ROME_JWT_SECRET through the s6 environment
# directory $2, kept in $1 and created there on first use. Rome signs guardian
# and visitor sessions with it. $1 sits in a directory the rome account owns,
# so the file work runs as rome: as root it would follow a symlink rome
# planted there. Exits when $1 holds anything but a 64-character hex secret.
provision_login_secret() {
  local secret_file="$1"
  local env_dir="$2"
  local secret=""

  run_as_rome sh -c '
    umask 077
    [ -s "$1" ] || od -An -tx1 -N32 /dev/urandom | tr -d " \n" >"$1"
  ' sh "$secret_file"
  secret="$(run_as_rome cat "$secret_file")"
  if ! [[ "$secret" =~ ^[0-9a-f]{64}$ ]]; then
    echo "Error: $secret_file is not a 64-character hex secret." >&2
    exit 1
  fi
  # s6 may already hold an empty, world-readable entry for an empty deployment
  # value, and a redirect keeps an existing file's mode.
  rm -f "$env_dir/ROME_JWT_SECRET"
  (
    umask 077
    printf '%s' "$secret" >"$env_dir/ROME_JWT_SECRET"
  )
}

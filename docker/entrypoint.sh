#!/bin/sh
# Mediarr container entrypoint: linuxserver-style PUID/PGID/UMASK/TZ contract.
# Runs as root only long enough to fix /config ownership, then drops privileges.
set -eu

PUID="${PUID:-1000}"
PGID="${PGID:-1000}"
UMASK="${UMASK:-022}"

umask "$UMASK"

if [ "$(id -u)" = "0" ]; then
  # align the runtime user with the requested ids (ids may already exist in the base image)
  if ! getent group "$PGID" >/dev/null 2>&1; then
    groupadd -g "$PGID" mediarr
  fi
  if ! getent passwd "$PUID" >/dev/null 2>&1; then
    useradd -u "$PUID" -g "$PGID" -M -s /usr/sbin/nologin mediarr
  fi
  mkdir -p /config
  # /config holds the database + secret key: owned by the runtime user, private by default
  chown -R "$PUID:$PGID" /config 2>/dev/null || true
  chmod 700 /config 2>/dev/null || true
  if [ -n "${MEDIARR_SUPPLEMENTARY_GIDS:-}" ]; then
    case "$MEDIARR_SUPPLEMENTARY_GIDS" in
      *[!0-9,]*|,*|*,|*,,*) echo "Invalid supplementary group IDs" >&2; exit 1 ;;
    esac
    exec setpriv --reuid "$PUID" --regid "$PGID" --groups "$MEDIARR_SUPPLEMENTARY_GIDS" "$@"
  fi
  exec setpriv --reuid "$PUID" --regid "$PGID" --init-groups "$@"
fi

exec "$@"

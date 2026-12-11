#!/usr/bin/env bash
# Install the repository package manager from an immutable, independently verified artifact.
set -euo pipefail

readonly PNPM_VERSION="10.33.0"
readonly PNPM_URL="https://registry.npmjs.org/pnpm/-/pnpm-${PNPM_VERSION}.tgz"
readonly PNPM_SHA512="10568bb4a6afb58c9eb3630da90cc9516417abebd3fabbe6739f0ae795728da1491e9db5a544c76ad8eb7570f5c4bb3d6c637b2cb41bfdcdb47fa823c8649319"
readonly PNPM_ARCHIVE="${PWD}/.mediarr-pnpm-${PNPM_VERSION}.tgz"
trap 'rm -f "${PNPM_ARCHIVE}"' EXIT

curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 \
  "${PNPM_URL}" --output "${PNPM_ARCHIVE}"
echo "${PNPM_SHA512}  ${PNPM_ARCHIVE}" | sha512sum --check --strict -
# Native npm on Windows does not understand MSYS' /tmp path; translate only at this process edge.
npm_archive="${PNPM_ARCHIVE}"
if command -v cygpath >/dev/null 2>&1; then
  npm_archive="$(cygpath -w "${PNPM_ARCHIVE}")"
elif [[ "${PNPM_ARCHIVE}" =~ ^/mnt/([a-zA-Z])/(.*)$ ]]; then
  npm_archive="${BASH_REMATCH[1]^}:/${BASH_REMATCH[2]}"
fi
if command -v npm >/dev/null 2>&1; then
  npm install --global --ignore-scripts "${npm_archive}"
else
  # Minimal Linux images copy the verified Node binary without shipping npm. The pnpm
  # tarball is self-contained; extract only after the same strict SHA-512 verification.
  [[ "$(uname -s)" == Linux ]] || { echo 'npm is required outside Linux' >&2; exit 1; }
  pnpm_root="/opt/mediarr-pnpm-${PNPM_VERSION}"
  test ! -e "$pnpm_root" || { echo 'pnpm payload already exists' >&2; exit 1; }
  mkdir -p "$pnpm_root"
  tar -xzf "$PNPM_ARCHIVE" -C "$pnpm_root" --no-same-owner --no-same-permissions
  test -f "$pnpm_root/package/bin/pnpm.cjs"
  ln -s "$pnpm_root/package/bin/pnpm.cjs" /usr/local/bin/pnpm
  ln -s "$pnpm_root/package/bin/pnpx.cjs" /usr/local/bin/pnpx
fi
if [[ "${PNPM_ARCHIVE}" =~ ^/mnt/[a-zA-Z]/ ]]; then
  cmd.exe /d /c pnpm.cmd --version | tr -d '\r' | grep -Fx "${PNPM_VERSION}"
else
  pnpm --version | grep -Fx "${PNPM_VERSION}"
fi

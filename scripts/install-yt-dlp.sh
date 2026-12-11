#!/usr/bin/env bash
# Official architecture-independent Unix zipimport release, including its bundled EJS solver.
set -euo pipefail
YTDLP_VERSION="2026.08.19"
YTDLP_URL="https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}/yt-dlp"
YTDLP_SHA256="1fa6733c37ea6fb51c99ad8fe785e7b7e5f3246c9b980230329d4fb72ed8d4d6"
install -d -m 0755 /opt/mediarr-extractor
curl --fail --location --proto '=https' --tlsv1.2 --retry 3 --connect-timeout 20 --max-time 180 \
  "$YTDLP_URL" -o /opt/mediarr-extractor/yt-dlp
printf '%s  %s\n' "$YTDLP_SHA256" /opt/mediarr-extractor/yt-dlp | sha256sum --check --strict
chmod 0444 /opt/mediarr-extractor/yt-dlp
test "$(python3 /opt/mediarr-extractor/yt-dlp --version)" = "$YTDLP_VERSION"

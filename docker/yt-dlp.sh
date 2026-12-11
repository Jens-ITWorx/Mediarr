#!/bin/sh
# Use the image's pinned solver/runtime; do not load host configuration or fetch executable code.
exec python3 /opt/mediarr-extractor/yt-dlp --ignore-config --js-runtimes node --no-remote-components "$@"

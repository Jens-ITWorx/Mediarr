#!/bin/sh
# Preserve the reviewed Xiph CLI and its file descriptors; never use the system FLAC ABI.
set -eu
case "${0##*/}" in
  flac) tool=flac ;;
  metaflac) tool=metaflac ;;
  *) echo 'Unsupported reviewed FLAC entry point' >&2; exit 64 ;;
esac
LD_LIBRARY_PATH=/opt/mediarr-flac/lib
export LD_LIBRARY_PATH
exec "/opt/mediarr-flac/usr/bin/$tool" "$@"

#!/usr/bin/env bash
# Private, immutable Debian payload: no dpkg installation or foreign dependency resolution.
set -euo pipefail
readonly VERSION='1.4.2+ds-2'
readonly BASE_URL='https://snapshot.debian.org/archive/debian/20260831T000000Z/pool/main/f/flac'
readonly DEST='/opt/mediarr-flac'
readonly ARCH="$(dpkg --print-architecture)"
case "$ARCH" in
  amd64)
    FLAC_SHA='ac4925d4000028fc2a318a2ba68fcc18b035f3249957c7519919f375b07b09ea'
    LIB_SHA='4d8431c274eef13ec9ee2c0bf988c34b4342367dec053b7f69a432525be5b1fe'
    TRIPLET='x86_64-linux-gnu'
    ;;
  arm64)
    FLAC_SHA='28ab77dffc21e42c68d1076958ee70e3760a7aa75e87d975dca4422f05d39f5c'
    LIB_SHA='338f78e2a140ed4ffca36d4240a7fc6f7867999bea000762a0c1b3924245a868'
    TRIPLET='aarch64-linux-gnu'
    ;;
  *) echo 'Unsupported reviewed FLAC architecture' >&2; exit 64 ;;
esac
readonly FLAC_SHA LIB_SHA TRIPLET
test ! -e "$DEST" && test ! -L "$DEST" || { echo 'Reviewed FLAC destination already exists' >&2; exit 1; }
readonly WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
for name in flac libflac12; do
  archive="$WORK/$name.deb"
  url="$BASE_URL/${name}_${VERSION}_${ARCH}.deb"
  if [[ "$name" == flac ]]; then expected="$FLAC_SHA"; else expected="$LIB_SHA"; fi
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    --tlsv1.2 --retry 2 --connect-timeout 20 --max-time 180 "$url" --output "$archive"
  printf '%s  %s\n' "$expected" "$archive" | sha256sum --check --strict -
  test "$(dpkg-deb --field "$archive" Package)" = "$name"
  test "$(dpkg-deb --field "$archive" Version)" = "$VERSION"
  test "$(dpkg-deb --field "$archive" Architecture)" = "$ARCH"
  source="$(dpkg-deb --field "$archive" Source)"
  test "${source:-$name}" = flac
done
# Validate BOTH archives before extracting either one. The stage is never visible as installed.
mkdir "$WORK/payload"
dpkg-deb --extract "$WORK/flac.deb" "$WORK/payload"
dpkg-deb --extract "$WORK/libflac12.deb" "$WORK/payload"
test -f "$WORK/payload/usr/bin/flac"
test -f "$WORK/payload/usr/bin/metaflac"
test -f "$WORK/payload/usr/lib/$TRIPLET/libFLAC.so.12.0.0"
test -f "$WORK/payload/usr/share/doc/flac/copyright"
test -f "$WORK/payload/usr/share/doc/libflac12/copyright"
ln -s "usr/lib/$TRIPLET" "$WORK/payload/lib"
python3 - "$WORK/payload" "$ARCH" "$VERSION" "$BASE_URL" "$FLAC_SHA" "$LIB_SHA" "$TRIPLET" <<'PY'
import hashlib
import json
import pathlib
import sys

root, arch, version, base, flac_sha, lib_sha, triplet = sys.argv[1:]
root = pathlib.Path(root)

def witness(relative):
    return {"path": relative, "sha256": hashlib.sha256((root / relative).read_bytes()).hexdigest()}

manifest = {
    "schemaVersion": 1,
    "version": "1.4.2",
    "architecture": arch,
    "sourcePackage": {
        "name": "flac",
        "version": version,
        "files": [
            {"url": base + "/flac_1.4.2+ds-2.dsc", "sha256": "2f855e77c68e3e9818b47553bb4f33918fb558fe9cf58b30a089a99f811d3beb"},
            {"url": base + "/flac_1.4.2+ds.orig.tar.xz", "sha256": "47274ac8fcb1f0e6caa91d29f943925d7a40c0a3f6357c3275773bdb1ee46638"},
            {"url": base + "/flac_1.4.2+ds-2.debian.tar.xz", "sha256": "8e3132e8e4a6e459c5a360c8a7e85c2aa6e2a0612687ef124ff65bcae82e90d8"},
        ],
    },
    "packages": [
        {"name": name, "version": version, "architecture": arch,
         "url": f"{base}/{name}_{version}_{arch}.deb", "sha256": sha}
        for name, sha in [("flac", flac_sha), ("libflac12", lib_sha)]
    ],
    "binaries": {name: witness(f"usr/bin/{name}") for name in ["flac", "metaflac"]},
    "library": witness(f"usr/lib/{triplet}/libFLAC.so.12.0.0"),
}
(root / "provenance.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
PY
chmod -R a-w "$WORK/payload"
install -d -m 0755 /opt
mv -- "$WORK/payload" "$DEST"
test "$(LD_LIBRARY_PATH="$DEST/lib" "$DEST/usr/bin/flac" --version)" = 'flac 1.4.2'
test "$(LD_LIBRARY_PATH="$DEST/lib" "$DEST/usr/bin/metaflac" --version)" = 'metaflac 1.4.2'

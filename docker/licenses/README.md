# Container media tools

The Unix zipimport release of yt-dlp 2026.08.19 is pinned and SHA-256 verified by
`scripts/install-yt-dlp.sh`. It contains yt-dlp/yt-dlp-ejs (Unlicense), Meriyah (ISC) and Astring (MIT).
The adjacent notices come from the same upstream release. This is not the PyInstaller distribution.

FFmpeg/ffprobe come from Ubuntu Noble's signed 20261212T000000Z snapshot, package
`ffmpeg=7:6.1.1-3ubuntu5`. Ubuntu package notices remain in `/usr/share/doc`; the installed system
binary/source inventories are `/app/runtime-packages.tsv` and `/app/runtime-sources.tsv`.
Corresponding Ubuntu sources are available from the same snapshot (`deb-src` entries matching the
Dockerfile's main/updates/security sources). Native addons are rebuilt on this same Ubuntu base.
Node24.22.3 and matching build headers come from the SHA-pinned official Node distribution image;
its bundled license/notices are retained in `/usr/share/doc/mediarr-node/LICENSE`.

The FFmpeg build and some of its linked components use compatible copyleft licenses.
This is a scoped, maintainer-approved exception to ADR 0006 (2026-09-08). The permissive npm dependency gate is separate from this
system-package review and must not be presented as covering the entire container. Before public
distribution, include corresponding source for the actual distributed binaries, preserve all
notices, and complete the owner-controlled publication checks. Upstream source links alone do not
replace the distributor's corresponding-source release artifacts.

Tesseract OCR 5.3.4 (`tesseract-ocr=5.3.4-1build5`, Apache-2.0) and its trained language data for eng, osd,
nld, deu, fra and spa (`tesseract-ocr-*=1:4.1.0-2`, Apache-2.0) come from the same signed Ubuntu
snapshot (owner decision 2026-10-28, Decision Log). They are used only to convert Blu-ray PGS
subtitles to text on request. Their dynamically linked Ubuntu libraries (Leptonica BSD-2-Clause;
cairo, pango and GLib under LGPL/MPL) keep their notices in `/usr/share/doc` and are covered by the same
system-package review and inventory files as FFmpeg; the npm permissive-license gate is unchanged.

`bsdtar` from `libarchive-tools=3.7.2-2ubuntu0.9` (libarchive, BSD-2-Clause) comes from the same signed Ubuntu
snapshot. It opens RAR and 7z downloads and `.cbr` comics. libarchive reads the RAR formats with its own
BSD-licensed code; no RARLAB or unRAR source or binary is distributed. It cannot read RAR archives with
solid compression: Mediarr refuses those and leaves the download for review, unless the operator
configures an own 7-Zip through `MEDIARR_7Z_PATH`.

Upstream evidence:

Xiph `flac`/`metaflac`1.4.2 retain the exact reviewed Debian `flac`/`libflac12=1.4.2+ds-2`
payload from snapshot20260831T000000Z. They are extracted privately under `/opt/mediarr-flac`,
never installed into Ubuntu's package database or substituted for its system libraries.
Both archive hashes, names, architecture and versions are checked before extraction; wrappers
select only the private library and preserve the native process/file descriptors.
The owner approved this scoped GPL-2.0-or-later command-line-tool exception on2026-10-11
(Decision Log). Xiph's codec libraries use BSD terms. Debian's `/usr/share/doc/flac/copyright` and
`/usr/share/common-licenses/GPL-2` are retained. `/opt/mediarr-flac/provenance.json` binds both
Debian archives, extracted binaries/library and corresponding source archives to exact versions,
architecture, canonical URLs and SHA-256 values. Runtime acceptance verifies these bytes and wrappers.
The private payload is additional to the system-package inventory, not falsely reported as an
installed Ubuntu package. Public distribution must include the corresponding source artifacts, not only
these links. The production npm permissive-license gate remains unchanged.

- https://packages.debian.org/bookworm/flac
- https://packages.debian.org/source/bookworm/flac
- https://snapshot.debian.org/package/flac/1.4.2%2Bds-2/
- https://www.xiph.org/flac/license.html

- https://github.com/yt-dlp/yt-dlp/tree/2026.08.19
- https://github.com/yt-dlp/yt-dlp/wiki/EJS
- https://snapshot.ubuntu.com/
- https://ffmpeg.org/legal.html

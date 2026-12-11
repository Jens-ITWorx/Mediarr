# Naming, Organization, Sidecars and Media Truth

## Naming is a domain service

Create one naming engine with domain-specific token providers. Templates compile to a typed plan; import code consumes the plan rather than constructing names itself.

## Core requirements

- file and folder templates;
- token validation/autocomplete/help;
- preview against real/synthetic media;
- dry-run bulk organize/rename;
- deterministic output for the same inputs/profile version;
- edition/version/quality/custom-format/media-info tokens;
- original-name tokens;
- per-domain hierarchy tokens;
- Unicode normalization policy;
- illegal character replacement;
- colon replacement policy;
- trailing dot/space and reserved-name handling;
- deterministic path-length truncation;
- case-fold collision detection;
- no path traversal from metadata/release titles.

## Domain token families

### Series/anime
Series title, year, IDs, season, episode, absolute number, air date, episode title, multi-episode style, specials, release group, quality/media info.

### Movies
Title, year, edition, provider IDs, collection, quality/media info, release group.

### Music
Artist, album, edition, year, disc, track, recording title, release/recording IDs, codec/bitrate/lossless.

### Books/audiobooks
Author, series, work, edition, language, ISBN/provider ID, format, narrator, part/chapter.

### Comics/manga
Series, volume, issue/chapter, arc, edition, year, language.

### ROMs/games
Platform, title, region, revision/version, disc, language.

## Sidecar / extra asset model

Represent companion files as typed `MediaAsset` records rather than anonymous leftovers.

Examples:
- subtitle;
- NFO/metadata sidecar;
- poster/fanart;
- cue;
- chapter file;
- playlist;
- trailer/featurette/sample;
- comic metadata;
- checksum/log.

Policies define which assets are imported, renamed, preserved, regenerated or ignored. Unknown files are preserved or surfaced for review according to policy; never silently delete them.

## File date and ownership policies

Support optional:
- preserve source timestamps;
- set date to media release/air date where desired;
- chmod mode;
- chown group/user where permitted;
- UMASK-aware defaults.

Preview effective permissions before bulk organization where practical.

## Media Truth engine

Release names are claims; files are evidence.

Central analysis jobs collect actual technical facts using ffprobe/MediaInfo-class tooling:
- container;
- duration;
- video resolution/codec/profile;
- HDR/Dolby Vision attributes;
- audio codec/channels/languages;
- subtitle streams/languages/flags;
- bitrate/sample rate/bit depth where relevant;
- corruption/readability probes;
- embedded tags and chapters where relevant.

Compare actual facts to ReleaseDecision/expected quality and flag material mismatch without immediately deleting anything.

## Music fingerprints

For music, keep an optional fingerprint capability (e.g. Chromaprint/AcoustID-compatible workflows) behind a provider adapter. Use it for ambiguous track identification, deduplication or verification where useful; never make an external fingerprint service mandatory.

## Analysis budget

Media inspection is I/O-heavy. Schedule with:
- low-priority queues;
- per-storage concurrency;
- pause during configured busy windows;
- incremental reanalysis based on file identity/mtime/size;
- mandatory targeted reanalysis after Tdarr or other known mutations.

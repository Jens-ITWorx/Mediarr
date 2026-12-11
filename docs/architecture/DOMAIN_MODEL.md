# Capability-Driven Media Domain Model

AoNarr's three shapes are insufficient. Mediarr uses shared capabilities plus domain-specific aggregates.

## Shared primitives

- `MediaIdentity` — stable internal UUID and external aliases;
- `ExternalIdentifier` — provider/key/value + confidence/source;
- `MonitorPolicy` — what future/missing children should be acquired;
- `ReleaseIntent` — target entity/granularity expected from a release;
- `FileAsset` — one physical/logical file inventory record;
- `Edition` — a distinct release/edition/format when the domain needs it;
- `TechnicalMediaInfo` — normalized ffprobe/MediaInfo-derived streams;
- `AcquisitionState` — missing/wanted/searching/grabbed/downloading/importing/available/etc.;
- `PolicyBinding` — quality/subtitle/download/storage rules by scope;
- `Tag` and `Collection` — cross-cutting organization.

## Domain aggregates

### Movie
`Movie → MovieEdition → FileAsset`

### Series
`Series → Season → Episode → EpisodeFileMapping → FileAsset`

Support a file mapping to multiple episodes.

### Anime
Use the episodic aggregate plus explicit numbering maps:
`AnimeSeries → Season/Arc → Episode → NumberingAlias[]`

Absolute/season/scene/provider numbers are mappings, not destructive rewrites of one canonical number.

### Music
`Artist → AlbumGroup/Work → AlbumEdition → Disc → Track → TrackFileMapping → FileAsset`

An album release is not a generic child folder.

### Books
`Author → Work → BookEdition → FormatAsset`

A work can have many editions and formats. Metadata-provider IDs belong to aliases. An ISBN identifies editions, not always the abstract work.

### Audiobook
Use Work/Edition identity with audio parts/chapters and technical audio profile.

### Comics
`ComicSeries → Volume → Issue → IssueEdition/FileAsset`, with special issue types, story-arc membership and collected editions.

### Manga
`MangaSeries → SourceEdition → Volume? → Chapter → ChapterAsset`, retaining source/provider chapter identity and scanlation/release language metadata.

### ROMs
`Platform → Game → GameEdition/Region → ROMSet/FileAsset`, with multi-disc relationships and optional patch/DLC/manual assets.

### Online video
`Source → Creator/Channel → Feed/Playlist? → Video → FileAsset`, with source URL identity and re-acquisition/upgrade semantics.

### Course
`Course → Module → Lesson → LessonAsset`, primarily manual/source-adapter driven.

### Adult (optional)
Use domain-appropriate scene/studio/performer/series identity behind explicit privacy/RBAC boundaries.

## Capability registry

Each domain declares capabilities such as:
- hierarchical monitoring;
- episodic numbering;
- multi-file releases;
- quality dimensions;
- subtitle eligibility;
- calendar events;
- metadata search providers;
- release search strategies;
- naming contexts;
- media-server representation;
- request compatibility.

Avoid `if type === "movie"` scattered across generic infrastructure. Domain handlers implement explicit interfaces where behavior differs.

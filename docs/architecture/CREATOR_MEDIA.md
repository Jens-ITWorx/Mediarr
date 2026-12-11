# Creator / Web Media (YouTube) — Architecture (M28)

Mediarr acquires creator/web media (YouTube first) through the **same reusable foundations** as
Podcasts, Comics and Music — not a YouTube-only monolith. YouTube is the first *provider*; yt-dlp is
the first *extractor implementation* behind a generic seam. There is **no** `if (provider ===
"youtube")` in any core service, and **no** YouTube/channel/playlist scheduler.

Package: `@mediarr/creator`. Migration: `0022_creator_media`.

## Domain model

```
Provider (youtube)
  └─ Creator / Channel        (creators — keyed by stable provider_channel_id)
       └─ Media Item          (creator_media — keyed by (provider, provider_media_id))
            ├─ Membership(s)   (creator_source_memberships — provenance, many-to-one)
            ├─ Representation   (translated → extractor format selector)
            ├─ File            (file_assets, via the File Operation Journal)
            └─ Extraction Snapshot (creator_extraction_snapshots — immutable evidence)
```

- **Stable provider identity.** A creator is keyed on `provider_channel_id`; a media item on
  `(provider, provider_media_id)`. Handles / vanity URLs / display names are **aliases and
  evidence** on the identity graph, never the canonical key. A creator that changes handle keeps the
  **same** Mediarr identity (`identity.ts` resolves URL shape → type + embedded stable id; a
  handle/vanity URL is resolved to a channel id during discovery, it is never itself the identity).
- **One canonical identity across overlapping sources.** The same video discovered through a channel
  and N playlists resolves to **one** `creator_media` row with **N** memberships — never downloaded
  N times. (`repository.ts` upsert dedupes on `(provider, provider_media_id)`.)

## Reuse of the ONE MonitorEngine (M26) — no per-domain scheduler

`CreatorDiscoveryProvider` (`monitor.ts`) implements the generic `MonitorProvider` (kinds
`youtube-channel`, `youtube-playlist`, `creator`) and delegates listing to the `ExtractorProvider`.
A channel or playlist is just another `monitorable_source`; `monitor.tick` owns the durable cursor,
monitoring modes, dedupe ledger, uniform filters and backfill — exactly as for podcasts / comics /
artist feeds. The contract test `apps/server/src/monitor-composition.test.ts` registers Podcast +
Comic-series + Creator providers on **one** `MonitorEngine` and proves all three are discovered by
the same `engine.tick`.

## Effective policy across overlapping memberships (deterministic, explained)

Initial-history policy is **independent** from future monitoring — "subscribe" never means "download
the whole channel". Future modes: `discover / review / auto / auto-filtered / paused`. Initial
history: `future-only / review / newest(N) / since / all / filtered`.

When a media item belongs to multiple sources with different policies, `resolveEffectivePolicy`
(`policy.ts`) is **deterministic, not last-source-wins**: the most-permissive acquire action wins
(`auto-acquire > review > discover > ignore`); ties break by source kind (`manual > playlist >
channel`), then by `sourceId`. It returns `{ action, decidedBySourceId, explanation[] }` — the
**Effective Policy Inspector** (`GET /creator-media/:id` → `effectivePolicy`) explains each source's
contribution. Membership disappearance is **evidence** (marked removed), never a media delete.

## Content kinds from provider evidence

Content kind (`video / short / livestream / vod / premiere / audio / clip / unknown`) is derived from
provider evidence (URL shape `/shorts/`, `live_status`), **never inferred from duration**
(`ytdlp.ts:kindFor`). Reusable source filters cover title/description/duration/date/kind/language/
live and **do not silently guess** unavailable properties (an unknown duration is not excluded).

## Representation → extractor format (product model, not raw format strings)

Mediarr's product model is the **representation** (Archive Master 2160p / Compatibility 1080p H.264
/ Audio Archive), not raw yt-dlp `-f` strings. `format.ts:representationToFormatSelector` is the
single translation point; the resolved selector is persisted in the extraction snapshot. The
extractor's advertised/selected format is **evidence** — **Media Truth** verifies the actual file
afterwards (advertised mp4 that is really webm is caught; a file with no audio/video is rejected).

## Extractor abstraction & yt-dlp adapter

`ExtractorProvider` (`extractor.ts`): `capabilities() / listSource() / probe() / download()`.
`YtDlpExtractor` (`ytdlp.ts`) is the first implementation:

- **Safe process spawn** — arguments are always an **array**, `shell:false`; a hostile title/URL is a
  single argv element and can never inject a shell command. The runner is injectable for tests.
- Staging output template uses the provider id (`%(id)s.%(ext)s`), **never** the untrusted title, so a
  malicious title cannot traverse paths at extraction time. Mediarr names the final file itself
  (sanitized) during the journaled import.
- Capabilities report the runtime **version** (persisted in evidence). Sidecars
  (thumbnail/info-json/subtitles/chapters, SponsorBlock **metadata only** by default) are managed
  `MediaAssets` placed alongside the media; SponsorBlock defaults to **preserve original** (destructive
  cutting would be opt-in and journaled).

### Failure classification (retry only what is transient)

`classifyExtractorError` maps stderr → a stable kind (never a "yt-dlp failed" catch-all):
`temporarily-unavailable / auth-required / deleted / geo-restricted / age-restricted / rate-limited /
po-token-required / extractor-unsupported / extractor-regression / download-interrupted /
media-validation-failed / unknown`. `isTransient` decides retryability; **permanent** failures
(deleted/private) are recorded durably in `creator_media_failures` and **never re-attempted** — the
MonitorEngine does not hammer a gone item forever.

## Auth profiles — anonymous / cookies / PO-token (secrets never leak)

`auth.ts`. Extraction is **anonymous by default**. Two conservative escalations:

- **cookies** — only for genuinely gated content (private/age-restricted/members). A cookies profile
  **fails closed**: without an acknowledged account-restriction risk or a configured file it resolves
  to anonymous. The restriction-risk warning is always surfaced.
- **po-token** — a Proof-of-Origin token fetched at runtime from an **external provider plugin** (mweb);
  Mediarr never stores a static PO token, and models provider health **separately** from cookie
  validity.

Cookie material is wrapped in the shared `Secret` type: it only leaves through `.reveal()` (writing
the on-disk cookies file), and every serialization path (status, snapshot, logs, API read-back)
yields `[REDACTED]`. `redactAuthProfile` exposes only booleans + warnings — never the path or token.

## Shared, journaled acquisition pipeline

`pipeline.ts:CreatorAcquisition.acquire`:

```
skip if permanent failure
 → effective policy (across memberships)
 → representation → format selector
 → resolve auth profile (fails closed to anonymous)
 → extractor.download → STAGING dir (never straight into the library)
 → [ExtractorError → classify → recordFailure(permanent = !transient)]
 → Media Truth (analyzeFile; reject no-audio/video)
 → naming.creator (sanitized final path)
 → planImport (media + validated sidecars) → ImportExecutor → reconcile
 → linkMediaFile + clearFailure
 → recordSnapshot (immutable evidence)
```

There is **no direct yt-dlp move** into the final library. Re-download / quality improvement uses the
general upgrade/policy/job model — no YouTube-specific redownload scheduler.

### Immutable extraction snapshot

`creator_extraction_snapshots` captures per acquisition: provider media id, channel id, playlist ids,
title, published-at, **extractor version**, format candidates, **selected format**, subtitles, assets,
source URL, **policy version**, and the resolved **effective policy** — durable evidence, never
secrets.

## Runtime wiring

`apps/server/src/services/runtime.ts` registers `CreatorDiscoveryProvider(new YtDlpExtractor())` on
the shared `MonitorEngine`; `onAcquire` resolves the accepted item to ONE canonical identity, records
its source membership, and enqueues a durable `creator.acquire` job (idempotency-keyed per media, so
an overlapping video is enqueued once). The `creator.acquire` handler runs the shared pipeline.
Routes (`routes/creators.ts`): `GET /creators`, `POST /creators/subscribe` (channel/handle/playlist),
`GET /creators/:id`, `GET /creator-media/:id` (with the Effective Policy Inspector + snapshots +
failure), `POST /creator-media/:id/acquire`. The extractor is injectable for tests
(`creatorExtractor` runtime option).

## Livestreams, renames, deletions

- Livestream lifecycle (`scheduled/live/ended/vod-processing/vod-available/unavailable`) tracks via
  `live_status`; VOD download is sufficient for core.
- A playlist is a **membership/collection**, not a copy. A video leaving a playlist marks the
  membership removed; it never deletes the downloaded media.
- Creator rename/deletion retains the Mediarr identity + archive and updates health — no orphaning.

## Security posture (acceptance)

- Safe subprocess spawn (arg arrays, `shell:false`) — no shell injection surface.
- Hostile titles / path-traversal via metadata or output templates cannot escape the library
  (id-templated staging + sanitized journaled naming); verified by the pipeline security test.
- Secrets (cookies, PO tokens) never appear in API read-back, logs, or snapshots — `Secret` +
  `redactAuthProfile`, verified by the auth security tests.

## Tests

`@mediarr/creator` (27): identity resolution, effective-policy/overlapping dedupe, extractor
classification + safe spawn + evidence-based content kinds + staged download, repository (both
dialects — dedupe, handle-change identity stability, memberships, effective policy, durable failures,
snapshots), pipeline E2E (staging → Media Truth → journaled import → link + snapshot), permanent-
failure-not-reattempted, path-traversal security, auth profiles + redaction. Server (2):
`monitor-composition` architecture contract; `creator-e2e` overlapping channel + playlist through the
wired runtime → one media, two memberships, one acquire job, deterministic effective policy. Migration
0022 validated on SQLite + PostgreSQL 17.

## Residuals

- Live YouTube extraction requires a real `yt-dlp` binary + network; covered here by fixtures/fakes and
  the injectable extractor. A live smoke test is deferred (external dependency), matching the
  `SLSKD_LIVE` precedent.
- Creator Media UI reuses shared components/Attention primitives; a dedicated surface is incremental.

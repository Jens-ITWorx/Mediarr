# Podcasts (M38)

Podcasts are the canonical **MonitorableSource** domain: a show is a recurring RSS feed, episodes
are its feed items with audio enclosures. `@mediarr/podcasts` **composes** the existing foundations
(MonitorableSource, Identity, Job, Download, Media Truth, Naming, Retention, Journal) with **no
PodcastScheduler and no parallel monitoring infrastructure** — `monitor.tick` drives podcasts
exactly like comic series / YouTube channels / artist feeds.

## Model (identity graph, migration 0021)

- **Show** = `podcast-show` identity + `podcast_shows` (feed_url unique, title/author/image/language,
  monitored, retention_keep_recent, root_folder).
- **Episode** = `podcast-episode` identity + `podcast_episodes`. Idempotent upsert by **(show,
  guid)** — the durable feed id — so re-discovery never duplicates. Carries the enclosure URL/type,
  publish date, duration, season/episode.

The feed itself is the metadata source: the `podcast` capability declares **no external metadata
provider**, so podcasts are fully functional with only the feed.

## Monitoring (composes MonitorProvider / MonitorEngine)

`PodcastMonitorProvider` (kind `podcast`) fetches + parses the RSS feed (`parsePodcastFeed`,
`fast-xml-parser`) and yields episodes as `DiscoveredItem`s (externalId = guid, publishedAt,
metadata = enclosure/duration/season/episode). The **shared** MonitorEngine owns the durable
cursor, monitoring modes, dedupe ledger, uniform filters and acquisition. Subscribing (`POST
/podcasts`) parses the feed, creates the show, and registers a **MonitorableSource** — the ONE
`monitor.tick` loop then discovers episodes (`auto_future` for new-only, `backfill` to catch up
history through the shared backfill).

## Acquisition (composes Download + Media Truth + Naming + Journal + Retention)

The engine's `onAcquire` upserts the accepted feed item into `podcast_episodes` and enqueues a
durable `podcasts.download` job. `PodcastEpisodeImport`:

1. **Download** the enclosure (direct HTTP via the hardened client).
2. **Media Truth**: `analyzeFile` verifies the ACTUAL file is readable audio — a redirect/HTML error
   page (not audio) is rejected, never imported (fail closed).
3. **Naming**: `NamingEngine.podcast` (`{Show}/{Date} - {Title}`), tokens in the shared engine.
4. **Journaled import**: `planImport` + `ImportExecutor` place the file (no podcast-specific mover);
   the episode links to the file asset and clears `wanted`.
5. **Retention**: `applyPodcastRetention` keeps the newest N imported episodes per the show's
   `retention_keep_recent`; older files are pruned through the shared **RecycleBin** (soft delete,
   reversible), never hard-deleted.

## API

`routes/podcasts.ts`: `POST /podcasts` (subscribe), `GET /podcasts`, `GET /podcasts/:id`,
`GET /podcasts/:id/wanted`.

## Tests

`@mediarr/podcasts` (25, repository on both dialects): feed parsing (durations, guids, dates),
monitor discovery + cursor, idempotent upsert, wanted, download→Media-Truth→journaled-import
(fulfilled + non-audio rejected), retention (keep-recent + recycle). `apps/server` podcast E2E:
subscribe → shared MonitorableSource → `monitor.tick` discovers episodes into the identity graph.

## Tracked residual

- **Publishing** (podcast library exposure to a media server) reuses the media-server refresh
  integration once a podcast library root is configured; the media-truth/naming/journal placement
  is done, the media-server "podcast library" publish wiring is a small follow-up.

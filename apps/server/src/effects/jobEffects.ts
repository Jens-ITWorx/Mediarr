import type { EffectClass } from "./capability.js";

/**
 * V3-C1 (Section 1.3) — the effect classification of every registered job handler. The runtime wraps
 * `engine.registerHandler` so EVERY handler is re-authorized against this class at EXECUTION time (a job
 * queued under Normal but executed under Safe/Drain/Paused/DENY_ALL is re-checked). This is central,
 * not per-handler: a handler that forgets to authorize is still gated.
 *
 * The class is the job's ENTRY effect — the minimum capability it needs to do anything. Destructive
 * SUB-steps (upgrade-replace recycle, m4b source cleanup, retention delete) stay internally guarded so
 * e.g. Safe Mode still allows a non-destructive import while withholding the recycle. Under DENY_ALL
 * every non-read class is blocked, so the exact class only differentiates the other modes.
 *
 * `jobeffects-registry.test.ts` asserts this map lists EXACTLY the handlers registered in runtime.ts —
 * adding a new handler without classifying it here fails the build.
 */
export const JOB_EFFECTS: Record<string, EffectClass> = {
  "library.rename": "FILESYSTEM_DESTRUCTIVE",
  "library.rename-resume": "FILESYSTEM_DESTRUCTIVE",
  "library.rename-recover": "DB_MUTATE",
  "library.rename-reconcile": "DB_MUTATE",
  "music.dedup-scan": "READ",
  "music.dedup-execute": "FILESYSTEM_DESTRUCTIVE",
  // progressing existing work (allowed under Paused; blocked under DENY_ALL)
  // D2b: own-bookkeeping pruning; runs under DENY_ALL via the reviewed maintenance allowlist
  "sessions.cleanup": "MAINTENANCE",
  "downloads.poll": "DB_MUTATE",
  // FE025: links approved requests to library items and marks them ready (own bookkeeping)
  "import.grab": "FILESYSTEM_WRITE",
  "books.import-recover": "DB_MUTATE",
  "domain.import-recover": "FILESYSTEM_WRITE",
  "books.organize": "FILESYSTEM_DESTRUCTIVE",
  "books.organize-recover": "DB_MUTATE",
  "music.import-continue": "FILESYSTEM_WRITE",
  // new automatic acquisition (blocked under Paused/Maintenance/Drain/DENY_ALL)
  "soulseek.acquire": "ACQUISITION",
  // FE069 (opt-in): blocklists a stalled release and queues the next search; its client pause is
  // separately authorized as EXTERNAL_MUTATION inside the handler.
  "downloads.stall-replace": "ACQUISITION",
  // FE009: operator rules add a library tag to a new item through the reviewed tag path.
  "automation.new-item-rules": "DB_MUTATE",
  "music.rendition.acquire": "ACQUISITION",
  "music.rendition.desired.acquire": "ACQUISITION",
  "hunt.tick": "ACQUISITION",
  "series.search": "ACQUISITION",
  "series.search-recover": "ACQUISITION",
  "podcasts.download": "ACQUISITION",
  "periodicals.download": "ACQUISITION",
  "periodicals.sweep": "ACQUISITION",
  "creator.acquire": "ACQUISITION",
  "creator.artwork": "ACQUISITION",
  "creator.upgrades": "ACQUISITION",
  "creator.retention": "FILESYSTEM_DESTRUCTIVE",
  "podcasts.upgrades": "ACQUISITION",
  // Probes waiting livestreams and admits creator.acquire for each ended one.
  "creator.live-sweep": "ACQUISITION",
  "monitor.tick": "ACQUISITION",
  "monitor.backfill": "ACQUISITION",
  "rss.sync": "ACQUISITION",
  "acquisition.delays": "ACQUISITION",
  // FE082: queues a fresh acquire.search for grabs held while their client was down
  "acquisition.held-grabs": "ACQUISITION",
  // Queues acquire.search for re-hunts whose backoff has elapsed
  "recovery.rehunt-sweep": "ACQUISITION",
  "notifications.sweep": "EXTERNAL_MUTATION",
  // ST110: outbound read of the operator's release manifest; same class as the manual check route
  "updates.auto-check": "EXTERNAL_MUTATION",
  // Pushes the active bandwidth window's speed limits into download clients.
  "clients.bandwidth": "EXTERNAL_MUTATION",
  // pushes each open seed contract's ratio/seed-time goal into its torrent client (never removes)
  "downloads.seed-handoff": "EXTERNAL_MUTATION",
  "download-clients.speed-mode": "EXTERNAL_MUTATION",
  // FE010: reads media-server live sessions and records the verdict in Mediarr's own settings; the
  // lower limit itself is pushed only by clients.bandwidth above, through EXTERNAL_MUTATION.
  "clients.remote-stream": "EXTERNAL_READ",
  "lists.sync": "EXTERNAL_MUTATION",
  // Only queues lists.sync for lists that are due; same class, so Observe refuses both.
  "lists.sweep": "EXTERNAL_MUTATION",
  "books.acquire": "ACQUISITION",
  // Reaches a governed external provider and then persists provenance. The provider call makes this
  // externally effectful even though Mediarr never mutates the provider itself.
  "books.enrich": "EXTERNAL_MUTATION",
  // Movie/series artwork+overview enrichment (TMDB/TheTVDB). Classified EXTERNAL_READ, not
  // EXTERNAL_MUTATION: it only READS public metadata and caches it in Mediarr's own DB, changing
  // nothing external, so it stays available even in Observe/DENY_ALL where a media manager still
  // needs to show posters. The privacy cost (titles sent to the provider) is the deliberate,
  // operator-accepted trade-off of that choice.
  "library.enrich": "EXTERNAL_READ",
  // OM095 (owner decision 2026-11-11): opt-in public box-art lookup at thumbnails.libretro.com,
  // cached in Mediarr's own metadata like library.enrich; a no-op until the operator enables it.
  "games.libretro-boxart": "EXTERNAL_READ",
  // asks an optional RomM server to rescan the platform folders Mediarr just registered games in
  "romm.scan": "EXTERNAL_MUTATION",
  // FE092: reads the linked Trakt account's watch history into Mediarr's own table (presentation)
  "trakt.watched-sync": "EXTERNAL_READ",
  // FE094: writes the collection to Trakt; an external mutation, so DENY_ALL/Observe refuses it
  "trakt.collection-report": "EXTERNAL_MUTATION",
  // A collection refresh reads public TMDB metadata, but also creates movie identities/aliases and
  // replaces canonical collection membership. Treat it as a DB mutation so DENY_ALL suppresses jobs
  // that were queued before the operator entered Observe.
  "collections.refresh": "DB_MUTATE",
  "collections.acquire-series": "ACQUISITION",
  "music.resolve-tracks": "EXTERNAL_READ",
  "music.catalog-page": "EXTERNAL_READ",
  // Lidarr "monitor new items": the sweep starts catalog scans; adopt adds monitored albums.
  "music.follow-sweep": "EXTERNAL_READ",
  "music.follow-adopt": "DB_MUTATE",
  // Explicit metadata proposals require current write authority; Observe can inspect existing ones.
  "music.metadata-review": "DB_MUTATE",
  "music.add-verify": "DB_MUTATE",
  "music.audio-analyze": "DB_MUTATE",
  // Explicit account/file-bound provider reads and dated local cache only; no playback or media effect.
  "music.play-counts-refresh": "EXTERNAL_READ",
  "comics.creators-index": "READ",
  "media-collections.publish": "EXTERNAL_MUTATION",
  "media-collections.sweep": "EXTERNAL_MUTATION",
  "telegram.configure-webhook": "EXTERNAL_MUTATION",
  "trakt.watchlist-tick": "READ",
  "trakt.watchlist-sweep": "DB_MUTATE",
  "trakt.watchlist-import": "DB_MUTATE",
  "trakt.watchlist-publish": "EXTERNAL_MUTATION",
  "home-assistant.publish": "EXTERNAL_MUTATION",
  "music.playlist-observe": "EXTERNAL_READ",
  "music.playlist-publish": "EXTERNAL_MUTATION",
  "music.playlist-sweep": "EXTERNAL_MUTATION",
  "audiobooks.audio-analyze": "DB_MUTATE",
  "music.title-copy": "FILESYSTEM_WRITE",
  "music.title-copy-recover": "DB_MUTATE",
  "music.title-copy-retire": "DB_MUTATE",
  "series.sync-episodes": "EXTERNAL_READ",
  // Series library import: preview reads and hashes files; apply registers approved files in place
  // (metadata only, no media byte moves). Its registration step re-authorizes workbench.video.register.
  "library.import-series-folder": "DB_MUTATE",
  "series.refresh-sweep": "EXTERNAL_READ",
  // FE007: widens a trial series' monitoring through the reviewed reapply once season 1 was watched
  "series.trial-follow": "DB_MUTATE",
  // The zero-touch backfill sweep only reads the library and enqueues the read-only enrich jobs
  // above; it inherits the same read-only-external, all-modes classification.
  "library.enrich-sweep": "EXTERNAL_READ",
  // OM063: one cover pass over comic series without artwork. Like books.enrich it reaches a governed
  // provider and the comics enrichment also updates series rows, so it is blocked under DENY_ALL.
  "comics.artwork-sweep": "EXTERNAL_MUTATION",
  // P0C library file reconciliation: READS the donor's file inventory over its API and READS the
  // filesystem (stat only), then records the observed file truth in Mediarr's own DB. Like
  // library.enrich it changes nothing external and never touches a file, so it stays available in
  // Observe/DENY_ALL — where an operator must be able to prove Mediarr sees the same files as the
  // donors before any cutover. Preview mode persists only the report.
  "library.reconcile-donor-files": "EXTERNAL_READ",
  // Owner decision 2026-12-16: the kept-source sync reads opted-in donors and repeats only the
  // reviewed configuration import, whose recovery snapshot (migration.arr.backup) and apply
  // (migration.arr.apply) are authorized inside the handler exactly like the Migration Center route.
  "migration.source-sync": "EXTERNAL_READ",
  // Registered-root file inspection and internal identity links only; no source writes or acquisition.
  "library.scan-existing": "EXTERNAL_READ",
  // Queues that same scan again for every folder it already registered files in.
  "library.scan-sweep": "EXTERNAL_READ",
  // P0E download-client observation: connection test + job LIST for every enabled client, recorded
  // as Mediarr-side health/queue truth. It never adds, pauses, removes or re-labels anything on the
  // client, so like the other observation jobs it stays available under Observe/DENY_ALL — Shadow
  // Observe must be able to see the donors' queues to reason about adoption.
  "downloads.observe": "EXTERNAL_READ",
  // FE071: connection test (capabilities read) of an indexer paused by a failure streak, recorded in
  // Mediarr's own indexer ledger. Like downloads.observe it changes nothing at the indexer.
  "indexers.retest": "EXTERNAL_READ",
  // ST051: switches an indexer the operator disabled "for 24 hours / 7 days" back on once that
  // moment passed — a standing-config change, so it is admission-guarded (blocked under DENY_ALL).
  "indexers.reenable": "CONFIG_MUTATION",
  "acquire.search": "ACQUISITION",
  // filesystem-writing pipelines (allowed under Safe; destructive sub-steps guarded internally)
  "audiobooks.import": "FILESYSTEM_WRITE",
  "audiobooks.m4b": "FILESYSTEM_WRITE",
  "audiobooks.publish": "FILESYSTEM_WRITE",
  "podcasts.publish": "FILESYSTEM_WRITE",
  "workbench.executePlan": "FILESYSTEM_WRITE",
  "workbench.scan": "READ",
  "cleanup.observe-weekly": "READ",
  "periodicals.archive-retention": "DB_MUTATE",
  "download-clients.vpn-observe": "EXTERNAL_READ",
  "subtitles.sweep": "FILESYSTEM_WRITE",
  // import-triggered search for the files one import placed (same effect as the sweep)
  "subtitles.search-files": "FILESYSTEM_WRITE",
  "subtitles.place": "FILESYSTEM_WRITE",
  "subtitles.sync": "FILESYSTEM_WRITE",
  "subtitles.extract": "FILESYSTEM_WRITE",
  // Sends subtitle cue text to the explicit configured translation endpoint before publishing the
  // derived sidecar; classed as externally effectful, with the engine separately re-checking write.
  "subtitles.translate": "EXTERNAL_MUTATION",
  // sends a media file's audio to the owner-configured transcription service, then writes a sidecar
  "subtitles.transcribe": "EXTERNAL_MUTATION",
  // Writes the local snapshot under Mediarr's own data directory and applies the backup retention.
  // Owner decision 2026-11-11: reviewed MAINTENANCE, so it also runs under Observe/deny-all (see
  // effects/maintenance.ts). The optional encrypted offsite upload asks the broker separately as
  // EXTERNAL_MUTATION, so Observe still keeps it from leaving the system.
  "backup.create": "MAINTENANCE",
  // db-mutating maintenance/analysis (blocked under DENY_ALL)
  "comics.library-scan": "DB_MUTATE",
  "comics.adopt": "DB_MUTATE",
  "ownership.reconcile": "DB_MUTATE",
  // S13: bounded orphan walk; reads the filesystem and the ownership graph, stores only its job result
  "ownership.orphans": "READ",
  // S4: releases leaked reservations and removes journal-recorded partials of crashed executions
  "import.sweep-interrupted": "FILESYSTEM_WRITE",
  "ownership.client-sync": "DB_MUTATE",
  "torrent.retire": "EXTERNAL_MUTATION",
  "torrent.retire-reconcile": "EXTERNAL_MUTATION",
  "series.scene-mappings": "DB_MUTATE",
  // re-searches wanted adult items (TODO 258); inert while the adult domain is disabled
  "adult.search-wanted": "ACQUISITION",
  // Lidarr parity: the music wanted sweep queues album rounds; each round searches indexers, grabs
  // through the acquisition pipeline or hands over to Soulseek (all re-authorized inside)
  "music.wanted-sweep": "ACQUISITION",
  "music.album-acquire": "ACQUISITION",
  // reads Plex/Jellyfin/Emby played state and records it as local retention evidence
  "mediaserver.play-state": "DB_MUTATE",
  // subscribes/unsubscribes at the public WebSub hub
  "websub.renew": "EXTERNAL_MUTATION",
  // stage a hardlink for Tdarr and import its output into a secondary slot (journaled)
  "tdarr.secondary.request": "FILESYSTEM_WRITE",
  "tdarr.secondary.collect": "FILESYSTEM_WRITE",
  // sends one episode's audio to the owner-configured transcription service
  "podcasts.transcribe": "EXTERNAL_MUTATION",
  "anime.id-mappings": "DB_MUTATE",
  // Installs a checksum-verified yt-dlp release into appdata (a tool binary, never media); blocked
  // under DENY_ALL like every write, so Observe surfaces it as blocked instead of updating.
  "creator.ytdlp-update": "FILESYSTEM_WRITE",
  "operations.sweep": "DB_MUTATE",
  "operations.completion-observe": "DB_MUTATE",
  // FE004: stats library roots and records free-space samples in its own table only. Owner-approved
  // telemetry (DECISION_LOG 2026-11-11): reviewed MAINTENANCE, so the forecast also fills under Observe.
  "storage.sample": "MAINTENANCE",
  "media.analyze": "DB_MUTATE",
  "media.integrity": "DB_MUTATE",
  // Owner decision 2026-11-12: reviewed MAINTENANCE, so the scan also runs under Observe/deny-all
  // (see effects/maintenance.ts). It records observed truth in Mediarr's own database only; its
  // "unmonitor deleted" step asks for DB_MUTATE separately and stays denied while observing.
  "library.integrity": "MAINTENANCE",
  // TODO 340: entry effect only; recycle steps stay internally guarded (Safe Mode refuses them)
  "integrity.repair-execute": "DB_MUTATE",
  // D2b: pruneRetention deletes only Mediarr's own aged bookkeeping rows — never a file (recycle FILE
  // purging is the RecycleBin's). Reviewed MAINTENANCE: runs in every mode, incl. DENY_ALL.
  "retention.prune": "MAINTENANCE",
  // wholly-destructive automation (blocked/plan-only under Safe; blocked under DENY_ALL)
  "representation.retention.prune": "FILESYSTEM_DESTRUCTIVE",
  // S2: identity-checked permanent purge of recycle-bin files past their retention window
  "recycle.purge": "FILESYSTEM_DESTRUCTIVE",
};

/** The effect class for a job type, or undefined if unclassified (the registry gate forbids that). */
export function effectForJob(type: string): EffectClass | undefined {
  return JOB_EFFECTS[type];
}

/**
 * V3-C1 (Section 2) — the admission-risk TIER a job's effect creation is guarded under. This is the
 * coarse, human-facing distinction the admission guard and the deny-all proof reason about, derived
 * deterministically from the fine-grained effect class:
 *   - "read-only-internal": reads and reversible writes to Mediarr's OWN database only — no external
 *     reach, no irreversible filesystem change (READ, DB_MUTATE).
 *   - "read-only-external": reaches a third party ONLY to read public data and cache it internally —
 *     no external or media mutation (EXTERNAL_READ). Non-effectful, so permitted in every mode.
 *   - "effectful-scheduled": scheduled effectful work confined to the system — library file writes,
 *     standing-config changes, and schedule creation (FILESYSTEM_WRITE, CONFIG_MUTATION, SCHEDULE).
 *   - "externally-mutating": reaches OUT to third parties — indexers, download clients, trackers,
 *     external APIs (ACQUISITION, EXTERNAL_MUTATION).
 *   - "destructive": irreversibly removes library data (FILESYSTEM_DESTRUCTIVE).
 * A job is "effectful" (admission-guarded against the current mode) iff its tier is not read-only.
 */
export type AdmissionTier =
  | "read-only-internal"
  | "read-only-external"
  | "effectful-scheduled"
  | "externally-mutating"
  | "destructive";

const CLASS_TIER: Record<EffectClass, AdmissionTier> = {
  READ: "read-only-internal",
  EXTERNAL_READ: "read-only-external",
  DB_MUTATE: "read-only-internal",
  // own-bookkeeping pruning of inert rows only (reviewed allowlist under DENY_ALL)
  MAINTENANCE: "read-only-internal",
  SCHEDULE: "effectful-scheduled",
  FILESYSTEM_WRITE: "effectful-scheduled",
  CONFIG_MUTATION: "effectful-scheduled",
  ACQUISITION: "externally-mutating",
  EXTERNAL_MUTATION: "externally-mutating",
  FILESYSTEM_DESTRUCTIVE: "destructive",
};

/** The admission tier for a job type, or undefined if unclassified. */
export function admissionTierForJob(type: string): AdmissionTier | undefined {
  const cls = JOB_EFFECTS[type];
  return cls ? CLASS_TIER[cls] : undefined;
}

/** The admission tier for an effect class (total — every class maps to exactly one tier). */
export function tierForClass(cls: EffectClass): AdmissionTier {
  return CLASS_TIER[cls];
}

/** True when admitting this job creates a guarded effect (anything past the read-only tiers). */
export function isEffectfulJob(type: string): boolean {
  const tier = admissionTierForJob(type);
  return tier !== undefined && tier !== "read-only-internal" && tier !== "read-only-external";
}

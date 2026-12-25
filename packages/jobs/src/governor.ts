import { randomUUID } from "node:crypto";
import type { Db, JobsTable } from "@mediarr/database";
import { nowIso, sql } from "@mediarr/database";

/** A Kysely executor — either the base Db or a transaction. Admission/lease writes accept either. */
type Executor = Db;

/**
 * Resource Governor (M31). A first-class admission layer over the durable Job Engine: it decides
 * WHETHER a claimable job may run right now, so heavy archival/background work cannot starve
 * interactive, time-sensitive automation. Admission considers global + per-workload + per-key +
 * per-pool limits, reserved interactive capacity, heavy/maintenance windows, and an aging fairness
 * rule so low-priority work is never permanently starved. Running jobs hold a durable RESOURCE LEASE
 * (heartbeat/expiry) so limits are enforced from real state and never leak across worker crash.
 */

export type WorkloadName =
  | "interactive"
  | "new-release"
  | "import"
  | "hunt"
  | "upgrade"
  | "archival"
  | "enrichment"
  | "integrity";

export type ResourceClass = "cpu" | "disk" | "net" | "mixed";

export interface ResourcePolicy {
  global: { maxConcurrent: number; reservedInteractive: number };
  workloads: Record<WorkloadName, { priority: number; concurrency?: number }>;
  pools: Partial<Record<ResourceClass, number>>;
  /** limit by an arbitrary resource key: "client:qbit" → 3, "indexer:x" → 2, "provider:tmdb" → 4, ... */
  keyLimits: Record<string, number>;
  windows: { heavy?: HeavyWindow };
  aging: { promoteAfterSeconds: number };
}

/**
 * A20 — a daily window ("HH:MM"–"HH:MM", may cross midnight) evaluated in `timeZone` (IANA, e.g.
 * "Europe/Brussels"; DST-aware). Without it the window uses the server process's local time zone
 * (TZ), which in a container is often UTC rather than the operator's wall clock.
 */
export interface HeavyWindow {
  start: string;
  end: string;
  workloads: WorkloadName[];
  timeZone?: string | undefined;
}

/** Canonical workload priority order (higher = more important). Fully configurable. */
export const DEFAULT_POLICY: ResourcePolicy = {
  global: { maxConcurrent: 5, reservedInteractive: 1 },
  workloads: {
    interactive: { priority: 100 },
    "new-release": { priority: 80 },
    import: { priority: 70 },
    hunt: { priority: 55 },
    upgrade: { priority: 45 },
    archival: { priority: 30, concurrency: 2 },
    enrichment: { priority: 20, concurrency: 2 },
    integrity: { priority: 10, concurrency: 1 },
  },
  pools: {},
  keyLimits: {},
  windows: {},
  aging: { promoteAfterSeconds: 3600 },
};

/** Default job-type → workload classification (a per-enqueue `workload` overrides this). */
const TYPE_WORKLOAD: Record<string, WorkloadName> = {
  "acquire.search": "new-release",
  "rss.sync": "new-release",
  "acquisition.delays": "new-release",
  "import.grab": "import",
  "books.import-recover": "import",
  "domain.import-recover": "import",
  "books.organize": "import",
  "books.organize-recover": "import",
  "music.import-continue": "import",
  "downloads.poll": "import",
  "media.analyze": "import",
  "music.audio-analyze": "interactive",
  "music.play-counts-refresh": "new-release",
  "music.playlist-observe": "new-release",
  "comics.creators-index": "archival",
  "music.playlist-publish": "new-release",
  "music.playlist-sweep": "archival",
  "media-collections.publish": "new-release",
  "media-collections.sweep": "archival",
  "telegram.configure-webhook": "new-release",
  "trakt.watchlist-tick": "archival",
  "trakt.watchlist-sweep": "enrichment",
  "trakt.watchlist-import": "enrichment",
  "trakt.watchlist-publish": "new-release",
  "home-assistant.publish": "archival",
  "audiobooks.audio-analyze": "interactive",
  "media.audio-preview": "interactive",
  "download-clients.speed-mode": "interactive",
  "music.rendition.acquire": "interactive",
  "music.rendition.desired.acquire": "interactive",
  "music.title-copy": "import",
  "music.title-copy-recover": "import",
  "music.title-copy-retire": "import",
  "podcasts.download": "import",
  "audiobooks.import": "import",
  "workbench.executePlan": "import",
  "workbench.scan": "interactive",
  "cleanup.observe-weekly": "archival",
  "periodicals.archive-retention": "archival",
  "download-clients.vpn-observe": "enrichment",
  "library.rename": "import",
  "library.rename-resume": "import",
  "library.rename-recover": "import",
  "books.enrich": "enrichment",
  "hunt.tick": "hunt",
  "series.search": "hunt",
  "series.search-recover": "hunt",
  "monitor.tick": "hunt",
  "creator.acquire": "archival",
  "audiobooks.m4b": "archival",
  "library.scan-existing": "archival",
  "library.scan-sweep": "integrity",
  "music.dedup-scan": "integrity",
  "music.dedup-execute": "integrity",
  "library.integrity": "integrity",
  "comics.library-scan": "integrity",
  "comics.adopt": "integrity",
  "migration.source-sync": "integrity",
  "ownership.reconcile": "integrity",
  "backup.create": "integrity",
  "retention.prune": "integrity",
  "representation.retention.prune": "archival",
  "sessions.cleanup": "integrity",
  // Routine acquisition, import/recovery and telemetry must not queue behind a library scan.
  "downloads.observe": "import",
  "downloads.stall-replace": "new-release",
  "soulseek.acquire": "new-release",
  "books.acquire": "new-release",
  "periodicals.download": "import",
  "import.sweep-interrupted": "import",
  "library.rename-reconcile": "import",
  "torrent.retire": "import",
  "torrent.retire-reconcile": "import",
  "audiobooks.publish": "import",
  "podcasts.publish": "import",
  "ownership.client-sync": "import",
  "clients.bandwidth": "import",
  "downloads.seed-handoff": "import",
  "clients.remote-stream": "import",
  "notifications.sweep": "new-release",
  "recovery.rehunt-sweep": "new-release",
  "acquisition.held-grabs": "new-release",
  "automation.new-item-rules": "new-release",
  "collections.acquire-series": "new-release",
  "lists.sweep": "hunt",
  "lists.sync": "hunt",
  "monitor.backfill": "hunt",
  "periodicals.sweep": "hunt",
  "adult.search-wanted": "hunt",
  "music.wanted-sweep": "hunt",
  "music.album-acquire": "hunt",
  "subtitles.sweep": "hunt",
  "subtitles.search-files": "import",
  "subtitles.place": "import",
  "subtitles.extract": "import",
  "subtitles.sync": "import",
  "series.sync-episodes": "enrichment",
  "library.import-series-folder": "import",
  "series.refresh-sweep": "enrichment",
  "series.trial-follow": "enrichment",
  "series.scene-mappings": "enrichment",
  "music.metadata-review": "enrichment",
  "music.add-verify": "enrichment",
  "music.catalog-page": "enrichment",
  "music.follow-sweep": "enrichment",
  "music.follow-adopt": "enrichment",
  "music.resolve-tracks": "enrichment",
  "library.enrich": "enrichment",
  "library.enrich-sweep": "enrichment",
  "collections.refresh": "enrichment",
  "creator.ytdlp-update": "enrichment",
  "creator.artwork": "enrichment",
  "creator.live-sweep": "new-release",
  "anime.id-mappings": "enrichment",
  "websub.renew": "enrichment",
  "mediaserver.play-state": "enrichment",
  "comics.artwork-sweep": "enrichment",
  "games.libretro-boxart": "enrichment",
  // RomM handoff: one bounded request per RomM connection after games were registered
  "romm.scan": "enrichment",
  "trakt.watched-sync": "enrichment",
  "trakt.collection-report": "enrichment",
  "updates.auto-check": "enrichment",
  "indexers.retest": "enrichment",
  "indexers.reenable": "enrichment",
  "storage.sample": "enrichment",
  "operations.sweep": "enrichment",
  "operations.completion-observe": "enrichment",
  // Actual media scans, destructive repair and heavy conversions stay pressure-sensitive.
  "media.integrity": "integrity",
  "library.reconcile-donor-files": "integrity",
  "ownership.orphans": "integrity",
  "integrity.repair-execute": "integrity",
  "recycle.purge": "integrity",
  "creator.retention": "integrity",
  "creator.upgrades": "upgrade",
  "podcasts.upgrades": "upgrade",
  "podcasts.transcribe": "archival",
  "subtitles.transcribe": "archival",
  "subtitles.translate": "archival",
  "tdarr.secondary.request": "archival",
  "tdarr.secondary.collect": "import",
};

const TYPE_CLASS: Record<string, ResourceClass> = {
  "audiobooks.m4b": "cpu",
  "media.analyze": "cpu",
  "music.audio-analyze": "cpu",
  "music.play-counts-refresh": "net",
  "music.playlist-observe": "net",
  "comics.creators-index": "disk",
  "music.playlist-publish": "net",
  "music.playlist-sweep": "net",
  "media-collections.publish": "net",
  "media-collections.sweep": "net",
  "telegram.configure-webhook": "net",
  "trakt.watchlist-tick": "disk",
  "trakt.watchlist-sweep": "net",
  "trakt.watchlist-import": "net",
  "trakt.watchlist-publish": "net",
  "home-assistant.publish": "net",
  "audiobooks.audio-analyze": "cpu",
  "media.audio-preview": "cpu",
  "download-clients.speed-mode": "net",
  "music.title-copy": "disk",
  "music.title-copy-recover": "disk",
  "music.title-copy-retire": "disk",
  "import.grab": "disk",
  "books.import-recover": "disk",
  "domain.import-recover": "disk",
  "books.organize": "disk",
  "books.organize-recover": "disk",
  "music.import-continue": "disk",
  "workbench.executePlan": "disk",
  "workbench.scan": "disk",
  "cleanup.observe-weekly": "disk",
  "periodicals.archive-retention": "disk",
  "download-clients.vpn-observe": "net",
  "library.rename": "disk",
  "library.rename-resume": "disk",
  "library.rename-recover": "disk",
  "library.integrity": "disk",
  "comics.library-scan": "disk",
  "comics.adopt": "disk",
  "migration.source-sync": "net",
  "library.scan-existing": "disk",
  "library.scan-sweep": "disk",
  "music.dedup-scan": "disk",
  "music.dedup-execute": "disk",
  "ownership.reconcile": "disk",
  "backup.create": "disk",
  "representation.retention.prune": "disk",
  "podcasts.download": "net",
  "music.rendition.acquire": "net",
  "music.rendition.desired.acquire": "net",
  "audiobooks.import": "net",
  "books.enrich": "net",
  "creator.acquire": "net",
  "acquire.search": "net",
  "rss.sync": "net",
  "acquisition.delays": "net",
  "downloads.observe": "net",
  "downloads.poll": "net",
  "downloads.stall-replace": "net",
  "soulseek.acquire": "net",
  "books.acquire": "net",
  "periodicals.download": "net",
  "import.sweep-interrupted": "disk",
  "library.rename-reconcile": "disk",
  "torrent.retire": "net",
  "torrent.retire-reconcile": "net",
  "audiobooks.publish": "mixed",
  "podcasts.publish": "mixed",
  "ownership.client-sync": "net",
  "clients.bandwidth": "net",
  "downloads.seed-handoff": "net",
  "clients.remote-stream": "net",
  "notifications.sweep": "net",
  "recovery.rehunt-sweep": "net",
  "acquisition.held-grabs": "net",
  "automation.new-item-rules": "mixed",
  "collections.acquire-series": "net",
  "lists.sweep": "net",
  "lists.sync": "net",
  "monitor.tick": "net",
  "monitor.backfill": "net",
  "periodicals.sweep": "net",
  "adult.search-wanted": "net",
  "music.wanted-sweep": "net",
  "music.album-acquire": "net",
  "subtitles.sweep": "net",
  "subtitles.search-files": "net",
  "subtitles.place": "disk",
  "subtitles.extract": "cpu",
  "subtitles.sync": "cpu",
  "series.sync-episodes": "net",
  "library.import-series-folder": "disk",
  "series.refresh-sweep": "net",
  "series.trial-follow": "mixed",
  "series.scene-mappings": "net",
  "series.search": "net",
  "series.search-recover": "net",
  "hunt.tick": "net",
  "music.metadata-review": "net",
  "music.add-verify": "net",
  "music.catalog-page": "net",
  "music.follow-sweep": "net",
  "music.follow-adopt": "mixed",
  "music.resolve-tracks": "net",
  "library.enrich": "net",
  "library.enrich-sweep": "net",
  "collections.refresh": "net",
  "creator.ytdlp-update": "net",
  "creator.artwork": "net",
  "creator.live-sweep": "net",
  "anime.id-mappings": "net",
  "websub.renew": "net",
  "mediaserver.play-state": "net",
  "comics.artwork-sweep": "net",
  "games.libretro-boxart": "net",
  "romm.scan": "net",
  "trakt.watched-sync": "net",
  "trakt.collection-report": "net",
  "updates.auto-check": "net",
  "indexers.retest": "net",
  "indexers.reenable": "mixed",
  "storage.sample": "disk",
  "operations.sweep": "mixed",
  "operations.completion-observe": "mixed",
  "media.integrity": "cpu",
  "library.reconcile-donor-files": "disk",
  "ownership.orphans": "disk",
  "integrity.repair-execute": "disk",
  "recycle.purge": "disk",
  "creator.retention": "disk",
  "creator.upgrades": "net",
  "podcasts.upgrades": "net",
  "podcasts.transcribe": "cpu",
  "subtitles.transcribe": "cpu",
  "subtitles.translate": "net",
  "tdarr.secondary.request": "net",
  "tdarr.secondary.collect": "disk",
  "retention.prune": "disk",
  "sessions.cleanup": "mixed",
};

/** Payload keys understood identically by classification and conservative SQL admission filtering. */
const PAYLOAD_RESOURCE_KEYS = [
  ["clientId", "client"],
  ["indexerId", "indexer"],
  ["provider", "provider"],
  ["extractor", "extractor"],
  ["domain", "domain"],
  ["integrationId", "integration"],
] as const;

export interface JobResourceProfile {
  workload: WorkloadName;
  resourceClass: ResourceClass;
  keys: string[];
}

/** One class of certain refusals: the queued jobs it matches and admit()'s reason for them. */
export interface ClaimRefusal {
  when: ReturnType<typeof sql<boolean>>;
  reason: string;
}

/** A7 claim pre-filter: `exclude` keeps admissible work; `refusals` explain the rest, in order. */
export interface ClaimFilter {
  exclude: ReturnType<typeof sql<boolean>>;
  refusals: ClaimRefusal[];
}

export interface AdmissionDecision {
  admit: boolean;
  reason: string | null;
  profile: JobResourceProfile;
}

/** Non-urgent disk-heavy work that waits while the storage host is busy (never imports). */
export const PRESSURE_DEFERRED_WORKLOADS: readonly WorkloadName[] = [
  "archival",
  "integrity",
  "upgrade",
];
/** Returns why the storage host is busy (e.g. a parity check), or null when it is idle. */
export type ExternalPressureProbe = () => Promise<string | null>;

const emptyCounts: ReadonlyMap<string, number> = new Map();
const noLeases = { total: 0, workloads: emptyCounts, pools: emptyCounts, keys: emptyCounts };

export class ResourceGovernor {
  #policy: ResourcePolicy;
  #pressure: {
    probe: ExternalPressureProbe;
    cached: { at: number; reason: string | null } | null;
  } | null = null;
  constructor(
    private readonly db: Db,
    policy?: Partial<ResourcePolicy>,
    private readonly leaseMs = 60_000,
    /** on PostgreSQL, admission is serialized with a transaction advisory lock; SQLite serializes writers */
    private readonly dialect: "sqlite" | "postgres" = "sqlite"
  ) {
    this.#policy = mergePolicy(policy);
  }

  /**
   * Serialize concurrent admission decisions so capacity counts cannot race (R1.4). On PostgreSQL a
   * transaction advisory lock makes the whole admit+lease sequence one atomic decision boundary; on
   * SQLite the single-writer transaction already serializes it, so this is a no-op.
   */
  async lockForAdmission(exec: Executor): Promise<void> {
    if (this.dialect === "postgres") {
      // Bound the wait for the admission lock: a worker must never block INDEFINITELY acquiring it (a
      // stuck holder would otherwise pin this connection forever — the root of the multi-worker
      // teardown hang). On timeout the statement errors (55P03), the admission transaction rolls back,
      // and #claimOne treats it as "no claim this tick" and retries — correct degradation under
      // contention. Normal admission takes <1ms, so this only ever fires on a pathological stall.
      await sql`set local lock_timeout = '5s'`.execute(exec);
      await sql`select pg_advisory_xact_lock(848291)`.execute(exec);
    }
  }

  /**
   * A10 — bound row-lock waits in heartbeat/completion transactions WITHOUT the global admission
   * lock: row fencing (generation, lease expiry) already makes those writes safe. A wait past the
   * bound raises 55P03, which the engine retries. SQLite serializes writers: no-op.
   */
  async boundLockWait(exec: Executor): Promise<void> {
    if (this.dialect === "postgres") await sql`set local lock_timeout = '5s'`.execute(exec);
  }

  /**
   * A7 — SQL pre-filter for the claim query: excludes queued jobs that `admit` would certainly
   * refuse at `at` (global capacity full, capacity reserved for interactive work, workload at its
   * concurrency cap without aging headroom, heavy window closed, storage pressure or a full pool).
   * Known payload-derived keys are mirrored only with guarded parsing and exact string evidence.
   * Conservative by construction —
   * it only mirrors refusals; the locked admission decision inside the claim still decides.
   */
  async claimFilter(at = new Date()): Promise<ClaimFilter | null> {
    const leases = await this.#liveLeases();
    const p = this.#policy;
    const total = leases.total;
    const workload = this.#workloadSql();
    // Each refusal carries admit()'s exact reason, so the recorded waiting reason stays stable.
    const refusals: ClaimRefusal[] = [];
    if (total >= p.global.maxConcurrent) {
      refusals.push({
        when: sql<boolean>`1 = 1`,
        reason: `global concurrency limit reached (${total}/${p.global.maxConcurrent})`,
      });
    } else if (total >= p.global.maxConcurrent - p.global.reservedInteractive) {
      refusals.push({
        when: sql<boolean>`${workload} <> ${"interactive"}`,
        reason: `capacity reserved for interactive work (${total}/${p.global.maxConcurrent - p.global.reservedInteractive})`,
      });
    }
    const hw = p.windows.heavy;
    if (hw && !withinWindow(hw, at))
      for (const name of hw.workloads)
        refusals.push({
          when: sql<boolean>`${workload} = ${name}`,
          reason: heavyWindowReason(name, hw),
        });
    const pressure = await this.#pressureReason(at);
    if (pressure)
      for (const name of PRESSURE_DEFERRED_WORKLOADS)
        refusals.push({
          when: sql<boolean>`${workload} = ${name}`,
          reason: `${pressure}; ${name} work waits until it finishes`,
        });
    const agedBefore = new Date(at.getTime() - p.aging.promoteAfterSeconds * 1000).toISOString();
    for (const [name, wl] of Object.entries(p.workloads)) {
      if (wl.concurrency == null) continue;
      const count = leases.workloads.get(name) ?? 0;
      if (count < wl.concurrency) continue;
      const agingHeadroom =
        count < wl.concurrency + 1 && total < p.global.maxConcurrent - p.global.reservedInteractive;
      refusals.push({
        // Only a job that has waited past the aging threshold could still be promoted.
        when: agingHeadroom
          ? sql<boolean>`(${workload} = ${name} and queued_at > ${agedBefore})`
          : sql<boolean>`${workload} = ${name}`,
        reason: `${name} limited to ${wl.concurrency} concurrent`,
      });
    }
    // Workload keys need no payload inspection and are the first per-key limit in admit().
    for (const name of Object.keys(p.workloads) as WorkloadName[]) {
      const key = `workload:${name}`,
        limit = p.keyLimits[key];
      if (limit == null) continue;
      const used = leases.keys.get(key) ?? 0;
      if (used >= limit)
        refusals.push({
          when: sql<boolean>`${workload} = ${name}`,
          reason: `${key} limit reached (${used}/${limit})`,
        });
    }
    // Match profileFor()'s key order so waiting reasons remain identical to locked admission.
    // Unknown/custom key prefixes stay with admission, never inferred from arbitrary payload data.
    let payloadRefusals = false;
    for (const [field, prefix] of PAYLOAD_RESOURCE_KEYS) {
      for (const [key, limit] of Object.entries(p.keyLimits)) {
        if (!key.startsWith(`${prefix}:`) || limit == null) continue;
        const used = leases.keys.get(key) ?? 0;
        if (used < limit) continue;
        payloadRefusals = true;
        refusals.push({
          when: this.#payloadKeySql(field, key.slice(prefix.length + 1)),
          reason: `${key} limit reached (${used}/${limit})`,
        });
      }
    }
    const resourceClass = this.#resourceClassSql();
    for (const [name, limit] of Object.entries(p.pools)) {
      if (limit == null) continue;
      const used = leases.pools.get(name) ?? 0;
      if (used >= limit)
        refusals.push({
          // A duplicate earlier payload key could be admit()'s first refusal. Do not replace
          // that unknown reason with a later pool reason in the SQL waiting explanation.
          when: payloadRefusals
            ? sql<boolean>`${resourceClass} = ${name} and ${this.#payloadKeysUnambiguousSql()}`
            : sql<boolean>`${resourceClass} = ${name}`,
          reason: `${name}-heavy pool full (${used}/${limit})`,
        });
    }
    if (refusals.length === 0) return null;
    return {
      exclude: sql<boolean>`not (${sql.join(
        refusals.map((refusal) => refusal.when),
        sql` or `
      )})`,
      refusals,
    };
  }

  /** Only proven string root members may be excluded before the authoritative JS admission. */
  #payloadKeySql(field: string, value: string): ReturnType<typeof sql<boolean>> {
    if (this.dialect === "postgres") {
      // PG17's jsonb parser agrees with JSON.parse's last duplicate member, but can reject
      // additional inputs (e.g. Unicode NUL). Such rows stay candidates for real admission.
      const payload = sql`case when pg_input_is_valid(payload, 'jsonb') then payload::jsonb else '{}'::jsonb end`;
      return sql<boolean>`coalesce((jsonb_typeof(${payload} -> cast(${field} as text)) = 'string'
        and ${payload} ->> cast(${field} as text) = ${value}), false)`;
    }
    const payload = sql`case when json_valid(payload) then payload else '{}' end`;
    // SQLite json_extract uses the first duplicate member, whereas JSON.parse uses the last.
    // Leave every duplicate-name payload to admission, even if both values happen to agree.
    return sql<boolean>`(${this.#payloadKeysUnambiguousSql()}
      and exists (select 1 from json_each(${payload}) as governor_key
        where governor_key.key = ${field} and governor_key.type = 'text' and governor_key.value = ${value}))`;
  }

  #payloadKeysUnambiguousSql(): ReturnType<typeof sql<boolean>> {
    if (this.dialect === "postgres") return sql<boolean>`pg_input_is_valid(payload, 'jsonb')`;
    const payload = sql`case when json_valid(payload) then payload else '{}' end`;
    return sql<boolean>`not exists (select 1 from json_each(${payload}) as governor_key
      group by governor_key.key having count(*) > 1)`;
  }

  /** The job's workload in SQL, matching `profileFor` (explicit column, else the type map). */
  #workloadSql(): ReturnType<typeof sql<string>> {
    const inferred = sql<string>`case ${sql.join(
      Object.entries(TYPE_WORKLOAD).map(
        ([type, workload]) => sql`when type = ${type} then ${workload}`
      ),
      sql` `
    )} else 'integrity' end`;
    return sql<string>`case when workload in (${sql.join(Object.keys(DEFAULT_POLICY.workloads))}) then workload else ${inferred} end`;
  }

  #resourceClassSql(): ReturnType<typeof sql<string>> {
    return sql<string>`case ${sql.join(
      Object.entries(TYPE_CLASS).map(
        ([type, resourceClass]) => sql`when type = ${type} then ${resourceClass}`
      ),
      sql` `
    )} else 'mixed' end`;
  }

  policy(): ResourcePolicy {
    return this.#policy;
  }
  /** Install a storage-host pressure probe (Unraid parity check / mover); cached for a minute. */
  setExternalPressure(probe: ExternalPressureProbe | null): void {
    this.#pressure = probe ? { probe, cached: null } : null;
  }
  async #pressureReason(at: Date): Promise<string | null> {
    const pressure = this.#pressure;
    if (!pressure) return null;
    if (pressure.cached && at.getTime() - pressure.cached.at < 60_000)
      return pressure.cached.reason;
    // A failing probe never blocks work: unknown pressure is treated as idle.
    const reason = await pressure.probe().catch(() => null);
    pressure.cached = { at: at.getTime(), reason };
    return reason;
  }
  setPolicy(policy: Partial<ResourcePolicy>): void {
    this.#policy = mergePolicy(policy);
  }

  heartbeatIntervalMs(): number {
    return Math.max(1, Math.floor(this.leaseMs / 3));
  }

  /** A missed resource heartbeat does not free capacity belonging to a still-live execution.
   * Explicit generations prevent an old execution holding a newer execution's slot. Legacy rows
   * retain capacity conservatively until their owning job stops or its execution lease expires. */
  #hasLiveExecution(at: string) {
    return sql<boolean>`exists (
      select 1 from jobs
      where jobs.id = resource_leases.job_id
        and jobs.status = 'running' and jobs.lease_expires_at > ${at}
        and (resource_leases.execution_generation is null
          or resource_leases.execution_generation = jobs.execution_generation)
    )`;
  }

  /** Apply current workload priorities at claim time, also to jobs queued before a policy edit. */
  schedulingPriority(): ReturnType<typeof sql<number>> {
    const workload = this.#workloadSql();
    // PostgreSQL otherwise resolves a CASE containing only bound result parameters as text.
    // A TypeScript sql<number> annotation does not provide a database-side numeric type.
    return sql<number>`priority + cast(case ${workload} ${sql.join(
      Object.entries(this.#policy.workloads).map(
        ([name, value]) => sql`when ${name} then ${value.priority}`
      ),
      sql` `
    )} else ${this.#policy.workloads.integrity.priority} end as integer)`;
  }

  /** Classify a job into its workload / resource class / limit keys. */
  profileFor(job: Pick<JobsTable, "type" | "payload" | "workload">): JobResourceProfile {
    // Old queued rows can contain the former invalid "media"/"acquisition" labels. Infer their
    // known type rather than letting an unknown label escape every workload concurrency cap.
    const workload =
      job.workload && Object.hasOwn(DEFAULT_POLICY.workloads, job.workload)
        ? (job.workload as WorkloadName)
        : (TYPE_WORKLOAD[job.type] ?? "integrity");
    const resourceClass = TYPE_CLASS[job.type] ?? "mixed";
    const keys = [`workload:${workload}`];
    const payload = safeParse(job.payload);
    for (const [field, prefix] of PAYLOAD_RESOURCE_KEYS) {
      const v = payload[field];
      if (typeof v === "string") keys.push(`${prefix}:${v}`);
    }
    return { workload, resourceClass, keys };
  }

  /** Occupied leases, including expired resource heartbeats owned by a live execution. */
  async #liveLeases(exec: Executor = this.db) {
    const now = nowIso();
    const rows = await exec
      .selectFrom("resource_leases")
      .select(["workload", "resource_class", "keys"])
      .where("released_at", "is", null)
      .where((eb) => eb.or([eb("expires_at", ">", now), this.#hasLiveExecution(now)]))
      .execute();
    if (!rows.length) return noLeases;
    // One snapshot per admission decision. No lease data survives the transaction.
    const workloads = new Map<string, number>();
    const pools = new Map<string, number>();
    const keys = new Map<string, number>();
    const counted = new Set<string>();
    for (const row of rows) {
      workloads.set(row.workload, (workloads.get(row.workload) ?? 0) + 1);
      pools.set(row.resource_class, (pools.get(row.resource_class) ?? 0) + 1);
      const values: unknown = JSON.parse(row.keys);
      if (!Array.isArray(values)) throw new Error("Invalid resource lease keys");
      counted.clear();
      for (const key of values) {
        if (typeof key !== "string") throw new Error("Invalid resource lease key");
        if (counted.has(key)) continue;
        counted.add(key);
        keys.set(key, (keys.get(key) ?? 0) + 1);
      }
    }
    return { total: rows.length, workloads, pools, keys };
  }

  /**
   * Decide whether `job` may run now. Considers global capacity (with interactive reservation),
   * per-workload concurrency (with aging promotion so low-priority work is never starved), per-key
   * limits, per-pool limits and heavy windows. Returns the human waiting reason when refused.
   */
  async admit(
    job: Pick<JobsTable, "type" | "payload" | "workload" | "queued_at">,
    at = new Date(),
    exec: Executor = this.db
  ): Promise<AdmissionDecision> {
    const profile = this.profileFor(job);
    const leases = await this.#liveLeases(exec);
    const p = this.#policy;
    const total = leases.total;

    // global capacity: non-interactive work may not consume the reserved interactive slots. A20 —
    // aging never applies here: once only reserved slots remain there is no non-reserved slot to
    // promote into (aging is the per-workload extra slot below; claimFilter mirrors exactly this).
    if (
      profile.workload !== "interactive" &&
      total >= p.global.maxConcurrent - p.global.reservedInteractive
    )
      return refuse(
        profile,
        total >= p.global.maxConcurrent
          ? `global concurrency limit reached (${total}/${p.global.maxConcurrent})`
          : `capacity reserved for interactive work (${total}/${p.global.maxConcurrent - p.global.reservedInteractive})`
      );
    if (total >= p.global.maxConcurrent)
      return refuse(
        profile,
        `global concurrency limit reached (${total}/${p.global.maxConcurrent})`
      );

    // heavy window
    const hw = p.windows.heavy;
    if (hw && hw.workloads.includes(profile.workload) && !withinWindow(hw, at)) {
      return refuse(profile, heavyWindowReason(profile.workload, hw));
    }

    // storage-host pressure: non-urgent disk-heavy work waits for a parity check or mover to finish
    if (PRESSURE_DEFERRED_WORKLOADS.includes(profile.workload)) {
      const busy = await this.#pressureReason(at);
      if (busy) return refuse(profile, `${busy}; ${profile.workload} work waits until it finishes`);
    }

    // per-workload concurrency (aging promotion: a long-waited job gets one extra slot, never into reserved)
    const wl = p.workloads[profile.workload];
    if (wl?.concurrency != null) {
      const wlCount = leases.workloads.get(profile.workload) ?? 0;
      if (wlCount >= wl.concurrency) {
        const waited = (at.getTime() - new Date(job.queued_at).getTime()) / 1000;
        const canAge =
          waited >= p.aging.promoteAfterSeconds &&
          wlCount < wl.concurrency + 1 &&
          total < p.global.maxConcurrent - p.global.reservedInteractive;
        if (!canAge)
          return refuse(profile, `${profile.workload} limited to ${wl.concurrency} concurrent`);
      }
    }

    // per-key limits
    for (const key of profile.keys) {
      const limit = p.keyLimits[key];
      if (limit == null) continue;
      const used = leases.keys.get(key) ?? 0;
      if (used >= limit) return refuse(profile, `${key} limit reached (${used}/${limit})`);
    }

    // per-pool (resource class) limit
    const pool = p.pools[profile.resourceClass];
    if (pool != null) {
      const used = leases.pools.get(profile.resourceClass) ?? 0;
      if (used >= pool)
        return refuse(profile, `${profile.resourceClass}-heavy pool full (${used}/${pool})`);
    }

    return { admit: true, reason: null, profile };
  }

  async acquireLease(
    jobId: string,
    profile: JobResourceProfile,
    exec: Executor = this.db,
    executionGeneration: number | null = null
  ): Promise<string> {
    const now = nowIso();
    const id = randomUUID();
    await exec
      .insertInto("resource_leases")
      .values({
        id,
        job_id: jobId,
        execution_generation: executionGeneration,
        workload: profile.workload,
        resource_class: profile.resourceClass,
        keys: JSON.stringify(profile.keys),
        acquired_at: now,
        heartbeat_at: now,
        expires_at: new Date(Date.now() + this.leaseMs).toISOString(),
        released_at: null,
      })
      .execute();
    return id;
  }

  /** Release a specific lease by its id — generation-safe (a new execution acquires a NEW lease id). */
  async releaseLease(leaseId: string): Promise<void> {
    await this.db
      .updateTable("resource_leases")
      .set({ released_at: nowIso() })
      .where("id", "=", leaseId)
      .where("released_at", "is", null)
      .execute();
  }

  /**
   * H-resource — extend ONE lease by its id, fenced so a stale worker cannot reanimate an expired
   * lease. A heartbeat only lands when the lease is (a) exactly this lease id, (b) not released, and
   * (c) NOT already expired. Once a lease has lapsed it is dead — a late worker whose lease expired
   * (its job was re-claimed by another worker under a new generation, whose lease is a DIFFERENT id)
   * updates ZERO rows: it cannot revive its own expired lease, and it never touches the new lease.
   */
  async heartbeat(leaseId: string, exec: Executor = this.db): Promise<boolean> {
    if (exec === this.db) {
      return this.db.transaction().execute((trx) => this.heartbeat(leaseId, trx as unknown as Db));
    }
    // Lock first, then read wall time. A queued writer cannot renew from a pre-lock timestamp.
    await exec
      .updateTable("resource_leases")
      .set({ id: leaseId })
      .where("id", "=", leaseId)
      .where("released_at", "is", null)
      .execute();
    const now = nowIso();
    const result = await exec
      .updateTable("resource_leases")
      .set({ heartbeat_at: now, expires_at: new Date(Date.now() + this.leaseMs).toISOString() })
      .where("id", "=", leaseId)
      .where("released_at", "is", null)
      .where("expires_at", ">", now) // an already-expired lease cannot be heartbeated back to life
      .executeTakeFirst();
    return Number(result.numUpdatedRows) === 1;
  }

  async release(jobId: string): Promise<void> {
    await this.db
      .updateTable("resource_leases")
      .set({ released_at: nowIso() })
      .where("job_id", "=", jobId)
      .where("released_at", "is", null)
      .execute();
  }

  /** Reclaim leases whose owning worker died (expired + never released). Prevents leaked slots. */
  async recoverStale(): Promise<number> {
    const now = nowIso();
    const res = await this.db
      .updateTable("resource_leases")
      .set({ released_at: nowIso() })
      .where("released_at", "is", null)
      .where("expires_at", "<=", now)
      .where((eb) => eb.not(this.#hasLiveExecution(now)))
      .executeTakeFirst();
    return Number(res.numUpdatedRows ?? 0);
  }

  async liveLeaseRows() {
    const now = nowIso();
    return this.db
      .selectFrom("resource_leases")
      .selectAll()
      .where("released_at", "is", null)
      .where((eb) => eb.or([eb("expires_at", ">", now), this.#hasLiveExecution(now)]))
      .orderBy("acquired_at")
      .execute();
  }
}

function refuse(profile: JobResourceProfile, reason: string): AdmissionDecision {
  return { admit: false, reason, profile };
}

function heavyWindowReason(workload: string, window: HeavyWindow): string {
  // P3-5 — an unusable zone keeps the workload waiting; say why instead of naming a window.
  if (window.timeZone && !isSupportedTimeZone(window.timeZone))
    return `heavy jobs (${workload}) wait: invalid time zone "${window.timeZone}" for the ${window.start}–${window.end} window`;
  return `heavy jobs (${workload}) allowed only ${window.start}–${window.end}${
    window.timeZone ? ` (${window.timeZone})` : ""
  }`;
}

const zoneFormatters = new Map<string, Intl.DateTimeFormat>();
/** Wall-clock minutes since midnight of `at` in `timeZone` (process local time when absent). */
export function minutesOfDay(at: Date, timeZone?: string): number {
  if (!timeZone) return at.getHours() * 60 + at.getMinutes();
  let format = zoneFormatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    zoneFormatters.set(timeZone, format);
  }
  let hour = 0;
  let minute = 0;
  for (const part of format.formatToParts(at)) {
    if (part.type === "hour") hour = Number(part.value) % 24;
    else if (part.type === "minute") minute = Number(part.value);
  }
  return hour * 60 + minute;
}

/** A20 — true when `timeZone` is an IANA zone this runtime can evaluate windows in. */
export function isSupportedTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone });
    return true;
  } catch {
    return false;
  }
}

function withinWindow(window: HeavyWindow, at: Date): boolean {
  const [sh, sm] = window.start.split(":").map(Number) as [number, number];
  const [eh, em] = window.end.split(":").map(Number) as [number, number];
  let mins: number;
  try {
    mins = minutesOfDay(at, window.timeZone);
  } catch {
    return false; // an unusable zone keeps heavy work waiting (fail closed), never unbounded
  }
  const s = sh * 60 + sm;
  const e = eh * 60 + em;
  return s <= e ? mins >= s && mins < e : mins >= s || mins < e; // handles windows crossing midnight
}

function mergePolicy(partial?: Partial<ResourcePolicy>): ResourcePolicy {
  if (!partial) return structuredClone(DEFAULT_POLICY);
  return {
    global: { ...DEFAULT_POLICY.global, ...partial.global },
    workloads: { ...DEFAULT_POLICY.workloads, ...partial.workloads },
    pools: { ...DEFAULT_POLICY.pools, ...partial.pools },
    keyLimits: { ...DEFAULT_POLICY.keyLimits, ...partial.keyLimits },
    windows: { ...DEFAULT_POLICY.windows, ...partial.windows },
    aging: { ...DEFAULT_POLICY.aging, ...partial.aging },
  };
}

function safeParse(json: string): Record<string, unknown> {
  try {
    const v = JSON.parse(json) as unknown;
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

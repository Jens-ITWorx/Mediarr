import { randomUUID } from "node:crypto";
import type { Db } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import { parseRelease } from "@mediarr/release-engine";
import { candidateKey } from "./feeds.js";

/**
 * Release Push boundary (M32). An external candidate (autobrr, …) is EVIDENCE, never a trusted download
 * instruction: it flows through validate → normalize → identify → decision (effective policy) → safety
 * → accept or reject, with an explainable reason and full audit. A dry-run performs no acquisition. The
 * same normal decision path that governs feed items governs pushes — external tools cannot bypass it.
 */

export interface PushCandidate {
  source: string;
  title: string;
  downloadUrl?: string | null;
  magnetUrl?: string | null;
  infohash?: string | null;
  guid?: string | null;
  sizeBytes?: number | null;
  indexer?: string | null;
}

export interface PushResult {
  eventId: string;
  accepted: boolean;
  validation: "ok" | string;
  matched: string | null;
  score: number | null;
  reason: string;
  wouldAcquire: boolean;
  dryRun: boolean;
  acquisition: string | null;
  correlationId: string;
  replay?: boolean;
}

export interface ReleasePushDeps {
  db: Db;
  enqueue: (type: string, payload: unknown, options?: { idempotencyKey?: string; correlationId?: string }) => Promise<string>;
  /** effective minimum resolution for a matched resource (from the policy/representation), or null */
  minResolutionFor?: (resourceRef: string) => Promise<number | null>;
  defaultMinResolution?: number | null;
}

const SOURCE_WEIGHT: Record<string, number> = { remux: 500, bluray: 400, webdl: 300, webrip: 200, hdtv: 100, dvd: 80, sdtv: 40, cam: 5, telesync: 5, unknown: 0 };

export class ReleasePushService {
  constructor(private readonly deps: ReleasePushDeps) {}

  async ingest(candidate: PushCandidate, opts: { tokenId?: string | null; dryRun?: boolean; idempotencyKey?: string | null; correlationId?: string } = {}): Promise<PushResult> {
    const correlationId = opts.correlationId ?? randomUUID();
    const dryRun = opts.dryRun ?? false;
    const key = candidateKey({ infohash: candidate.infohash ?? null, guid: candidate.guid ?? null, title: candidate.title ?? "" });

    // replay/idempotency protection — a repeated push with the same key returns the prior outcome
    if (opts.idempotencyKey) {
      const prior = await this.deps.db.selectFrom("release_push_events").selectAll().where("idempotency_key", "=", opts.idempotencyKey).orderBy("received_at", "desc").executeTakeFirst();
      if (prior) return { eventId: prior.id, accepted: prior.accepted === 1, validation: prior.validation as "ok", matched: prior.identity_result, score: prior.policy_result ? (JSON.parse(prior.policy_result) as { score: number }).score : null, reason: prior.reason ?? "", wouldAcquire: prior.accepted === 1, dryRun: prior.dry_run === 1, acquisition: prior.acquisition_result, correlationId: prior.correlation_id, replay: true };
    }

    // validate
    if (!candidate.title || candidate.title.trim().length === 0) {
      return this.#record(candidate, key, opts, correlationId, dryRun, { validation: "invalid: missing title", matched: null, policy: null, accepted: false, reason: "missing title", acquisition: null });
    }

    // normalize + identify
    const parsed = parseRelease(candidate.title);
    const matched = await this.#match(parsed);
    if (!matched) {
      return this.#record(candidate, key, opts, correlationId, dryRun, { validation: "ok", matched: null, policy: null, accepted: false, reason: "no monitored item matches this release", acquisition: null });
    }

    // decision: effective minimum resolution + duplicate guard
    const min = (await this.deps.minResolutionFor?.(matched)) ?? this.deps.defaultMinResolution ?? null;
    const resolution = parsed.quality.resolution;
    const score = (resolution ?? 0) + (SOURCE_WEIGHT[parsed.quality.source] ?? 0);
    if (min != null && (resolution == null || resolution < min)) {
      return this.#record(candidate, key, opts, correlationId, dryRun, { validation: "ok", matched, policy: { score, decision: "below-min" }, accepted: false, reason: `quality below ${min}p minimum (release is ${resolution ?? "unknown"}p)`, acquisition: null });
    }
    const dup = await this.deps.db.selectFrom("feed_seen").select("candidate_key").where("candidate_key", "=", key).executeTakeFirst();
    if (dup) {
      return this.#record(candidate, key, opts, correlationId, dryRun, { validation: "ok", matched, policy: { score, decision: "duplicate" }, accepted: false, reason: "candidate already seen/acquired", acquisition: null });
    }

    // accept → enter the normal decision/acquisition flow (unless dry-run)
    let acquisition: string | null = null;
    if (!dryRun) {
      // V4-R1 — the enqueue is the ATOMIC reservation. Two concurrent identical pushes both reached the
      // duplicate SELECT above before either wrote `feed_seen`, so that check alone cannot prevent a
      // double search. Passing a deterministic JobEngine idempotency key keyed on the TARGET means the
      // DB `jobs_active_idempotency` unique index admits exactly ONE active acquire.search: the racing
      // loser catches the unique violation and is handed the WINNER's job id — so two concurrent pushes
      // yield exactly one logical search, and both audit rows record the same job. `feed_seen` is then
      // the durable "seen" record that short-circuits later (non-concurrent) repeats at the SELECT above.
      const jobId = await this.deps.enqueue("acquire.search", { resourceRef: matched }, { correlationId, idempotencyKey: `release-push:${matched}` });
      await this.deps.db.insertInto("feed_seen").values({ feed_id: "release-push", candidate_key: key, first_seen_at: nowIso() }).onConflict((oc) => oc.columns(["feed_id", "candidate_key"]).doNothing()).execute();
      acquisition = `queued acquire.search:${jobId}`;
    }
    return this.#record(candidate, key, opts, correlationId, dryRun, { validation: "ok", matched, policy: { score, decision: "accepted" }, accepted: true, reason: dryRun ? "would acquire (dry-run)" : "accepted — entered decision flow", acquisition });
  }

  /** Match a parsed release to a monitored movie or series episode (the same identity path as the feed). */
  async #match(parsed: ReturnType<typeof parseRelease>): Promise<string | null> {
    const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const target = norm(parsed.title);
    if (parsed.seasons.length > 0 && parsed.episodes.length > 0) {
      const series = await this.deps.db.selectFrom("series").select(["identity_id", "title"]).where("monitored", "=", 1).execute();
      const match = series.find((s) => norm(s.title) === target);
      if (!match) return null;
      const ep = await this.deps.db.selectFrom("episodes").select("identity_id").where("series_identity_id", "=", match.identity_id).where("season_number", "=", parsed.seasons[0]!).where("episode_number", "=", parsed.episodes[0]!).where("monitored", "=", 1).executeTakeFirst();
      return ep ? `episode:${ep.identity_id}` : null;
    }
    const movies = await this.deps.db.selectFrom("movies").select(["identity_id", "title", "year"]).where("monitored", "=", 1).execute();
    const candidates = movies.filter((m) => norm(m.title) === target);
    if (candidates.length === 0) return null;
    const byYear = parsed.year != null ? candidates.find((m) => m.year === parsed.year) : undefined;
    return `movie:${(byYear ?? candidates[0]!).identity_id}`;
  }

  async #record(
    candidate: PushCandidate,
    key: string,
    opts: { tokenId?: string | null; idempotencyKey?: string | null },
    correlationId: string,
    dryRun: boolean,
    r: { validation: string; matched: string | null; policy: { score: number; decision: string } | null; accepted: boolean; reason: string; acquisition: string | null }
  ): Promise<PushResult> {
    const id = randomUUID();
    await this.deps.db
      .insertInto("release_push_events")
      .values({ id, token_id: opts.tokenId ?? null, source: candidate.source, received_at: nowIso(), candidate: JSON.stringify(candidate), candidate_key: key, validation: r.validation, identity_result: r.matched, policy_result: r.policy ? JSON.stringify(r.policy) : null, accepted: r.accepted ? 1 : 0, reason: r.reason, acquisition_result: r.acquisition, dry_run: dryRun ? 1 : 0, correlation_id: correlationId, idempotency_key: opts.idempotencyKey ?? null })
      .execute();
    return { eventId: id, accepted: r.accepted, validation: r.validation as "ok", matched: r.matched, score: r.policy?.score ?? null, reason: r.reason, wouldAcquire: r.accepted, dryRun, acquisition: r.acquisition, correlationId };
  }
}

import { randomUUID } from "node:crypto";
import type { Db } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import { RepresentationProfileRepository } from "@mediarr/domain";
import type { HttpRequester } from "@mediarr/networking";
import {
  readArrGrabHistory,
  type ArrConnection,
  type DonorGrabEvent,
  type ShadowDonorApp,
} from "@mediarr/migration";
import { InteractiveSearchService } from "./interactive-search.js";
import { loadPolicyById } from "./policy.js";
import type { Runtime } from "./runtime.js";

export type ShadowComparisonStatus =
  | "same_release"
  | "different_release"
  | "mediarr_no_candidate"
  | "acquisition_blocked"
  | "unmapped"
  | "representation_ambiguous"
  | "error";

export interface ShadowComparisonItem {
  donorEventId: string;
  occurredAt: string;
  itemTitle: string | null;
  donorReleaseTitle: string;
  donorQuality: string | null;
  donorIndexer: string | null;
  resourceRef: string | null;
  representationSlot: string | null;
  status: ShadowComparisonStatus;
  reason: string;
  mediarr: {
    attemptId: string | null;
    snapshotId: string | null;
    winnerTitle: string | null;
    winnerQuality: string | null;
    winnerFormatScore: number | null;
    winnerIndexers: string[];
    donorCandidateSeen: boolean;
    donorCandidateAccepted: boolean | null;
    donorCandidateRejections: string[];
  };
}

export interface ShadowComparisonReport {
  version: 1;
  generatedAt: string;
  source: { app: ShadowDonorApp; version: string | null; location: string };
  requested: number;
  compared: number;
  counts: Record<ShadowComparisonStatus, number>;
  items: ShadowComparisonItem[];
}

interface ResolvedTarget {
  resourceRef: string;
  representationSlot: string | null;
  qualityProfileId: string | null;
}

/**
 * Shadow comparison deliberately reuses InteractiveSearchService and therefore the one SearchPlanner,
 * DecisionEngine, parser and policy implementation. It never calls acquireCandidate and never mutates
 * the donor. Persisted comparison reports contain only bounded release/decision evidence.
 */
export class ShadowDecisionComparisonService {
  readonly #search: InteractiveSearchService;
  readonly #profiles: RepresentationProfileRepository;

  constructor(
    private readonly db: Db,
    private readonly runtime: Runtime,
    private readonly http: HttpRequester
  ) {
    this.#search = new InteractiveSearchService(db, runtime);
    this.#profiles = new RepresentationProfileRepository(db);
  }

  async compare(
    connection: ArrConnection,
    requestedLimit: number,
    correlationId: string
  ): Promise<{ reportId: string; report: ShadowComparisonReport }> {
    if (connection.app !== "radarr" && connection.app !== "sonarr") {
      throw new Error("Shadow decision comparison supports Radarr and Sonarr only");
    }
    const limit = Math.max(1, Math.min(10, Math.trunc(requestedLimit)));
    const donorEvents = await readArrGrabHistory(this.http, connection, limit);
    const items: ShadowComparisonItem[] = [];
    for (const event of donorEvents) {
      items.push(await this.compareEvent(event, `${correlationId}:${event.id}`));
    }
    const counts = emptyCounts();
    for (const item of items) counts[item.status]++;
    const report: ShadowComparisonReport = {
      version: 1,
      generatedAt: nowIso(),
      source: donorEvents[0]?.source ?? {
        app: connection.app,
        version: null,
        location: connection.url.replace(/\/+$/, ""),
      },
      requested: limit,
      compared: items.length,
      counts,
      items,
    };
    const reportId = randomUUID();
    await this.db
      .insertInto("migration_reports")
      .values({
        id: reportId,
        source_app: connection.app,
        source_version: report.source.version,
        source_location: report.source.location,
        // `migration_reports.mode` is a TEXT column. The central generated TS union predates this
        // new report kind; isolate that compile-time lag here instead of mislabelling Shadow evidence
        // as an existing report mode. No database migration is required for a free-text value.
        mode: "shadow-decision-comparison" as never,
        plan: JSON.stringify(report),
        result: JSON.stringify({ counts: report.counts, compared: report.compared }),
        created_at: report.generatedAt,
        plan_hash: null,
      })
      .execute();
    await this.runtime.events.append("migration.shadow_compared", {
      correlationId,
      payload: {
        reportId,
        source: connection.app,
        compared: report.compared,
        same: counts.same_release,
        different: counts.different_release,
        reviewRequired:
          counts.unmapped + counts.representation_ambiguous + counts.error + counts.acquisition_blocked,
      },
    });
    return { reportId, report };
  }

  private async compareEvent(
    event: DonorGrabEvent,
    correlationId: string
  ): Promise<ShadowComparisonItem> {
    const base = baseItem(event);
    try {
      const resolved = await this.resolveTarget(event);
      if (resolved.status === "unmapped") {
        return { ...base, status: "unmapped", reason: resolved.reason };
      }
      if (resolved.status === "representation_ambiguous") {
        return {
          ...base,
          resourceRef: resolved.resourceRef,
          status: "representation_ambiguous",
          reason: resolved.reason,
        };
      }
      const policy = await loadPolicyById(this.db, resolved.qualityProfileId);
      const result = await this.#search.search(resolved.resourceRef, policy, {
        fresh: true,
        correlationId,
        representationTag: resolved.representationSlot,
        representationSlotKey: resolved.representationSlot,
      });
      if (!result) {
        return {
          ...base,
          resourceRef: resolved.resourceRef,
          representationSlot: resolved.representationSlot,
          status: "error",
          reason: "Mediarr could not resolve the mapped target for interactive evaluation.",
        };
      }
      if ("excluded" in result) {
        return {
          ...base,
          resourceRef: resolved.resourceRef,
          representationSlot: resolved.representationSlot,
          status: "acquisition_blocked",
          reason: result.excluded.reason,
        };
      }
      const decision = result.decision;
      const winner = decision.winner;
      const donorCandidate = decision.candidates.find(
        (candidate) => normalizeRelease(candidate.title) === normalizeRelease(event.sourceTitle)
      );
      const mediarr = {
        attemptId: result.attemptId,
        snapshotId: decision.snapshotId,
        winnerTitle: winner?.title ?? null,
        winnerQuality: winner?.quality ?? null,
        winnerFormatScore: winner?.formatScore ?? null,
        winnerIndexers: winner ? [...winner.indexers].slice(0, 8) : [],
        donorCandidateSeen: donorCandidate != null,
        donorCandidateAccepted: donorCandidate ? donorCandidate.accepted : null,
        donorCandidateRejections: donorCandidate ? donorCandidate.rejections.slice(0, 12) : [],
      };
      if (!winner) {
        return {
          ...base,
          resourceRef: resolved.resourceRef,
          representationSlot: resolved.representationSlot,
          status: "mediarr_no_candidate",
          reason: donorCandidate
            ? donorCandidate.rejections[0] ??
              "Mediarr found the donor release but would not accept it."
            : "Mediarr found no currently acceptable candidate for this mapped target.",
          mediarr,
        };
      }
      const same = normalizeRelease(winner.title) === normalizeRelease(event.sourceTitle);
      return {
        ...base,
        resourceRef: resolved.resourceRef,
        representationSlot: resolved.representationSlot,
        status: same ? "same_release" : "different_release",
        reason: same
          ? "Mediarr currently selects the same release title as the donor grab."
          : donorCandidate?.accepted
            ? "The donor release is acceptable, but Mediarr currently ranks another candidate higher."
            : donorCandidate
              ? donorCandidate.rejections[0] ?? "Mediarr currently rejects the donor release."
              : "The donor release is not in Mediarr's current candidate set and Mediarr selects another release.",
        mediarr,
      };
    } catch (error) {
      return {
        ...base,
        status: "error",
        reason: error instanceof Error ? bounded(error.message, 500) : "Shadow evaluation failed.",
      };
    }
  }

  private async resolveTarget(event: DonorGrabEvent): Promise<
    | ({ status: "mapped" } & ResolvedTarget)
    | { status: "unmapped"; reason: string }
    | { status: "representation_ambiguous"; resourceRef: string; reason: string }
  > {
    if (!event.externalId) {
      return { status: "unmapped", reason: "The donor event has no stable provider identity." };
    }
    if (event.app === "radarr") {
      const alias = await this.db
        .selectFrom("external_aliases")
        .select("identity_id")
        .where("provider", "=", "tmdb")
        .where("namespace", "=", "movie")
        .where("value", "=", event.externalId)
        .executeTakeFirst();
      if (!alias) {
        return {
          status: "unmapped",
          reason: `No Mediarr movie is linked to TMDB ${event.externalId}.`,
        };
      }
      const movie = await this.db
        .selectFrom("movies")
        .select("representation_profile_id")
        .where("identity_id", "=", alias.identity_id)
        .executeTakeFirst();
      if (!movie) return { status: "unmapped", reason: "The mapped movie no longer exists." };
      return this.resolveRepresentation(
        `movie:${alias.identity_id}`,
        "movie",
        movie.representation_profile_id,
        event.quality
      );
    }

    const seriesAlias = await this.db
      .selectFrom("external_aliases")
      .select("identity_id")
      .where("provider", "=", "tvdb")
      .where("namespace", "=", "series")
      .where("value", "=", event.externalId)
      .executeTakeFirst();
    if (!seriesAlias || event.season == null || event.episode == null) {
      return {
        status: "unmapped",
        reason: seriesAlias
          ? "The donor grab cannot be mapped to one season/episode."
          : `No Mediarr series is linked to TVDB ${event.externalId}.`,
      };
    }
    const episode = await this.db
      .selectFrom("episodes")
      .select("identity_id")
      .where("series_identity_id", "=", seriesAlias.identity_id)
      .where("season_number", "=", event.season)
      .where("episode_number", "=", event.episode)
      .executeTakeFirst();
    if (!episode) {
      return {
        status: "unmapped",
        reason: `Mediarr has no S${String(event.season).padStart(2, "0")}E${String(event.episode).padStart(2, "0")} for the mapped series.`,
      };
    }
    const series = await this.db
      .selectFrom("series")
      .select("representation_profile_id")
      .where("identity_id", "=", seriesAlias.identity_id)
      .executeTakeFirst();
    return this.resolveRepresentation(
      `episode:${episode.identity_id}`,
      "series",
      series?.representation_profile_id ?? null,
      event.quality
    );
  }

  private async resolveRepresentation(
    resourceRef: string,
    domain: "movie" | "series",
    assignedProfileId: string | null,
    donorQuality: string | null
  ): Promise<
    | ({ status: "mapped" } & ResolvedTarget)
    | { status: "representation_ambiguous"; resourceRef: string; reason: string }
  > {
    const profile = await this.#profiles.resolveForItem(domain, assignedProfileId);
    if (!profile || profile.slots.length === 0) {
      return {
        status: "mapped",
        resourceRef,
        representationSlot: null,
        qualityProfileId: null,
      };
    }
    if (profile.slots.length === 1) {
      const slot = profile.slots[0]!;
      return {
        status: "mapped",
        resourceRef,
        representationSlot: slot.key,
        qualityProfileId: slot.qualityProfileId,
      };
    }
    const wanted = qualityClass(donorQuality);
    if (!wanted) {
      return {
        status: "representation_ambiguous",
        resourceRef,
        reason: `The mapped item has ${profile.slots.length} representation slots and donor quality does not identify one safely.`,
      };
    }
    const matches = profile.slots.filter((slot) => slotMatches(slot, wanted));
    if (matches.length !== 1) {
      return {
        status: "representation_ambiguous",
        resourceRef,
        reason: `Donor quality ${donorQuality ?? "unknown"} maps to ${matches.length} of ${profile.slots.length} representation slots; review is required.`,
      };
    }
    const slot = matches[0]!;
    return {
      status: "mapped",
      resourceRef,
      representationSlot: slot.key,
      qualityProfileId: slot.qualityProfileId,
    };
  }
}

function baseItem(event: DonorGrabEvent): ShadowComparisonItem {
  return {
    donorEventId: event.id,
    occurredAt: event.occurredAt,
    itemTitle: event.itemTitle,
    donorReleaseTitle: event.sourceTitle,
    donorQuality: event.quality,
    donorIndexer: event.indexer,
    resourceRef: null,
    representationSlot: null,
    status: "unmapped",
    reason: "Not evaluated.",
    mediarr: {
      attemptId: null,
      snapshotId: null,
      winnerTitle: null,
      winnerQuality: null,
      winnerFormatScore: null,
      winnerIndexers: [],
      donorCandidateSeen: false,
      donorCandidateAccepted: null,
      donorCandidateRejections: [],
    },
  };
}

function emptyCounts(): Record<ShadowComparisonStatus, number> {
  return {
    same_release: 0,
    different_release: 0,
    mediarr_no_candidate: 0,
    acquisition_blocked: 0,
    unmapped: 0,
    representation_ambiguous: 0,
    error: 0,
  };
}

function normalizeRelease(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function bounded(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

type QualityClass = "uhd" | "1080" | "720" | "sd";

function qualityClass(quality: string | null): QualityClass | null {
  const q = quality?.toLowerCase() ?? "";
  if (/2160|4k|uhd/.test(q)) return "uhd";
  if (/1080/.test(q)) return "1080";
  if (/720/.test(q)) return "720";
  if (/480|576|sd\b/.test(q)) return "sd";
  return null;
}

function slotMatches(
  slot: { key: string; label: string; clientTag: string | null },
  quality: QualityClass
): boolean {
  const value = `${slot.key} ${slot.label} ${slot.clientTag ?? ""}`.toLowerCase();
  if (quality === "uhd") return /2160|4k|uhd/.test(value);
  if (quality === "1080") return /1080/.test(value) || (/\bhd\b/.test(value) && !/uhd/.test(value));
  if (quality === "720") return /720/.test(value);
  return /480|576|\bsd\b/.test(value);
}

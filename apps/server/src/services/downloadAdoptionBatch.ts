import type { ApiMessageDescriptor, LocalizedApplicationMessage } from "@mediarr/contracts/core";
import { successMessage, successDescriptor } from "@mediarr/contracts/success-messages";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash, randomUUID } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, nowIso, sql, type Db, type DownloadAdoptionBatchItemState } from "@mediarr/database";
import { RepresentationProfileRepository } from "@mediarr/domain";
import { parseRelease } from "@mediarr/release-engine";
import {
  DownloadAdoptionService,
  parseAdoptionResourceRef,
  adoptionEvidenceHash,
  adoptionReasonCode,
  registerDownloadAdoption,
  type DownloadAdoptionInput,
} from "./downloadAdoption.js";

/**
 * Ledger #219 — batch adoption of existing torrent/queue jobs.
 *
 * Propose is read-only toward media, clients and acquisition: it writes only the batch rows.
 * `DownloadAdoptionService.inspect` is the single evidence path for every proposal, resolve and
 * apply, so a batch never accepts weaker evidence than the explicit one-job workflow.
 *
 * Owner decision 2026-10-29 (DECISION_LOG): video jobs (movies, single episodes, season and
 * multi-season packs) are auto-proposed only with exactly one candidate that passes inspection;
 * book and audiobook jobs always go to operator review. Ambiguity is never auto-picked.
 */

const digest = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export const BATCH_JOB_LIMIT = 100;
const CLIENT_LIMIT = 100;
const CANDIDATE_LIMIT = 10;
/** A coarse-year lookup must be completely scanned within this bound or stay in review. */
export const TITLE_SCAN_LIMIT = 500;
const TITLE_BATCH_ROW_BUDGET = 5000;
const TITLE_BATCH_CHARACTER_BUDGET = 2 * 1024 * 1024;
const MAX_TITLE_LENGTH = 8192;
/** A batch must be applied within this window of its last proposal/review; then propose again. */
export const BATCH_TTL_MS = 10 * 60_000;
const isExpired = (updatedAt: string): boolean =>
  !(Date.now() - Date.parse(updatedAt) <= BATCH_TTL_MS);

export type BatchReasonCode =
  | "zero-candidates"
  | "title-scan-budget"
  | "multi-candidates"
  | "occupied"
  | "pack-unpinned"
  | "unsupported-domain"
  | "book-review-required"
  | "audiobook-review-required"
  | "multi-episode-unsupported"
  | "stale"
  | "conflicting-proposal"
  | string;

export type ObservedDomain = "video" | "book" | "audiobook" | "music" | "unknown";

export interface BatchCandidate {
  resourceRef: string;
  representationSlotId: string | null;
  slotKey: string;
  title: string;
  /** inspection outcome at proposal/review time */
  viable: boolean;
  blocker: string | null;
}

export interface BatchItemView {
  id: string;
  observationId: string;
  clientId: string;
  externalId: string;
  releaseTitle: string | null;
  clientName: string | null;
  domain: ObservedDomain;
  state: DownloadAdoptionBatchItemState;
  resourceRef: string | null;
  representationSlotId: string | null;
  slotKey: string | null;
  candidates: BatchCandidate[];
  reasonCodes: string[];
  grabId: string | null;
  updatedAt: string;
}

export interface BatchView {
  id: string;
  status: "proposed" | "applying" | "done" | "cancelled";
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  evidenceHash: string;
  truncated: boolean;
  counts: Record<DownloadAdoptionBatchItemState, number>;
  items: BatchItemView[];
  notice: string;
  noticeMessage?: ApiMessageDescriptor | undefined;
}

export interface BatchApplyResult {
  itemId: string;
  outcome: "adopted" | "failed" | "skipped";
  grabId: string | null;
  reasonCode: string | null;
  message: string | null;
  displayMessage?: ApiMessageDescriptor | undefined;
}

const normalizeTitle = (value: string): string => {
  const normalized = value
    .replace(/['’‘ʼʻ＇`´]/gu, "")
    .normalize("NFKD")
    // Fold Latin accents, including combining marks outside the basic block. Non-Latin marks
    // can change the actual word (e.g. Japanese voicing), so retain them for exact matching.
    .replace(/(?<=\p{Script=Latin})\p{M}+/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, " ")
    .trim();
  return /[\p{L}\p{N}]/u.test(normalized) ? normalized : "";
};

type TitleKind = "movies" | "series";
interface CatalogTitle {
  identity_id: string; title: string; year: number | null;
  representation_profile_id: string | null; normalizedTitle: string;
}
type TitleCatalog = Map<string, CatalogTitle[] | null>;
const catalogKey = (kind: TitleKind, year: number | null) => `${kind}:${year ?? "*"}`;
function releaseScope(title: string) {
  const parsed = parseRelease(title);
  const kind: TitleKind = parsed.seasons.length || parsed.episodes.length || parsed.isCompleteSeries || parsed.isFullSeason || parsed.isMultiSeason || parsed.airDate
    ? "series" : "movies";
  return { parsed, kind };
}

/** One consistent, request-local catalog. Count coarse year scopes before fetching any titles;
 * only complete scopes may establish uniqueness. Raw ASCII LIKE filters cannot prove that an
 * accented/apostrophised canonical spelling is absent. All title normalization happens once.
 */
async function titleCatalog(db: Db, releaseTitles: readonly string[]): Promise<TitleCatalog> {
  const load = async (connection: Db): Promise<TitleCatalog> => {
    const requested = new Map<TitleKind, Set<number | null>>();
    for (const title of releaseTitles) {
      if (title.length > MAX_TITLE_LENGTH) continue;
      const { parsed, kind } = releaseScope(title);
      if (!normalizeTitle(parsed.title) || (kind === "series" && ((parsed.isCompleteSeries && !parsed.seasons.length) || parsed.episodes.length > 1))) continue;
      const years = requested.get(kind) ?? new Set<number | null>();
      years.add(parsed.year); requested.set(kind, years);
    }
    const result: TitleCatalog = new Map();
    let rowsRemaining = TITLE_BATCH_ROW_BUDGET, charactersRemaining = TITLE_BATCH_CHARACTER_BUDGET;
    for (const [kind, years] of requested) {
      for (const year of years) result.set(catalogKey(kind, year), null);
      const summary = await connection.selectFrom(kind).select((eb) => [
        eb.fn.countAll<number>().as("total"), eb.fn.count<number>("year").as("dated"),
      ]).where("monitored", "=", 1).executeTakeFirstOrThrow();
      const total = Number(summary.total), unknown = total - Number(summary.dated);
      if (!Number.isSafeInteger(total) || !Number.isSafeInteger(unknown)) continue;
      const all = total <= TITLE_SCAN_LIMIT && total <= rowsRemaining;
      const selected = new Set<number>();
      let planned = all ? total : 0;
      if (!all) {
        const dated = [...years].filter((year): year is number => year !== null);
        const counts = dated.length ? await connection.selectFrom(kind).select((eb) => ["year", eb.fn.countAll<number>().as("n")])
          .where("monitored", "=", 1).where("year", "in", dated).groupBy("year").execute() : [];
        for (const year of dated) {
          const count = Number(counts.find((row) => row.year === year)?.n ?? 0);
          const next = planned + count + (selected.size ? 0 : unknown);
          if (!Number.isSafeInteger(count) || count + unknown > TITLE_SCAN_LIMIT || next > rowsRemaining) continue;
          selected.add(year); planned = next;
        }
        if (!selected.size) continue;
      }
      const rows: CatalogTitle[] = [];
      let after: string | null = null, complete = false;
      for (;;) {
        let query = connection.selectFrom(kind).select([
          "identity_id", sql<string>`substr(title, 1, ${MAX_TITLE_LENGTH + 1})`.as("title"), "year", "representation_profile_id",
        ]).where("monitored", "=", 1);
        if (!all) query = query.where((eb) => eb.or([eb("year", "in", [...selected]), eb("year", "is", null)]));
        if (after) query = query.where("identity_id", ">", after);
        const page = await query.orderBy("identity_id").limit(Math.min(200, rowsRemaining + 1)).execute();
        let refused = false;
        for (const row of page) {
          if (rowsRemaining <= 0 || row.title.length > MAX_TITLE_LENGTH || row.title.length > charactersRemaining) {
            refused = true; break;
          }
          rowsRemaining--; charactersRemaining -= row.title.length;
          rows.push({ ...row, normalizedTitle: normalizeTitle(row.title) });
        }
        if (refused) break;
        if (page.length < 200) { complete = true; break; }
        after = page.at(-1)!.identity_id;
      }
      if (!complete) continue; // an unseen normalized duplicate must never turn into a false single
      for (const year of years) if (all || (year !== null && selected.has(year)))
        result.set(catalogKey(kind, year), rows.filter((row) => year === null || row.year === null || row.year === year));
    }
    return result;
  };
  if (db.isTransaction) return load(db);
  const transaction = db.transaction();
  return (isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction).execute(load);
}

/**
 * Coarse domain hint from client category/tags and the release name. A false book/audiobook/music
 * hint only routes a job to review (safe direction); it never auto-proposes anything.
 */
export function detectObservedDomain(job: {
  name: string;
  category: string | null;
  tags: string | null;
}): ObservedDomain {
  if (job.name.length > MAX_TITLE_LENGTH) return "unknown";
  const labels = `${job.category ?? ""} ${job.tags ?? ""}`.toLowerCase();
  const name = job.name.toLowerCase();
  if (
    /audio-?books?|audible|audiobookshelf/.test(labels) ||
    /\bm4b\b|\baudiobook\b|\bunabridged\b/.test(name)
  )
    return "audiobook";
  if (
    /\b(e-?books?|books?|readarr|calibre|comics?|kapowarr|mylar)\b/.test(labels) ||
    /\b(epub|mobi|azw3?|cbz|cbr)\b/.test(name)
  )
    return "book";
  const parsed = parseRelease(job.name);
  const video =
    parsed.quality.resolution !== null ||
    parsed.quality.source !== "unknown" ||
    parsed.seasons.length > 0 ||
    /\b(radarr|sonarr|movies?|tv|series|shows?|anime|whisparr)\b/.test(labels);
  if (video) return "video";
  if (
    /\b(music|lidarr|audio|albums?)\b/.test(labels) ||
    /\b(flac|mp3|320kbps|24bit|16bit|discography|lossless|alac)\b/.test(name)
  )
    return "music";
  return "unknown";
}

const emptyCounts = (): Record<DownloadAdoptionBatchItemState, number> => ({
  proposed: 0,
  needs_review: 0,
  approved: 0,
  adopted: 0,
  failed: 0,
  dismissed: 0,
  released: 0,
});

function conflict(message: ConstructorParameters<typeof AppError>[1], reasonCode: string): never {
  throw new AppError(ErrorCode.CONFLICT, message, 409, { reasonCode });
}

export class DownloadAdoptionBatchService {
  private readonly single: DownloadAdoptionService;
  constructor(private readonly db: Db) {
    this.single = new DownloadAdoptionService(db);
  }

  /** Bounded candidate targets for a release title. Read-only; never a choice. */
  async candidatesFor(releaseTitle: string): Promise<{
    candidates: Omit<BatchCandidate, "viable" | "blocker">[];
    reasons: BatchReasonCode[];
  }> {
    return this.candidatesWithCatalog(releaseTitle, await titleCatalog(this.db, [releaseTitle]));
  }

  private async candidatesWithCatalog(releaseTitle: string, catalog: TitleCatalog): Promise<{
    candidates: Omit<BatchCandidate, "viable" | "blocker">[]; reasons: BatchReasonCode[];
  }> {
    if (releaseTitle.length > MAX_TITLE_LENGTH) return { candidates: [], reasons: ["title-scan-budget"] };
    const { parsed, kind } = releaseScope(releaseTitle);
    const wanted = normalizeTitle(parsed.title);
    if (!wanted) return { candidates: [], reasons: ["zero-candidates"] };
    const isSeries =
      parsed.seasons.length > 0 ||
      parsed.episodes.length > 0 ||
      parsed.isCompleteSeries ||
      parsed.isFullSeason ||
      parsed.isMultiSeason ||
      parsed.airDate !== null;
    if (!isSeries) {
      const scanned = catalog.get(catalogKey(kind, parsed.year));
      if (!scanned) return { candidates: [], reasons: ["title-scan-budget"] };
      const movies = scanned.filter(
        (movie) =>
          movie.normalizedTitle === wanted &&
          (parsed.year === null || movie.year === null || movie.year === parsed.year)
      );
      if (movies.length === 0) return { candidates: [], reasons: ["zero-candidates"] };
      const reps = await this.db
        .selectFrom("movie_representations")
        .innerJoin("movie_editions", "movie_editions.id", "movie_representations.edition_id")
        .select([
          "movie_representations.id",
          "movie_representations.slot_key",
          "movie_editions.movie_identity_id as movieId",
        ])
        .where(
          "movie_editions.movie_identity_id",
          "in",
          movies.map((movie) => movie.identity_id)
        )
        .where("movie_representations.monitored", "=", 1)
        .orderBy("movie_editions.movie_identity_id")
        .orderBy("movie_representations.id")
        .limit(CANDIDATE_LIMIT)
        .execute();
      const titles = new Map(movies.map((movie) => [movie.identity_id, movie]));
      const candidates = reps.map((rep) => {
        const movie = titles.get(rep.movieId)!;
        return {
          resourceRef: `movie:${rep.movieId}`,
          representationSlotId: rep.id,
          slotKey: rep.slot_key,
          title: movie.year ? `${movie.title} (${movie.year})` : movie.title,
        };
      });
      return { candidates, reasons: candidates.length ? [] : ["zero-candidates"] };
    }
    if (parsed.isCompleteSeries && parsed.seasons.length === 0)
      return { candidates: [], reasons: ["pack-unpinned"] };
    if (parsed.episodes.length > 1)
      return { candidates: [], reasons: ["multi-episode-unsupported"] };
    const scannedSeries = catalog.get(catalogKey(kind, parsed.year));
    if (!scannedSeries) return { candidates: [], reasons: ["title-scan-budget"] };
    const series = scannedSeries.filter(
      (row) =>
        row.normalizedTitle === wanted &&
        (parsed.year === null || row.year === null || row.year === parsed.year)
    );
    if (series.length === 0) return { candidates: [], reasons: ["zero-candidates"] };
    const candidates: Omit<BatchCandidate, "viable" | "blocker">[] = [];
    if (parsed.episodes.length === 1 && parsed.seasons.length === 1) {
      const episodes = await this.db
        .selectFrom("episodes")
        .select(["identity_id", "series_identity_id", "title"])
        .where(
          "series_identity_id",
          "in",
          series.map((row) => row.identity_id)
        )
        .where("season_number", "=", parsed.seasons[0]!)
        .where("episode_number", "=", parsed.episodes[0]!)
        .orderBy("identity_id")
        .execute();
      if (episodes.length === 0) return { candidates: [], reasons: ["zero-candidates"] };
      const reps = await this.db
        .selectFrom("episode_representations")
        .select(["id", "episode_identity_id", "slot_key"])
        .where(
          "episode_identity_id",
          "in",
          episodes.map((episode) => episode.identity_id)
        )
        .where("monitored", "=", 1)
        .orderBy("episode_identity_id")
        .orderBy("id")
        .limit(CANDIDATE_LIMIT)
        .execute();
      const label = `S${String(parsed.seasons[0]).padStart(2, "0")}E${String(parsed.episodes[0]).padStart(2, "0")}`;
      for (const rep of reps) {
        const episode = episodes.find((row) => row.identity_id === rep.episode_identity_id)!;
        const owner = series.find((row) => row.identity_id === episode.series_identity_id)!;
        candidates.push({
          resourceRef: `episode:${rep.episode_identity_id}`,
          representationSlotId: rep.id,
          slotKey: rep.slot_key,
          title: `${owner.title} — ${label}${episode.title ? ` — ${episode.title}` : ""}`,
        });
      }
      return { candidates, reasons: candidates.length ? [] : ["zero-candidates"] };
    }
    if (parsed.episodes.length > 0 || parsed.seasons.length === 0)
      return { candidates: [], reasons: ["zero-candidates"] };
    const seasons = [...new Set(parsed.seasons)].sort((a, b) => a - b);
    const contiguous = seasons.every(
      (season, index) => index === 0 || season === seasons[index - 1]! + 1
    );
    if (!contiguous) return { candidates: [], reasons: ["pack-unpinned"] };
    const from = seasons[0]!;
    const to = seasons[seasons.length - 1]!;
    const profiles = new RepresentationProfileRepository(this.db);
    for (const owner of series) {
      const profile = owner.representation_profile_id
        ? await profiles.get(owner.representation_profile_id)
        : await profiles.defaultFor("series");
      const resourceRef =
        from === to
          ? `season:${owner.identity_id}:${from}`
          : `seasons:${owner.identity_id}:${from}-${to}`;
      for (const slot of profile?.slots ?? []) {
        candidates.push({
          resourceRef,
          representationSlotId: null,
          slotKey: slot.key,
          title: `${owner.title} — ${from === to ? `Season ${from}` : `Seasons ${from}–${to}`}`,
        });
        if (candidates.length >= CANDIDATE_LIMIT) break;
      }
    }
    return { candidates, reasons: candidates.length ? [] : ["zero-candidates"] };
  }

  private async evaluate(
    base: Pick<DownloadAdoptionInput, "observationId" | "clientId" | "externalId">,
    candidate: Omit<BatchCandidate, "viable" | "blocker">
  ): Promise<
    { viable: true; evidenceHash: string; claims: string[] } | { viable: false; blocker: string }
  > {
    try {
      const facts = await this.single.inspect(toInput(base, candidate));
      // what this adoption would own: a pack claims every pinned episode of its slot
      const claims = (facts.pack?.episodeRefs ?? [candidate.resourceRef]).map(
        (ref) => `${ref}|${facts.slot.key}`
      );
      return { viable: true, evidenceHash: adoptionEvidenceHash(facts), claims };
    } catch (error) {
      const code = adoptionReasonCode(error);
      if (!code) throw error;
      return { viable: false, blocker: code };
    }
  }

  /** Read-only classification of every currently observed unowned job into a new batch. */
  async propose(createdBy: string | null): Promise<BatchView> {
    const clients = await this.db
      .selectFrom("download_clients")
      .select("id")
      .where("enabled", "=", 1)
      .orderBy("id")
      .limit(CLIENT_LIMIT)
      .execute();
    const jobs = clients.length
      ? await this.db
          .selectFrom("download_client_observed_jobs")
          .select(["id", "client_id", "external_id", "name", "category", "tags"])
          .where(
            "client_id",
            "in",
            clients.map((client) => client.id)
          )
          .where("gone_at", "is", null)
          .where("grab_id", "is", null)
          .where("ownership", "<>", "mediarr")
          .orderBy("last_seen_at", "desc")
          .orderBy("id", "asc")
          .limit(BATCH_JOB_LIMIT + 1)
          .execute()
      : [];
    const truncated = jobs.length > BATCH_JOB_LIMIT;
    const catalog = await titleCatalog(this.db, jobs.slice(0, BATCH_JOB_LIMIT)
      .filter((job) => ["video", "unknown"].includes(detectObservedDomain(job))).map((job) => job.name));
    const batchId = randomUUID();
    const now = nowIso();
    const rows: {
      id: string;
      batch_id: string;
      observation_id: string;
      client_id: string;
      external_id: string;
      state: DownloadAdoptionBatchItemState;
      resource_ref: string | null;
      representation_slot_id: string | null;
      slot_key: string | null;
      candidates_json: string;
      reason_codes: string;
      evidence_hash: string | null;
      grab_id: string | null;
      idempotency_key: string;
      updated_at: string;
    }[] = [];
    const claimsByRow = new Map<number, string[]>();
    for (const job of jobs.slice(0, BATCH_JOB_LIMIT)) {
      const base = { observationId: job.id, clientId: job.client_id, externalId: job.external_id };
      const domain = detectObservedDomain(job);
      let state: DownloadAdoptionBatchItemState = "needs_review";
      let reasons: string[] = [];
      let candidates: BatchCandidate[] = [];
      let chosen: (BatchCandidate & { evidenceHash: string; claims: string[] }) | null = null;
      if (domain === "book" || domain === "audiobook") {
        reasons = [`${domain}-review-required`];
      } else if (domain === "music") {
        reasons = ["unsupported-domain"];
      } else {
        const found = await this.candidatesWithCatalog(job.name, catalog);
        reasons = [...found.reasons];
        for (const candidate of found.candidates) {
          const outcome = await this.evaluate(base, candidate);
          candidates.push({
            ...candidate,
            viable: outcome.viable,
            blocker: outcome.viable ? null : outcome.blocker,
          });
          if (found.candidates.length === 1 && outcome.viable)
            chosen = {
              ...candidates[0]!,
              evidenceHash: outcome.evidenceHash,
              claims: outcome.claims,
            };
        }
        if (candidates.length > 1) reasons = ["multi-candidates"];
        else if (candidates.length === 1 && !chosen) reasons = [candidates[0]!.blocker ?? "stale"];
        if (chosen) {
          state = "proposed";
          reasons = [];
        }
      }
      candidates = candidates.slice(0, CANDIDATE_LIMIT);
      if (chosen) claimsByRow.set(rows.length, chosen.claims);
      rows.push({
        id: randomUUID(),
        batch_id: batchId,
        observation_id: job.id,
        client_id: job.client_id,
        external_id: job.external_id,
        state,
        resource_ref: chosen?.resourceRef ?? null,
        representation_slot_id: chosen?.representationSlotId ?? null,
        slot_key: chosen?.slotKey ?? null,
        candidates_json: JSON.stringify(candidates),
        reason_codes: JSON.stringify(reasons),
        evidence_hash: chosen?.evidenceHash ?? null,
        grab_id: null,
        idempotency_key: `adoption-batch:${batchId}:${digest({ observationId: job.id })}`,
        updated_at: now,
      });
    }
    // Two proposals that would own the same movie/episode slot (e.g. a season pack and an
    // overlapping multi-season pack, or the same release on two clients) are both ambiguous.
    const owners = new Map<string, number[]>();
    for (const [index, claims] of claimsByRow)
      for (const claim of claims) owners.set(claim, [...(owners.get(claim) ?? []), index]);
    for (const indexes of owners.values()) {
      if (indexes.length < 2) continue;
      for (const index of indexes) {
        const row = rows[index]!;
        row.state = "needs_review";
        row.resource_ref = null;
        row.representation_slot_id = null;
        row.slot_key = null;
        row.evidence_hash = null;
        row.reason_codes = JSON.stringify(["conflicting-proposal"]);
      }
    }
    const evidenceHash = digest({
      truncated,
      items: rows.map((row) => [
        row.observation_id,
        row.state,
        row.evidence_hash,
        row.reason_codes,
        row.candidates_json,
      ]),
    });
    await this.db.transaction().execute(async (trx) => {
      await trx
        .insertInto("download_adoption_batches")
        .values({
          id: batchId,
          created_by: createdBy,
          status: rows.some((row) => row.state === "proposed" || row.state === "needs_review")
            ? "proposed"
            : "done",
          created_at: now,
          updated_at: now,
          evidence_hash: evidenceHash,
        })
        .execute();
      for (const row of rows)
        await trx.insertInto("download_adoption_batch_items").values(row).execute();
    });
    return this.get(batchId, truncated);
  }

  async get(batchId: string, truncated = false): Promise<BatchView> {
    const batch = await this.db
      .selectFrom("download_adoption_batches")
      .selectAll()
      .where("id", "=", batchId)
      .executeTakeFirst();
    if (!batch) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.unknown_adoption_batch_d5fb305df4"), 404);
    const items = await this.db
      .selectFrom("download_adoption_batch_items")
      .leftJoin(
        "download_client_observed_jobs",
        "download_client_observed_jobs.id",
        "download_adoption_batch_items.observation_id"
      )
      .leftJoin(
        "download_clients",
        "download_clients.id",
        "download_adoption_batch_items.client_id"
      )
      .selectAll("download_adoption_batch_items")
      .select([
        "download_client_observed_jobs.name as releaseTitle",
        "download_client_observed_jobs.category as category",
        "download_client_observed_jobs.tags as tags",
        "download_clients.name as clientName",
      ])
      .where("download_adoption_batch_items.batch_id", "=", batchId)
      .orderBy("download_adoption_batch_items.observation_id")
      .execute();
    const counts = emptyCounts();
    const views = items.map((item) => {
      counts[item.state] += 1;
      return {
        id: item.id,
        observationId: item.observation_id,
        clientId: item.client_id,
        externalId: item.external_id,
        releaseTitle: item.releaseTitle ?? null,
        clientName: item.clientName ?? null,
        domain: item.releaseTitle
          ? detectObservedDomain({
              name: item.releaseTitle,
              category: item.category ?? null,
              tags: item.tags ?? null,
            })
          : "unknown",
        state: item.state,
        resourceRef: item.resource_ref,
        representationSlotId: item.representation_slot_id,
        slotKey: item.slot_key,
        candidates: JSON.parse(item.candidates_json) as BatchCandidate[],
        reasonCodes: JSON.parse(item.reason_codes) as string[],
        grabId: item.grab_id,
        updatedAt: item.updated_at,
      } satisfies BatchItemView;
    });
    return {
      id: batch.id,
      status: batch.status,
      createdAt: batch.created_at,
      updatedAt: batch.updated_at,
      // the earliest evidence expiry of an open item (auto-proposals are never refreshed by reviews)
      expiresAt: new Date(
        Math.min(
          ...items
            .filter((item) => item.state === "proposed" || item.state === "approved")
            .map((item) => Date.parse(item.updated_at)),
          ...(items.some((item) => item.state === "proposed" || item.state === "approved")
            ? []
            : [Date.parse(batch.created_at)])
        ) + BATCH_TTL_MS
      ).toISOString(),
      evidenceHash: batch.evidence_hash,
      truncated,
      counts,
      items: views,
      notice:
        "Proposals register local ownership only. Applying never changes a download client, enqueues work or moves files. Ambiguous, occupied, book and audiobook jobs always need your review.",
      noticeMessage: successDescriptor("successMessage.adoption.notice"),
    };
  }

  private async item(batchId: string, itemId: string) {
    const item = await this.db
      .selectFrom("download_adoption_batch_items")
      .selectAll()
      .where("id", "=", itemId)
      .where("batch_id", "=", batchId)
      .executeTakeFirst();
    if (!item) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.unknown_adoption_batch_item_f4e97f5bd5"), 404);
    return item;
  }

  private async openBatch(batchId: string) {
    const batch = await this.db
      .selectFrom("download_adoption_batches")
      .selectAll()
      .where("id", "=", batchId)
      .executeTakeFirst();
    if (!batch) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.unknown_adoption_batch_d5fb305df4"), 404);
    return batch;
  }

  /** What an item would own: every pinned episode of a pack, or the exact movie/episode, per slot. */
  private async claimsFor(db: Db, resourceRef: string, slotKey: string | null): Promise<string[]> {
    const ref = parseAdoptionResourceRef(resourceRef);
    if (ref && (ref.kind === "season" || ref.kind === "seasons")) {
      const episodes = await db
        .selectFrom("episodes")
        .select("identity_id")
        .where("series_identity_id", "=", ref.seriesId)
        .where("season_number", ">=", ref.from)
        .where("season_number", "<=", ref.to)
        .where("monitored", "=", 1)
        .execute();
      return episodes.map((episode) => `episode:${episode.identity_id}|${slotKey ?? ""}`);
    }
    return [`${resourceRef}|${slotKey ?? ""}`];
  }

  /** Ids of the other open (proposed/approved) items of the batch whose claims overlap `claims`. */
  private async overlapping(
    db: Db,
    batchId: string,
    itemId: string,
    claims: string[]
  ): Promise<string[]> {
    const others = await db
      .selectFrom("download_adoption_batch_items")
      .select(["id", "resource_ref", "slot_key"])
      .where("batch_id", "=", batchId)
      .where("id", "<>", itemId)
      .where("state", "in", ["proposed", "approved"])
      .where("resource_ref", "is not", null)
      .execute();
    const mine = new Set(claims);
    const hits: string[] = [];
    for (const other of others) {
      const theirs = await this.claimsFor(db, other.resource_ref!, other.slot_key);
      if (theirs.some((claim) => mine.has(claim))) hits.push(other.id);
    }
    return hits;
  }

  /**
   * Operator review of one item: pick one of its listed candidates (re-inspected now) or dismiss.
   * A picked candidate that fails inspection, or that overlaps another open item of the batch,
   * stays in review with the current reason. The item row is claimed before it is re-read.
   */
  async resolve(
    batchId: string,
    itemId: string,
    decision:
      | {
          action: "select";
          resourceRef: string;
          representationSlotId?: string | null | undefined;
          slotKey: string;
        }
      | { action: "dismiss" }
  ): Promise<{
    item: BatchItemView;
    outcome: "approved" | "blocked" | "dismissed";
    message: string | null;
    displayMessage?: ApiMessageDescriptor | undefined;
  }> {
    const batch = await this.openBatch(batchId);
    if (batch.status !== "proposed")
      conflict(applicationMessage("apiMessage.this_batch_is_no_longer_31381176fe"), "batch-closed");
    await this.item(batchId, itemId);
    const settled = await this.db.transaction().execute(async (trx) => {
      const claimed = await trx
        .updateTable("download_adoption_batch_items")
        .set({ state: sql.ref("state") })
        .where("id", "=", itemId)
        .where("batch_id", "=", batchId)
        .where("state", "in", ["proposed", "needs_review", "approved", "failed"])
        .executeTakeFirst();
      if (Number(claimed.numUpdatedRows) !== 1)
        conflict(applicationMessage("apiMessage.this_item_is_already_settled_441b52e46b"), "item-settled");
      const item = await trx
        .selectFrom("download_adoption_batch_items")
        .selectAll()
        .where("id", "=", itemId)
        .executeTakeFirstOrThrow();
      const now = nowIso();
      if (decision.action === "dismiss") {
        await trx
          .updateTable("download_adoption_batch_items")
          .set({ state: "dismissed", updated_at: now })
          .where("id", "=", item.id)
          .execute();
        return { outcome: "dismissed" as const, message: null };
      }
      const candidates = JSON.parse(item.candidates_json) as BatchCandidate[];
      const index = candidates.findIndex(
        (candidate) =>
          candidate.resourceRef === decision.resourceRef &&
          candidate.slotKey === decision.slotKey &&
          (candidate.representationSlotId ?? null) === (decision.representationSlotId ?? null)
      );
      if (index < 0) conflict(applicationMessage("apiMessage.choose_one_of_this_item_716053e6b5"), "unknown-candidate");
      const candidate = candidates[index]!;
      const blocked = async (code: string, value: string | LocalizedApplicationMessage) => {
        const message = typeof value === "string" ? value : value.message;
        candidates[index] = { ...candidate, viable: false, blocker: code };
        await trx
          .updateTable("download_adoption_batch_items")
          .set({
            state: "needs_review",
            resource_ref: null,
            representation_slot_id: null,
            slot_key: null,
            evidence_hash: null,
            candidates_json: JSON.stringify(candidates),
            reason_codes: JSON.stringify([code]),
            updated_at: now,
          })
          .where("id", "=", item.id)
          .execute();
        return { outcome: "blocked" as const, message,
          ...(typeof value !== "string" && value.displayMessage ? { displayMessage: value.displayMessage } : {}) };
      };
      let evidenceHash: string;
      try {
        evidenceHash = adoptionEvidenceHash(
          await new DownloadAdoptionService(trx).inspect(
            toInput(
              {
                observationId: item.observation_id,
                clientId: item.client_id,
                externalId: item.external_id,
              },
              candidate
            )
          )
        );
      } catch (error) {
        const code = adoptionReasonCode(error);
        if (!code) throw error;
        return blocked(code, error instanceof AppError && error.displayMessage
          ? { message: error.message, displayMessage: error.displayMessage }
          : error instanceof Error ? error.message : String(error));
      }
      const overlaps = await this.overlapping(
        trx,
        batchId,
        item.id,
        await this.claimsFor(trx, candidate.resourceRef, candidate.slotKey)
      );
      if (overlaps.length)
        return blocked(
          "conflicting-proposal",
          successMessage("successMessage.adoption.overlap")
        );
      candidates[index] = { ...candidate, viable: true, blocker: null };
      await trx
        .updateTable("download_adoption_batch_items")
        .set({
          state: "approved",
          resource_ref: candidate.resourceRef,
          representation_slot_id: candidate.representationSlotId,
          slot_key: candidate.slotKey,
          candidates_json: JSON.stringify(candidates),
          reason_codes: JSON.stringify([]),
          evidence_hash: evidenceHash,
          updated_at: now,
        })
        .where("id", "=", item.id)
        .execute();
      return { outcome: "approved" as const, message: null };
    });
    // a review never extends the batch: each item carries its own evidence age
    const view = await this.get(batchId);
    return { item: view.items.find((entry) => entry.id === itemId)!, ...settled };
  }

  /**
   * Apply the proposed/approved items (all, or the selected ids): one transaction per item through
   * the shared apply body, keyed by the item's idempotency key. A failure is isolated to its item.
   * Each item's evidence expires BATCH_TTL_MS after it was proposed or approved, also while the
   * batch is applying; an item overlapping another open item goes back to review instead.
   */
  async apply(
    batchId: string,
    itemIds: string[] | undefined,
    correlationId: string
  ): Promise<{ batch: BatchView; results: BatchApplyResult[] }> {
    const batch = await this.openBatch(batchId);
    if (batch.status === "cancelled") conflict(applicationMessage("apiMessage.this_batch_was_cancelled_a40f2bee60"), "batch-closed");
    const all = await this.db
      .selectFrom("download_adoption_batch_items")
      .selectAll()
      .where("batch_id", "=", batchId)
      .orderBy("observation_id")
      .execute();
    const selected = itemIds ? new Set(itemIds) : null;
    const open = all.filter(
      (item) =>
        (!selected || selected.has(item.id)) &&
        (item.state === "proposed" || item.state === "approved")
    );
    if (open.length > 0 && open.every((item) => isExpired(item.updated_at)))
      conflict(
        applicationMessage("apiMessage.this_batch_proposal_expired_refresh_f7cefd977d"),
        "expired"
      );
    await this.db
      .updateTable("download_adoption_batches")
      .set({ status: "applying", updated_at: nowIso() })
      .where("id", "=", batchId)
      .where("status", "in", ["proposed", "applying"])
      .execute();
    // overlapping open items (e.g. two approvals that raced) are all sent back to review before
    // anything is applied, so the order of application never decides between them
    const conflicting = new Set<string>();
    const pending = all.filter(
      (item) => (item.state === "proposed" || item.state === "approved") && item.resource_ref
    );
    for (const item of pending) {
      const claims = await this.claimsFor(this.db, item.resource_ref!, item.slot_key);
      for (const other of await this.overlapping(this.db, batchId, item.id, claims)) {
        conflicting.add(item.id);
        conflicting.add(other);
      }
    }
    const results: BatchApplyResult[] = [];
    for (const item of all) {
      if (selected && !selected.has(item.id)) continue;
      if (item.state !== "proposed" && item.state !== "approved") {
        if (selected)
          results.push({
            itemId: item.id,
            outcome: item.state === "adopted" ? "adopted" : "skipped",
            grabId: item.grab_id,
            reasonCode: item.state === "adopted" ? null : `state-${item.state}`,
            message: null,
          });
        continue;
      }
      results.push(
        conflicting.has(item.id)
          ? await this.backToReview(item.id, "conflicting-proposal")
          : await this.applyItem(item.id, correlationId)
      );
    }
    if (selected)
      for (const id of selected)
        if (!all.some((item) => item.id === id))
          results.push({
            itemId: id,
            outcome: "skipped",
            grabId: null,
            reasonCode: "not-in-batch",
            message: null,
          });
    await this.settleBatch(batchId);
    return { batch: await this.get(batchId), results };
  }

  private async backToReview(itemId: string, reasonCode: string): Promise<BatchApplyResult> {
    await this.db
      .updateTable("download_adoption_batch_items")
      .set({
        state: "needs_review",
        resource_ref: null,
        representation_slot_id: null,
        slot_key: null,
        evidence_hash: null,
        reason_codes: JSON.stringify([reasonCode]),
        updated_at: nowIso(),
      })
      .where("id", "=", itemId)
      .where("state", "in", ["proposed", "approved"])
      .execute();
    return { itemId, outcome: "skipped", grabId: null, reasonCode, message: null };
  }

  private async applyItem(itemId: string, correlationId: string): Promise<BatchApplyResult> {
    try {
      const outcome = await this.db.transaction().execute(async (trx) => {
        // claim first: a concurrent apply/resolve of the same item waits here, then sees it settled
        const claimed = await trx
          .updateTable("download_adoption_batch_items")
          .set({ state: sql.ref("state") })
          .where("id", "=", itemId)
          .where("state", "in", ["proposed", "approved"])
          .executeTakeFirst();
        // the row re-read after the claim is authoritative (a review may have changed it meanwhile)
        const item = await trx
          .selectFrom("download_adoption_batch_items")
          .selectAll()
          .where("id", "=", itemId)
          .executeTakeFirstOrThrow();
        if (Number(claimed.numUpdatedRows) !== 1)
          return {
            itemId,
            outcome: item.state === "adopted" ? "adopted" : "skipped",
            grabId: item.grab_id,
            reasonCode: item.state === "adopted" ? null : `state-${item.state}`,
            message: null,
          } satisfies BatchApplyResult;
        const existing = await trx
          .selectFrom("grabs")
          .select("id")
          .where("idempotency_key", "=", item.idempotency_key)
          .executeTakeFirst();
        let grabId = existing?.id ?? null;
        if (!grabId) {
          if (!item.resource_ref || !item.evidence_hash)
            conflict(applicationMessage("apiMessage.this_item_has_no_reviewed_cf0869d4e0"), "no-target");
          if (isExpired(item.updated_at)) return "expired" as const;
          const claims = await this.claimsFor(trx, item.resource_ref!, item.slot_key);
          if ((await this.overlapping(trx, item.batch_id, item.id, claims)).length)
            return "conflicting-proposal" as const;
          const registered = await registerDownloadAdoption(
            trx,
            toInput(
              {
                observationId: item.observation_id,
                clientId: item.client_id,
                externalId: item.external_id,
              },
              {
                resourceRef: item.resource_ref!,
                representationSlotId: item.representation_slot_id,
                slotKey: item.slot_key ?? "",
              }
            ),
            item.evidence_hash!,
            {
              idempotencyKey: item.idempotency_key,
              correlationId: `adoption-batch-item:${item.id}`,
              auditSourceLocation: `batch-item:${item.id}`,
              auditPlan: { batchId: item.batch_id, itemId: item.id, requestId: correlationId },
            }
          );
          grabId = registered.grabId;
        }
        await trx
          .updateTable("download_adoption_batch_items")
          .set({
            state: "adopted",
            grab_id: grabId,
            reason_codes: JSON.stringify([]),
            updated_at: nowIso(),
          })
          .where("id", "=", item.id)
          .execute();
        return {
          itemId,
          outcome: "adopted",
          grabId,
          reasonCode: null,
          message: null,
        } satisfies BatchApplyResult;
      });
      if (outcome === "expired" || outcome === "conflicting-proposal")
        return this.backToReview(itemId, outcome);
      return outcome;
    } catch (error) {
      // isolated: any failure settles only this item; the rest of the batch continues
      const reasonCode = adoptionReasonCode(error) ?? "error";
      await this.db
        .updateTable("download_adoption_batch_items")
        .set({ state: "failed", reason_codes: JSON.stringify([reasonCode]), updated_at: nowIso() })
        .where("id", "=", itemId)
        .where("state", "in", ["proposed", "approved"])
        .execute();
      return {
        itemId,
        outcome: "failed",
        grabId: null,
        reasonCode,
        message: error instanceof Error ? error.message : String(error),
        ...(error instanceof AppError && error.displayMessage ? { displayMessage: error.displayMessage } : {}),
      };
    }
  }

  private async settleBatch(batchId: string): Promise<void> {
    const open = await this.db
      .selectFrom("download_adoption_batch_items")
      .select("id")
      .where("batch_id", "=", batchId)
      .where("state", "in", ["proposed", "approved", "needs_review", "failed"])
      .executeTakeFirst();
    await this.db
      .updateTable("download_adoption_batches")
      .set({ status: open ? "proposed" : "done", updated_at: nowIso() })
      .where("id", "=", batchId)
      .where("status", "in", ["applying", "proposed"])
      .execute();
  }

  /**
   * Boot recovery: a batch left `applying` by a crash. Each item transaction is atomic, so an
   * item either committed `adopted` or nothing; a grab carrying an unsettled item's idempotency key
   * (defensive) settles that item as adopted. Never registers anything new.
   */
  async recoverInterrupted(): Promise<number> {
    const batches = await this.db
      .selectFrom("download_adoption_batches")
      .select("id")
      .where("status", "=", "applying")
      .execute();
    for (const batch of batches) {
      const items = await this.db
        .selectFrom("download_adoption_batch_items")
        .select(["id", "idempotency_key"])
        .where("batch_id", "=", batch.id)
        .where("state", "in", ["proposed", "approved"])
        .execute();
      for (const item of items) {
        const grab = await this.db
          .selectFrom("grabs")
          .select("id")
          .where("idempotency_key", "=", item.idempotency_key)
          .executeTakeFirst();
        if (grab)
          await this.db
            .updateTable("download_adoption_batch_items")
            .set({ state: "adopted", grab_id: grab.id, updated_at: nowIso() })
            .where("id", "=", item.id)
            .where("state", "in", ["proposed", "approved"])
            .execute();
      }
      await this.settleBatch(batch.id);
    }
    return batches.length;
  }
}

function toInput(
  base: Pick<DownloadAdoptionInput, "observationId" | "clientId" | "externalId">,
  candidate: { resourceRef: string; representationSlotId: string | null; slotKey: string }
): DownloadAdoptionInput {
  const pack =
    candidate.resourceRef.startsWith("season:") || candidate.resourceRef.startsWith("seasons:");
  return {
    ...base,
    resourceRef: candidate.resourceRef,
    ...(pack
      ? { slotKey: candidate.slotKey }
      : { representationSlotId: candidate.representationSlotId }),
  };
}

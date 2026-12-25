import type { Db, ComicEditionType, ComicSeriesStatus } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import { AcquisitionExclusionRepository, IdentityRepository } from "@mediarr/domain";
import { parseIssueIdentifier } from "./issue-identifier.js";

/**
 * Comics domain repository. The CANONICAL model (series → issues, arcs, reading lists) lives here
 * on the Mediarr identity graph: a series is a `comic-series` identity, an issue a `comic-issue`
 * identity. Provider ids (ComicVine) are recorded as external aliases (evidence), never as the
 * primary identity. Everything works with local/manual data; ComicVine only enriches.
 */

export interface SeriesInput {
  title: string;
  publisher?: string | null;
  startYear?: number | null;
  description?: string | null;
  coverUrl?: string | null;
  status?: ComicSeriesStatus;
  monitored?: boolean;
  monitorNewIssues?: boolean;
  rootFolder?: string | null;
  totalIssues?: number | null;
}

export interface IssueInput {
  issueIdentifier: string; // raw, e.g. "1", "1.5", "-1", "½", "Annual 2"
  editionType?: ComicEditionType;
  title?: string | null;
  coverDate?: string | null;
  storeDate?: string | null;
  description?: string | null;
  coverUrl?: string | null;
  monitored?: boolean;
}

export interface ComicIssueRow {
  identityId: string;
  seriesIdentityId: string;
  issueIdentifier: string;
  issueNumber: number | null;
  issueKind: string;
  editionType: ComicEditionType;
  title: string | null;
  coverDate: string | null;
  monitored: boolean;
  wanted: boolean;
  fileAssetId: string | null;
  detectedArchiveFormat: "cbz" | "cbr" | "pdf" | null;
  observedPageCount: number | null;
  observedPageCountSource: string | null;
  declaredPageCount: number | null;
  declaredPageCountSource: string | null;
}

export interface ComicFileFacts {
  detectedArchiveFormat: "cbz" | "cbr" | "pdf" | null;
  observedPageCount: number | null;
  observedPageCountSource: string | null;
  declaredPageCount: number | null;
  declaredPageCountSource: string | null;
}

/** Volume search and folder adoption use "comic", historical imports use "comic-series".
 * Issue metadata can also carry a volume alias, so only series rows are candidates. */
export async function comicVineSeriesTargets(db: Db, volume: string) {
  const id = volume.replace(/^4050-/, "");
  const holders = await db.selectFrom("external_aliases as alias")
    .innerJoin("comic_series as series", "series.identity_id", "alias.identity_id")
    .select("series.identity_id").distinct()
    .where("alias.provider", "=", "comicvine")
    .where("alias.namespace", "in", ["comic", "comic-series"])
    .where("alias.value", "in", [id, `4050-${id}`])
    .limit(2).execute();
  return holders.map((row) => row.identity_id);
}

export class ComicRepository {
  readonly #identities: IdentityRepository;
  constructor(private readonly db: Db) {
    this.#identities = new IdentityRepository(db);
  }

  // -- series ----------------------------------------------------------------

  async createSeries(input: SeriesInput): Promise<string> {
    const identityId = await this.#identities.create("comic-series");
    const now = nowIso();
    await this.db
      .insertInto("comic_series")
      .values({
        identity_id: identityId,
        title: input.title,
        sort_title: sortTitle(input.title),
        publisher: input.publisher ?? null,
        start_year: input.startYear ?? null,
        description: input.description ?? null,
        cover_url: input.coverUrl ?? null,
        status: input.status ?? "unknown",
        monitored: input.monitored === false ? 0 : 1,
        monitor_new_issues: input.monitorNewIssues === false ? 0 : 1,
        root_folder: input.rootFolder ?? null,
        total_issues: input.totalIssues ?? null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    return identityId;
  }

  async getSeries(identityId: string) {
    return this.db
      .selectFrom("comic_series")
      .selectAll()
      .where("identity_id", "=", identityId)
      .executeTakeFirst();
  }

  async findSeriesByTitle(title: string, startYear?: number | null): Promise<string | null> {
    let q = this.db.selectFrom("comic_series").select(["identity_id"]).where("title", "=", title);
    if (startYear != null) q = q.where("start_year", "=", startYear);
    const row = await q.executeTakeFirst();
    return row?.identity_id ?? null;
  }

  /** Finds an existing series by title(+year) or creates one — used by library import. */
  async findOrCreateSeries(input: SeriesInput): Promise<string> {
    const existing = await this.findSeriesByTitle(input.title, input.startYear ?? null);
    return existing ?? this.createSeries(input);
  }

  async listSeries() {
    return this.db.selectFrom("comic_series").selectAll().orderBy("sort_title").execute();
  }

  async setSeriesMonitored(identityId: string, monitored: boolean): Promise<void> {
    await this.db
      .updateTable("comic_series")
      .set({ monitored: monitored ? 1 : 0, updated_at: nowIso() })
      .where("identity_id", "=", identityId)
      .execute();
  }

  /** Records a provider id for a series as evidence (never the primary identity). */
  async addSeriesAlias(
    identityId: string,
    provider: string,
    namespace: string,
    value: string
  ): Promise<void> {
    await this.#identities.setExternalAlias(identityId, { provider, namespace, value });
  }

  // -- issues ----------------------------------------------------------------

  /** Mylar cannot supply file paths. A first Hunt must not re-grab the owner's collection. */
  async holdForMylarScan(issueId: string, title: string) {
    await new AcquisitionExclusionRepository(this.db).record({
      scopeType: "item",
      resourceRef: `comic-issue:${issueId}`,
      title: title.slice(0, 300),
      reason: "Mylar already downloaded or requested this issue. Scan the comics library or clear this exclusion after checking the download.",
      createdBy: "system:mylar-scan",
    });
  }

  async releaseMylarHold(issueId: string) {
    await this.db.updateTable("acquisition_exclusions")
      .set({ cleared_at: nowIso(), cleared_by: "system:comic-attachment" })
      .where("cleared_at", "is", null)
      .where("resource_ref", "=", `comic-issue:${issueId}`)
      .where("scope_type", "=", "item")
      .where("created_by", "=", "system:mylar-scan")
      .where((eb) => eb.exists(eb.selectFrom("comic_issues").select("identity_id")
        .where("identity_id", "=", issueId).where("file_asset_id", "is not", null)))
      .execute();
  }

  /** Shared by scans and discovery. Never guess which of two equivalent local issues owns a file. */
  async matchingIssues(seriesId: string, identifier: string) {
    return this.db.selectFrom("comic_issues")
      .select(["identity_id", "file_asset_id", "monitored"])
      .where("series_identity_id", "=", seriesId)
      .where("issue_sort_key", "=", parseIssueIdentifier(identifier).sortKey)
      .limit(2)
      .execute();
  }

  /**
   * Creates or updates an issue by its raw identifier (idempotent per series+identifier). Parses
   * the identifier into a stable sort key + kind; never coerces to an integer.
   */
  async upsertIssue(seriesIdentityId: string, input: IssueInput, mode: "upsert" | "insert" = "upsert"): Promise<string> {
    const parsed = parseIssueIdentifier(input.issueIdentifier);
    const existing = await this.db
      .selectFrom("comic_issues")
      .select(["identity_id"])
      .where("series_identity_id", "=", seriesIdentityId)
      .where("issue_identifier", "=", input.issueIdentifier)
      .executeTakeFirst();
    const now = nowIso();
    const editionType: ComicEditionType =
      input.editionType ??
      (parsed.kind === "collected"
        ? "tpb"
        : parsed.kind === "annual"
          ? "annual"
          : parsed.kind === "one-shot"
            ? "one-shot"
            : "single");

    if (existing) {
      if (mode === "insert") throw new Error("Comic issue already exists; refresh and review");
      await this.db
        .updateTable("comic_issues")
        .set({
          issue_sort_key: parsed.sortKey,
          issue_number: parsed.number,
          issue_kind: parsed.kind,
          edition_type: editionType,
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.coverDate !== undefined ? { cover_date: input.coverDate } : {}),
          ...(input.storeDate !== undefined ? { store_date: input.storeDate } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.coverUrl !== undefined ? { cover_url: input.coverUrl } : {}),
          ...(input.monitored !== undefined ? { monitored: input.monitored ? 1 : 0 } : {}),
          updated_at: now,
        })
        .where("identity_id", "=", existing.identity_id)
        .execute();
      return existing.identity_id;
    }

    const identityId = await this.#identities.create("comic-issue");
    await this.db
      .insertInto("comic_issues")
      .values({
        identity_id: identityId,
        series_identity_id: seriesIdentityId,
        issue_identifier: input.issueIdentifier,
        issue_sort_key: parsed.sortKey,
        issue_number: parsed.number,
        issue_kind: parsed.kind,
        edition_type: editionType,
        title: input.title ?? null,
        cover_date: input.coverDate ?? null,
        store_date: input.storeDate ?? null,
        description: input.description ?? null,
        cover_url: input.coverUrl ?? null,
        monitored: input.monitored === false ? 0 : 1,
        wanted: 0,
        file_asset_id: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    return identityId;
  }

  /** Issues for a series in natural reading order. */
  async listIssues(seriesIdentityId: string): Promise<ComicIssueRow[]> {
    const rows = await this.db
      .selectFrom("comic_issues")
      .selectAll()
      .where("series_identity_id", "=", seriesIdentityId)
      .orderBy("issue_sort_key")
      .execute();
    return rows.map(toIssueRow);
  }

  async getIssue(identityId: string): Promise<ComicIssueRow | null> {
    const row = await this.db
      .selectFrom("comic_issues")
      .selectAll()
      .where("identity_id", "=", identityId)
      .executeTakeFirst();
    return row ? toIssueRow(row) : null;
  }

  /** Links an imported file to an issue and clears its wanted flag. */
  async linkIssueFile(
    identityId: string,
    fileAssetId: string,
    facts?: ComicFileFacts
  ): Promise<void> {
    await this.db
      .updateTable("comic_issues")
      .set({
        file_asset_id: fileAssetId,
        wanted: 0,
        ...(facts
          ? {
              detected_archive_format: facts.detectedArchiveFormat,
              observed_page_count: facts.observedPageCount,
              observed_page_count_source: facts.observedPageCountSource,
              declared_page_count: facts.declaredPageCount,
              declared_page_count_source: facts.declaredPageCountSource,
            }
          : {}),
        updated_at: nowIso(),
      })
      .where("identity_id", "=", identityId)
      .execute();
    await this.releaseMylarHold(identityId);
  }

  /** Read-only effective Wanted; recorded missing assets still require an explicit reviewed flag. */
  async listWanted(seriesIdentityId?: string): Promise<ComicIssueRow[]> {
    let query = this.db
      .selectFrom("comic_issues")
      .selectAll()
      .where("monitored", "=", 1)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("comic_series as series")
            .select("series.identity_id")
            .whereRef("series.identity_id", "=", "comic_issues.series_identity_id")
            .where("series.monitored", "=", 1)
        )
      )
      .where((eb) =>
        eb.or([
          eb("file_asset_id", "is", null),
          eb.and([
            eb("wanted", "=", 1),
            eb.exists(
              eb
                .selectFrom("file_assets as asset")
                .select("asset.id")
                .whereRef("asset.id", "=", "comic_issues.file_asset_id")
                .where("asset.missing_since", "is not", null)
            ),
          ]),
        ])
      );
    if (seriesIdentityId !== undefined)
      query = query.where("series_identity_id", "=", seriesIdentityId);
    return (await query.orderBy("issue_sort_key").execute()).map((row) =>
      toIssueRow({ ...row, wanted: 1 })
    );
  }

  /** Explicitly recomputes stored Wanted; never use this mutation while inspecting a series. */
  async recomputeWanted(seriesIdentityId?: string): Promise<ComicIssueRow[]> {
    let update = this.db
      .updateTable("comic_issues")
      .set({ wanted: 1, updated_at: nowIso() })
      .where("monitored", "=", 1)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("comic_series as series")
            .select("series.identity_id")
            .whereRef("series.identity_id", "=", "comic_issues.series_identity_id")
            .where("series.monitored", "=", 1)
        )
      )
      .where("file_asset_id", "is", null);
    if (seriesIdentityId !== undefined)
      update = update.where("series_identity_id", "=", seriesIdentityId);
    await update.execute();
    // Missing metadata alone never starts acquisition; only a reviewed Wanted state survives.
    let clear = this.db
      .updateTable("comic_issues")
      .set({ wanted: 0 })
      .where((eb) =>
        eb.or([
          eb("monitored", "=", 0),
          eb.not(
            eb.exists(
              eb
                .selectFrom("comic_series as series")
                .select("series.identity_id")
                .whereRef("series.identity_id", "=", "comic_issues.series_identity_id")
                .where("series.monitored", "=", 1)
            )
          ),
          eb.and([
            eb("file_asset_id", "is not", null),
            eb.not(
              eb.exists(
                eb
                  .selectFrom("file_assets as asset")
                  .select("asset.id")
                  .whereRef("asset.id", "=", "comic_issues.file_asset_id")
                  .where("asset.missing_since", "is not", null)
              )
            ),
          ]),
        ])
      );
    if (seriesIdentityId !== undefined)
      clear = clear.where("series_identity_id", "=", seriesIdentityId);
    await clear.execute();
    let q = this.db.selectFrom("comic_issues").selectAll().where("wanted", "=", 1);
    if (seriesIdentityId !== undefined) q = q.where("series_identity_id", "=", seriesIdentityId);
    return (await q.orderBy("issue_sort_key").execute()).map(toIssueRow);
  }
}

function sortTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/^(the|a|an)\s+/i, "")
    .trim();
}

function toIssueRow(r: {
  identity_id: string;
  series_identity_id: string;
  issue_identifier: string;
  issue_number: number | null;
  issue_kind: string;
  edition_type: ComicEditionType;
  title: string | null;
  cover_date: string | null;
  monitored: number;
  wanted: number;
  file_asset_id: string | null;
  detected_archive_format: "cbz" | "cbr" | "pdf" | null;
  observed_page_count: number | null;
  observed_page_count_source: string | null;
  declared_page_count: number | null;
  declared_page_count_source: string | null;
}): ComicIssueRow {
  return {
    identityId: r.identity_id,
    seriesIdentityId: r.series_identity_id,
    issueIdentifier: r.issue_identifier,
    issueNumber: r.issue_number,
    issueKind: r.issue_kind,
    editionType: r.edition_type,
    title: r.title,
    coverDate: r.cover_date,
    monitored: r.monitored === 1,
    wanted: r.wanted === 1,
    fileAssetId: r.file_asset_id,
    detectedArchiveFormat: r.detected_archive_format,
    observedPageCount: r.observed_page_count,
    observedPageCountSource: r.observed_page_count_source,
    declaredPageCount: r.declared_page_count,
    declaredPageCountSource: r.declared_page_count_source,
  };
}

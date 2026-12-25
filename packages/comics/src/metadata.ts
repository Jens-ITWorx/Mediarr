import type { Db } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import { MetadataRepository } from "@mediarr/domain";
import type { MetadataOrchestrator, RefreshReport, RequestPriority } from "@mediarr/metadata";
import { refreshConfigForDomain } from "@mediarr/metadata";

/**
 * Comics metadata enrichment. ComicVine is used STRICTLY as evidence through the shared metadata
 * orchestrator (governed + resilient + field-level provenance/locks). The Comics domain rows are
 * updated from the winning (non-locked) fields, so the library stays fully usable with local/
 * manual data: when ComicVine is unavailable or unconfigured the refresh reports it as
 * skipped/failed and the domain rows are simply left as they are — never blanked or corrupted.
 */
export class ComicMetadataService {
  readonly #metadata: MetadataRepository;
  constructor(
    private readonly db: Db,
    private readonly orchestrator: MetadataOrchestrator
  ) {
    this.#metadata = new MetadataRepository(db);
  }

  /**
   * Enriches a series from provider evidence. Interactive callers pass "foreground" so the lookup
   * preempts background enrichment. Returns the refresh report (providersSkipped names ComicVine
   * when it is unconfigured — the series remains usable unchanged).
   */
  async enrichSeries(seriesIdentityId: string, priority: RequestPriority = "background"): Promise<RefreshReport> {
    const series = await this.db
      .selectFrom("comic_series")
      .select(["title", "start_year"])
      .where("identity_id", "=", seriesIdentityId)
      .executeTakeFirst();
    if (!series) throw new Error(`comic series ${seriesIdentityId} not found`);

    const report = await this.orchestrator.refresh(
      seriesIdentityId,
      "comic",
      { title: series.title, ...(series.start_year != null ? { year: series.start_year } : {}) },
      refreshConfigForDomain("comic"),
      priority
    );

    // apply winning (non-locked) fields to the domain row; the orchestrator already honored locks
    const patch: Record<string, unknown> = {};
    await this.#applyField(seriesIdentityId, "title", (v) => (patch.title = String(v)));
    await this.#applyField(seriesIdentityId, "publisher", (v) => (patch.publisher = String(v)));
    await this.#applyField(seriesIdentityId, "overview", (v) => (patch.description = String(v)));
    await this.#applyField(seriesIdentityId, "poster", (v) => (patch.cover_url = String(v)));
    await this.#applyField(seriesIdentityId, "cover", (v) => (patch.cover_url = String(v)));
    await this.#applyField(seriesIdentityId, "issueCount", (v) => (patch.total_issues = Number(v)));
    await this.#applyField(seriesIdentityId, "year", (v) => (patch.start_year = Number(v)));
    if (Object.keys(patch).length > 0) {
      await this.db
        .updateTable("comic_series")
        .set({ ...patch, updated_at: nowIso() })
        .where("identity_id", "=", seriesIdentityId)
        .execute();
    }
    return report;
  }

  /** Enriches a single issue's fields from provider evidence (provider-degraded like the series). */
  async enrichIssue(issueIdentityId: string, priority: RequestPriority = "background"): Promise<RefreshReport> {
    const issue = await this.db
      .selectFrom("comic_issues")
      .select(["title", "issue_identifier"])
      .where("identity_id", "=", issueIdentityId)
      .executeTakeFirst();
    if (!issue) throw new Error(`comic issue ${issueIdentityId} not found`);

    const report = await this.orchestrator.refresh(
      issueIdentityId,
      "comic",
      { title: issue.title ?? issue.issue_identifier, aliasNamespace: "comic-issue" },
      refreshConfigForDomain("comic"),
      priority
    );
    const patch: Record<string, unknown> = {};
    await this.#applyField(issueIdentityId, "title", (v) => (patch.title = String(v)));
    await this.#applyField(issueIdentityId, "overview", (v) => (patch.description = String(v)));
    await this.#applyField(issueIdentityId, "cover", (v) => (patch.cover_url = String(v)));
    await this.#applyField(issueIdentityId, "releaseDate", (v) => (patch.store_date = String(v)));
    if (Object.keys(patch).length > 0) {
      await this.db
        .updateTable("comic_issues")
        .set({ ...patch, updated_at: nowIso() })
        .where("identity_id", "=", issueIdentityId)
        .execute();
    }
    return report;
  }

  async #applyField(identityId: string, field: string, apply: (value: unknown) => void): Promise<void> {
    const resolved = await this.#metadata.getField(identityId, field);
    if (resolved && resolved.value !== undefined && resolved.value !== null && resolved.value !== "") apply(resolved.value);
  }
}

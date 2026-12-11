import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, type CampaignsTable, type Db } from "@mediarr/database";
import { BookMonitoringService } from "@mediarr/books";
import { ComicRepository } from "@mediarr/comics";
import {
  AcquisitionExclusionRepository,
  EpisodeRepresentationRepository,
  loadMovieAvailability,
  MovieRepository,
  MovieRepresentationRepository,
  RepresentationProfileRepository,
  SeriesRepository,
} from "@mediarr/domain";
import {
  classifyQuality,
  parseRelease,
  qualityRank,
  type DecisionPolicy,
  type HuntTarget,
  type HuntTargetPage,
} from "@mediarr/release-engine";
import {
  listHuntTargetPage,
  listSeriesSearchTargets,
  seriesSearchTargetStillWanted,
} from "./services/huntTargets.js";
import { ensureDefaultPolicies, loadDefaultPolicy, loadPolicyById } from "./services/policy.js";
import { episodeEligibilityPredicate } from "./services/seriesDesiredState.js";

/**
 * A4: the Hunt target scan pages in SQL (live-file test as NOT EXISTS, batch file loads). The
 * frozen pre-A4 implementation (whole-library load, two queries per candidate) is kept below as
 * the oracle proving that the same targets are selected.
 */
let ctx: TestDbContext;
afterEach(async () => ctx?.cleanup());

/** Deterministic PRNG so the fixture library is identical on every run. */
function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const QUALITIES = [null, "HDTV-720p", "WEBDL-1080p", "Bluray-1080p", "Bluray-2160p"] as const;

async function buildLibrary(db: Db, seed: number) {
  await ensureDefaultPolicies(db);
  const random = rng(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const now = nowIso();
  const quality = await db.selectFrom("quality_profiles").selectAll().executeTakeFirstOrThrow();
  await db
    .updateTable("quality_profiles")
    .set({ cutoff: "Bluray-1080p", upgrades_allowed: 1 })
    .where("id", "=", quality.id)
    .execute();
  const profiles = new RepresentationProfileRepository(db);
  const slot = (key: string, required: boolean) => ({
    key,
    label: key,
    clientTag: key,
    qualityProfileId: key === "uhd" ? quality.id : null,
    rootFolderId: null,
    required,
  });
  const movieDual = await profiles.create({
    name: "Movie dual",
    domain: "movie",
    isDefault: false,
    slots: [slot("default", true), slot("uhd", true)],
  });
  const seriesDual = await profiles.create({
    name: "Series dual default",
    domain: "series",
    isDefault: true,
    slots: [slot("hd", true), slot("uhd", false)],
  });
  const seriesSingle = await profiles.create({
    name: "Series single",
    domain: "series",
    isDefault: false,
    slots: [slot("default", true)],
  });
  const makeFile = async () => {
    const id = randomUUID();
    const q = pick(QUALITIES);
    await db
      .insertInto("file_assets")
      .values({
        id,
        path: `/library/${id}.${q ? q.replace(/[^A-Za-z0-9]/g, ".") : "unknown"}.mkv`,
        size_bytes: 100,
        mtime: null,
        media_info: null,
        discovered_at: now,
        verified_at: now,
        missing_since: random() < 0.2 ? now : null,
        created_at: now,
        updated_at: now,
        device_id: null,
        inode: null,
        link_count: null,
        quick_hash: null,
        import_quality: q,
        post_processing_until: null,
      })
      .execute();
    return id;
  };
  const movies = new MovieRepository(db);
  const movieReps = new MovieRepresentationRepository(db);
  for (let i = 0; i < 70; i++) {
    const id = await movies.create({ title: `Movie ${i}`, year: 2000 + (i % 20) });
    const edition = (await movies.get(id))!.editions[0]!;
    if (random() < 0.15)
      await db.updateTable("movies").set({ monitored: 0 }).where("identity_id", "=", id).execute();
    const profileRoll = random();
    const profileId =
      profileRoll < 0.3
        ? movieDual
        : profileRoll < 0.4
          ? "00000000-dead-beef-0000-000000000000"
          : null;
    if (profileId)
      await db
        .updateTable("movies")
        .set({ representation_profile_id: profileId })
        .where("identity_id", "=", id)
        .execute()
        .catch(() => undefined);
    if (random() < 0.4) await movies.attachFile(edition.id, await makeFile());
    for (const key of ["default", "uhd"]) {
      const roll = random();
      if (roll < 0.35) continue;
      const rep = await movieReps.ensureSlot({
        editionId: edition.id,
        slotKey: key,
        monitored: roll > 0.45,
      });
      if (random() < 0.6) await movieReps.attachFile(rep, await makeFile());
    }
  }
  const series = new SeriesRepository(db);
  const episodeReps = new EpisodeRepresentationRepository(db);
  const seriesIds: string[] = [];
  for (let s = 0; s < 6; s++) {
    const id = await series.create({ title: `Series ${s}` });
    seriesIds.push(id);
    if (s % 3 === 1)
      await db
        .updateTable("series")
        .set({ representation_profile_id: seriesSingle })
        .where("identity_id", "=", id)
        .execute();
    if (s === 5)
      await db.updateTable("series").set({ monitored: 0 }).where("identity_id", "=", id).execute();
    await series.addSeason(id, 1);
    for (let e = 1; e <= 14; e++) {
      const episode = await series.addEpisode(id, {
        seasonNumber: 1,
        episodeNumber: e,
        // This frozen-oracle fixture proves paging, not the newer automatic aired gate.
        // Preserve the RNG draw; future/unknown dates have explicit negative parity tests.
        airDate: random() < 0.85 ? "2020-01-01" : "2021-01-01",
        monitored: random() > 0.1,
      });
      if (random() < 0.4) await series.mapFileToEpisodes(await makeFile(), [episode]);
      for (const key of ["default", "hd", "uhd"]) {
        const roll = random();
        if (roll < 0.5) continue;
        const rep = await episodeReps.ensureSlot({
          episodeIdentityId: episode,
          slotKey: key,
          monitored: roll > 0.55,
        });
        if (random() < 0.6) await episodeReps.attachFile(rep, await makeFile());
      }
    }
  }
  void seriesDual;
  const comics = new ComicRepository(db);
  for (let c = 0; c < 2; c++) {
    const comicSeries = await comics.createSeries({ title: `Comic ${c}` });
    for (let i = 1; i <= 8; i++) {
      const issue = await comics.upsertIssue(comicSeries, { issueIdentifier: String(i) });
      if (random() < 0.4) await comics.linkIssueFile(issue, await makeFile());
    }
  }
  return { seriesIds };
}

const campaign = (type: CampaignsTable["type"], domain: string | null) => ({ type, domain });
const key = (target: HuntTarget) =>
  `${target.cursorKey}|${target.resourceRef}|${target.representationSlot ?? ""}`;

describe("A4 SQL-paged Hunt targets", () => {
  it("selects exactly the legacy whole-library target set, in one call and across small pages", async () => {
    ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    await buildLibrary(db, 4242);
    let compared = 0;
    for (const type of ["missing", "cutoff", "upgrade"] as const) {
      for (const domain of [null, "movie", "series", "comics"]) {
        const legacy = await legacyCollectHuntTargets(db, campaign(type, domain), null, 100_000);
        const single = await listHuntTargetPage(
          db,
          campaign(type, domain),
          null,
          100_000,
          Infinity
        );
        expect(single.complete).toBe(true);
        expect(single.targets.map(key)).toEqual(legacy.targets.map(key));
        // Paging with a tiny limit and scan bound visits the same targets exactly once.
        const paged: HuntTarget[] = [];
        let after: string | null = null;
        for (let guard = 0; guard < 500; guard++) {
          const page = await listHuntTargetPage(db, campaign(type, domain), after, 3, 7);
          for (const target of page.targets) {
            if (after !== null) expect(target.cursorKey > after).toBe(true);
          }
          paged.push(...page.targets);
          if (page.complete) break;
          expect(page.nextCursor).not.toBeNull();
          if (after !== null) expect(page.nextCursor! > after).toBe(true);
          after = page.nextCursor;
        }
        expect(paged.map(key)).toEqual(legacy.targets.map(key));
        compared += legacy.targets.length;
      }
    }
    expect(compared).toBeGreaterThan(50);
  });

  it("keeps Series-scoped scans and child re-checks identical to the legacy scan", async () => {
    ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    const { seriesIds } = await buildLibrary(db, 77);
    for (const seriesIdentityId of seriesIds) {
      const legacy = await legacyCollectHuntTargets(
        db,
        { domain: "series", type: "missing" },
        null,
        50,
        { seriesIdentityId }
      );
      const current = await listSeriesSearchTargets(db, seriesIdentityId, null, 50);
      expect(current.targets.map(key)).toEqual(legacy.targets.map(key));
      expect(current.complete).toBe(legacy.complete);
      for (const target of legacy.targets)
        expect(await seriesSearchTargetStillWanted(db, seriesIdentityId, target)).toBe(true);
      // Resume from a slot cursor: the unfinished sibling slots of the same episode remain.
      const first = legacy.targets[0];
      if (first) {
        const resumedLegacy = await legacyCollectHuntTargets(
          db,
          { domain: "series", type: "missing" },
          first.cursorKey,
          50,
          { seriesIdentityId }
        );
        const resumed = await listSeriesSearchTargets(db, seriesIdentityId, first.cursorKey, 50);
        expect(resumed.targets.map(key)).toEqual(resumedLegacy.targets.map(key));
      }
    }
  });

  it("bounds one Hunt page by the scan cap and advances the cursor past ineligible items", async () => {
    ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    await ensureDefaultPolicies(db);
    const movies = new MovieRepository(db);
    const now = nowIso();
    // Twelve movies that all have a live file: a missing campaign has nothing to search.
    for (let i = 0; i < 12; i++) {
      const id = await movies.create({ title: `Present ${i}` });
      const asset = randomUUID();
      await db
        .insertInto("file_assets")
        .values({
          id: asset,
          path: `/movies/${asset}.mkv`,
          size_bytes: 1,
          mtime: null,
          media_info: null,
          discovered_at: now,
          verified_at: now,
          missing_since: null,
          created_at: now,
          updated_at: now,
          device_id: null,
          inode: null,
          link_count: null,
          quick_hash: null,
          import_quality: "Bluray-1080p",
          post_processing_until: null,
        })
        .execute();
      await movies.attachFile((await movies.get(id))!.editions[0]!.id, asset);
    }
    const missing = await listHuntTargetPage(db, campaign("missing", "movie"), null, 5);
    // The live-file test runs in SQL: present movies are never even fetched.
    expect(missing).toEqual({ targets: [], nextCursor: null, complete: true });
    // Cutoff candidates have files but sit at cutoff: a scan bound of 4 stops after four movies
    // and hands back an advanced cursor instead of walking the whole library in one tick.
    const ids = (
      await db.selectFrom("movies").select("identity_id").orderBy("identity_id").execute()
    ).map((row) => row.identity_id);
    const first = await listHuntTargetPage(db, campaign("cutoff", "movie"), null, 5, 4);
    expect(first).toEqual({ targets: [], nextCursor: `m:${ids[3]}`, complete: false });
    const second = await listHuntTargetPage(
      db,
      campaign("cutoff", "movie"),
      first.nextCursor,
      5,
      4
    );
    expect(second).toEqual({ targets: [], nextCursor: `m:${ids[7]}`, complete: false });
    const third = await listHuntTargetPage(
      db,
      campaign("cutoff", "movie"),
      second.nextCursor,
      5,
      4
    );
    expect(third.targets).toEqual([]);
    expect(third.complete).toBe(false);
    const last = await listHuntTargetPage(db, campaign("cutoff", "movie"), third.nextCursor, 5, 4);
    expect(last).toEqual({ targets: [], nextCursor: third.nextCursor, complete: true });
  });
});

// ---- Frozen pre-A4 oracle (copied verbatim from huntTargets.ts before the change) ----

type Candidate = { id: string; domain: "movie" | "series"; profileId: string | null };

async function scopedSeriesCandidates(
  db: Db,
  seriesIdentityId: string,
  after: string | null,
  episodeIdentityId?: string
): Promise<{ candidates: Candidate[]; complete: boolean }> {
  // Episode IDs are canonical UUIDs. Include the cursor's item so an unfinished sibling remains.
  const afterId = after === null ? null : after.split(":")[1]!;
  const now = new Date();
  let query = db
    .selectFrom("episodes")
    .innerJoin("series", "series.identity_id", "episodes.series_identity_id")
    .select(["episodes.identity_id", "series.representation_profile_id"])
    .where("episodes.series_identity_id", "=", seriesIdentityId)
    .where(episodeEligibilityPredicate(now, "episodes", "series"))
    .orderBy("episodes.identity_id", "asc")
    .limit(200);
  if (afterId !== null)
    query = query.where("episodes.identity_id", after?.includes(":r:") ? ">=" : ">", afterId);
  if (episodeIdentityId) query = query.where("episodes.identity_id", "=", episodeIdentityId);
  const rows = await query.execute();
  return {
    candidates: rows.map((row) => ({
      id: row.identity_id,
      domain: "series",
      profileId: row.representation_profile_id,
    })),
    complete: rows.length < 200,
  };
}

async function legacyCollectHuntTargets(
  db: Db,
  campaign: Pick<CampaignsTable, "domain" | "type">,
  after: string | null,
  limit: number,
  scope?: { seriesIdentityId: string; episodeIdentityId?: string; representationSlot?: string },
  /** Change Planner only: evaluate as if this profile's policy were already saved. */
  policyOverride?: DecisionPolicy,
  /** Change Planner only: evaluate just the slots governed by this profile. */
  onlyProfileId?: string
): Promise<HuntTargetPage> {
  if (scope) {
    if (campaign.domain !== "series" || campaign.type !== "missing")
      throw new Error("A Series scope requires a series missing-target campaign");
    if (
      !scope.seriesIdentityId ||
      scope.seriesIdentityId !== scope.seriesIdentityId.trim() ||
      scope.seriesIdentityId.includes("\0")
    )
      throw new Error("A canonical Series identity is required");
    if (!Number.isInteger(limit) || limit < 1 || limit > 50)
      throw new Error("Series target page limit must be an integer between 1 and 50");
  }
  const profiles = new RepresentationProfileRepository(db);
  const acquisitionBlocks = await new AcquisitionExclusionRepository(db).matcher();
  if (
    scope &&
    acquisitionBlocks.match({ domain: "series", resourceRef: `series:${scope.seriesIdentityId}` })
  )
    return { targets: [], nextCursor: after, complete: true };
  const targets: HuntTarget[] = [];
  const overridden = (policy: DecisionPolicy): DecisionPolicy =>
    policyOverride && policy.profileId === policyOverride.profileId ? policyOverride : policy;
  const defaultPolicy = overridden(await loadDefaultPolicy(db));
  const profileCache = new Map<string, Awaited<ReturnType<typeof profiles.resolveForItem>>>();
  const policyCache = new Map<string, Awaited<ReturnType<typeof loadPolicyById>>>();
  if (campaign.type === "missing" && (!campaign.domain || campaign.domain === "book")) {
    const monitoring = new BookMonitoringService(db);
    // Book keys sort before every existing domain. If cursor has moved beyond b:, no Book is left.
    if (after === null || after.startsWith("b:") || after.localeCompare("b:") < 0) {
      let afterId = after?.startsWith("b:") ? after.slice(2) : null;
      while (targets.length < limit) {
        const rows = await monitoring.wantedPage(afterId, Math.min(200, Math.max(20, limit)));
        if (!rows.length) break;
        for (const row of rows) {
          const target = {
            resourceRef: row.resourceRef,
            cursorKey: `b:${row.targetId}`,
            representationSlot: row.format,
          };
          if (
            (after === null || target.cursorKey.localeCompare(after) > 0) &&
            !acquisitionBlocks.match({
              domain: "book",
              resourceRef: target.resourceRef,
              representationSlot: row.format,
            })
          ) {
            targets.push(target);
            if (targets.length >= limit) break;
          }
        }
        afterId = rows.at(-1)!.targetId;
      }
    }
  }
  const candidates: Candidate[] = [];
  if (!campaign.domain || campaign.domain === "movie") {
    const rows = await db
      .selectFrom("movies")
      .select(["identity_id", "representation_profile_id"])
      .where("monitored", "=", 1)
      .execute();
    // No Hunt (missing, cutoff or upgrade) searches a movie before its minimum availability:
    // Radarr's missing and cutoff-unmet searches both skip movies that are not available.
    // `legacy_status` movies (pre-0131, owner decision 2026-10-28) stay ungated, as before.
    const availability = await loadMovieAvailability(
      db,
      rows.map((r) => r.identity_id)
    );
    candidates.push(
      ...rows
        .filter((r) => availability.get(r.identity_id)?.automaticSearch === true)
        .map((r) => ({
          id: r.identity_id,
          domain: "movie" as const,
          profileId: r.representation_profile_id,
        }))
    );
  }
  if (!scope && (!campaign.domain || campaign.domain === "series")) {
    let seriesCandidates = db
      .selectFrom("episodes")
      .innerJoin("series", "series.identity_id", "episodes.series_identity_id")
      .select(["episodes.identity_id", "series.representation_profile_id"])
      .where("episodes.monitored", "=", 1)
      .where("series.monitored", "=", 1);
    if (campaign.type === "missing")
      seriesCandidates = seriesCandidates.where(
        episodeEligibilityPredicate(new Date(), "episodes", "series")
      );
    const rows = await seriesCandidates.execute();
    candidates.push(
      ...rows.map((r) => ({
        id: r.identity_id,
        domain: "series" as const,
        profileId: r.representation_profile_id,
      }))
    );
  }
  if (campaign.type === "missing" && (!campaign.domain || campaign.domain === "comics")) {
    const rows = await db
      .selectFrom("comic_issues")
      .innerJoin("comic_series", "comic_series.identity_id", "comic_issues.series_identity_id")
      .select("comic_issues.identity_id")
      .where("comic_issues.monitored", "=", 1)
      .where("comic_series.monitored", "=", 1)
      .where((eb) =>
        eb.or([
          eb("comic_issues.file_asset_id", "is", null),
          eb.and([
            eb("comic_issues.wanted", "=", 1),
            eb.exists(
              eb
                .selectFrom("file_assets as asset")
                .select("asset.id")
                .whereRef("asset.id", "=", "comic_issues.file_asset_id")
                .where("asset.missing_since", "is not", null)
            ),
          ]),
        ])
      )
      .execute();
    targets.push(
      ...rows
        .map((r) => ({
          resourceRef: `comic-issue:${r.identity_id}`,
          cursorKey: `c:${r.identity_id}`,
        }))
        .filter(
          (target) => !acquisitionBlocks.match({ domain: "comic", resourceRef: target.resourceRef })
        )
    );
  }
  candidates.sort((a, b) =>
    `${a.domain === "movie" ? "m" : "e"}:${a.id}`.localeCompare(
      `${b.domain === "movie" ? "m" : "e"}:${b.id}`
    )
  );
  const candidatePage = scope
    ? await scopedSeriesCandidates(db, scope.seriesIdentityId, after, scope.episodeIdentityId)
    : { candidates, complete: true };
  let nextCursor = after;
  let complete = candidatePage.complete;
  for (const candidate of candidatePage.candidates) {
    const baseCursorKey = `${candidate.domain === "movie" ? "m" : "e"}:${candidate.id}`;
    // A scoped cursor can sit after the candidate's base key while sibling slots remain. An exact
    // base-key cursor is an older, item-wide cursor and therefore means the whole candidate is done.
    nextCursor = baseCursorKey;
    if (
      after !== null &&
      baseCursorKey.localeCompare(after) <= 0 &&
      !after.startsWith(`${baseCursorKey}:r:`)
    )
      continue;
    if (
      targets.filter((target) => after === null || target.cursorKey.localeCompare(after) > 0)
        .length >= limit
    ) {
      complete = false;
      break;
    }
    const resourceRef = `${candidate.domain === "movie" ? "movie" : "episode"}:${candidate.id}`;
    const itemBlock = acquisitionBlocks.match({
      domain: candidate.domain,
      resourceRef,
    });
    if (itemBlock && itemBlock.scopeType !== "representation") continue;
    const profileKey = `${candidate.domain}:${candidate.profileId ?? "default"}`;
    if (!profileCache.has(profileKey))
      profileCache.set(
        profileKey,
        await profiles.resolveForItem(candidate.domain, candidate.profileId)
      );
    const profile = profileCache.get(profileKey);
    // Impact planning skips items with no slot governed by the profile before any per-item query.
    if (
      onlyProfileId !== undefined &&
      !(profile?.slots.length ? profile.slots : [{ qualityProfileId: null as string | null }]).some(
        (slot) => (slot.qualityProfileId ?? defaultPolicy.profileId) === onlyProfileId
      )
    )
      continue;
    const reps =
      candidate.domain === "movie"
        ? await db
            .selectFrom("movie_representations")
            .innerJoin("movie_editions", "movie_editions.id", "movie_representations.edition_id")
            .select(["movie_representations.id", "slot_key", "monitored"])
            .where("movie_editions.movie_identity_id", "=", candidate.id)
            .execute()
        : await db
            .selectFrom("episode_representations")
            .select(["id", "slot_key", "monitored"])
            .where("episode_identity_id", "=", candidate.id)
            .execute();
    const slots = profile?.slots.length
      ? profile.slots
      : [{ key: "default", required: true, qualityProfileId: null }];
    const orderedSlots = [...slots].sort((a, b) =>
      encodeURIComponent(a.key).localeCompare(encodeURIComponent(b.key))
    );
    const multiRepresentation = orderedSlots.some((slot) => slot.key !== "default");
    for (const slot of orderedSlots) {
      // Impact planning only needs slots governed by the profile being changed.
      if (
        onlyProfileId !== undefined &&
        (slot.qualityProfileId ?? defaultPolicy.profileId) !== onlyProfileId
      )
        continue;
      if (scope?.representationSlot !== undefined && slot.key !== scope.representationSlot)
        continue;
      if (
        scope &&
        acquisitionBlocks.match({
          domain: "series",
          resourceRef: `series:${scope.seriesIdentityId}`,
          representationSlot: slot.key,
        })
      )
        continue;
      const slotBlock = acquisitionBlocks.match({
        domain: candidate.domain,
        resourceRef,
        representationSlot: slot.key,
      });
      if (slotBlock?.scopeType === "representation") continue;
      const matching = reps.filter((rep) => rep.slot_key === slot.key);
      if (matching.length ? !matching.some((rep) => rep.monitored === 1) : !slot.required) continue;
      let files: { path: string; import_quality: string | null }[] = [];
      const ids = matching.filter((rep) => rep.monitored === 1).map((rep) => rep.id);
      if (ids.length) {
        files =
          candidate.domain === "movie"
            ? await db
                .selectFrom("movie_representation_files")
                .innerJoin(
                  "file_assets",
                  "file_assets.id",
                  "movie_representation_files.file_asset_id"
                )
                .select(["file_assets.path", "file_assets.import_quality"])
                .where("representation_id", "in", ids)
                .where("missing_since", "is", null)
                .execute()
            : await db
                .selectFrom("episode_representation_files")
                .innerJoin(
                  "file_assets",
                  "file_assets.id",
                  "episode_representation_files.file_asset_id"
                )
                .select(["file_assets.path", "file_assets.import_quality"])
                .where("representation_id", "in", ids)
                .where("missing_since", "is", null)
                .execute();
      } else if (reps.length === 0 && slot.key === "default") {
        files =
          candidate.domain === "movie"
            ? await db
                .selectFrom("movie_edition_files")
                .innerJoin("movie_editions", "movie_editions.id", "movie_edition_files.edition_id")
                .innerJoin("file_assets", "file_assets.id", "movie_edition_files.file_asset_id")
                .select(["file_assets.path", "file_assets.import_quality"])
                .where("movie_editions.movie_identity_id", "=", candidate.id)
                .where("missing_since", "is", null)
                .execute()
            : await db
                .selectFrom("episode_file_mappings")
                .innerJoin("file_assets", "file_assets.id", "episode_file_mappings.file_asset_id")
                .select(["file_assets.path", "file_assets.import_quality"])
                .where("episode_identity_id", "=", candidate.id)
                .where("missing_since", "is", null)
                .execute();
      }
      let eligible = false;
      if (campaign.type === "missing") eligible = files.length === 0;
      else if (files.length > 0) {
        if (slot.qualityProfileId && !policyCache.has(slot.qualityProfileId))
          policyCache.set(
            slot.qualityProfileId,
            overridden(await loadPolicyById(db, slot.qualityProfileId))
          );
        const policy = slot.qualityProfileId
          ? policyCache.get(slot.qualityProfileId)!
          : defaultPolicy;
        const ranks = files.map((file) =>
          qualityRank(
            (file.import_quality as Parameters<typeof qualityRank>[0] | null) ??
              classifyQuality(parseRelease(path.basename(file.path)).quality),
            policy.qualityGroups
          )
        );
        const currentRank = Math.max(...ranks);
        eligible =
          policy.upgradesAllowed &&
          currentRank >= 0 &&
          (currentRank < qualityRank(policy.cutoff, policy.qualityGroups) ||
            (campaign.type === "upgrade" && policy.cutoffFormatScore !== null));
      }
      if (eligible) {
        targets.push({
          resourceRef,
          cursorKey: multiRepresentation
            ? `${baseCursorKey}:r:${encodeURIComponent(slot.key)}`
            : baseCursorKey,
          ...(multiRepresentation || scope ? { representationSlot: slot.key } : {}),
        });
        if (
          targets.filter((target) => after === null || target.cursorKey.localeCompare(after) > 0)
            .length >= limit
        ) {
          nextCursor = targets.at(-1)!.cursorKey;
          complete = false;
          break;
        }
      }
    }
    if (
      targets.filter((target) => after === null || target.cursorKey.localeCompare(after) > 0)
        .length >= limit
    )
      break;
  }
  const selected = targets
    .sort((a, b) => a.cursorKey.localeCompare(b.cursorKey))
    .filter((target) => after === null || target.cursorKey.localeCompare(after) > 0)
    .slice(0, limit);
  return { targets: selected, nextCursor, complete };
}

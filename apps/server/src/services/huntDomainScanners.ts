import { protectedVideoItems, DomainBehaviorRegistry, getDomain } from "@mediarr/domain";
import { evaluateVideoWantedEvidence,type VideoFileEvidence } from "./videoWantedEvidence.js";
import { BookMonitoringService } from "@mediarr/books";
import { sql, type CampaignsTable, type Db } from "@mediarr/database";
import {
  AcquisitionExclusionRepository,
  loadMovieAvailability,
  RepresentationProfileRepository,
  readEpisodeSlotMonitoringContext,
  type EpisodeSlotMonitoringContext,
  seriesSlotFallback,
  seriesSlotFallbackSql,
  seriesSlotSeasonGateSql,
} from "@mediarr/domain";
import {
  type DecisionPolicy,
  type HuntTarget,
  type HuntTargetPage,
} from "@mediarr/release-engine";
import { loadDefaultPolicy, loadPolicyById } from "./policy.js";
import { episodeEligibilityPredicate } from "./seriesDesiredState.js";
import { loadUpgradeStopRules, upgradeStopFacts, upgradeStopReason } from "./upgradeStop.js";
import type { UpgradeStopRule } from "./acquisitionOptIns.js";

type Candidate = { id: string; domain: "movie" | "series"; profileId: string | null; title:string };

/** Candidate rows fetched per SQL page. */
const SCAN_PAGE = 200;
/**
 * Movie/episode/comic candidates one Hunt page inspects before it returns `complete: false` with
 * an advanced cursor, so a large library with nothing eligible never turns one tick into a
 * whole-library scan. The Change Planner scans without this bound.
 */
export const HUNT_MAX_SCAN = 2_000;

export type SeriesSearchTargetPage = HuntTargetPage;

/**
 * An issue with no known release date that Mediarr learned about this recently is treated as an
 * announcement and not searched yet (ComicVine lists solicited issues weeks before they go on sale).
 */
export const COMIC_UNDATED_ANNOUNCEMENT_GRACE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const isoDay = (value: string | null | undefined): string | null =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null;

/**
 * Whether Hunt may search a comic issue now. A known store (on-sale) date decides: never before
 * it. A past cover date proves the issue is out. Without either, an issue counts as a recent
 * announcement only when it appeared after its series' first discovery batch (that batch is the
 * back catalogue, announced long ago) and within the grace window.
 */
export function comicIssueReleasedForHunt(
  issue: {
    storeDate: string | null;
    coverDate: string | null;
    createdAt: string;
    seriesFirstSeenAt: string | null;
  },
  now = Date.now(),
  graceDays = COMIC_UNDATED_ANNOUNCEMENT_GRACE_DAYS
): boolean {
  const today = new Date(now).toISOString().slice(0, 10);
  const store = isoDay(issue.storeDate);
  if (store) return store <= today;
  const cover = isoDay(issue.coverDate);
  if (cover && cover <= today) return true;
  const created = Date.parse(issue.createdAt);
  if (!Number.isFinite(created)) return true;
  const firstSeen = Date.parse(issue.seriesFirstSeenAt ?? issue.createdAt);
  if (Number.isFinite(firstSeen) && created - firstSeen < DAY_MS) return true;
  return now - created >= graceDays * DAY_MS;
}

interface CollectOptions {
  scope?: { seriesIdentityId: string; episodeIdentityId?: string; representationSlot?: string };
  /** Change Planner only: evaluate as if this profile's policy were already saved. */
  policyOverride?: DecisionPolicy | undefined;
  /** Change Planner only: evaluate just the slots governed by this profile. */
  onlyProfileId?: string;
  /** Candidates inspected before the page returns incomplete (see HUNT_MAX_SCAN). */
  maxScan?: number;
}

type ProfileView = Awaited<ReturnType<RepresentationProfileRepository["list"]>>[number];
type SlotShape = { key: string; required: boolean };
type SqlRef = ReturnType<typeof sql.ref>;

/** Where a cursor sits relative to one domain's key prefix (`b:`, `c:`, `e:`, `m:`). */
function domainStart(
  after: string | null,
  prefix: string
): { skip: boolean; afterId: string | null; inclusive: boolean } {
  if (after === null || after < prefix) return { skip: false, afterId: null, inclusive: false };
  if (!after.startsWith(prefix)) return { skip: true, afterId: null, inclusive: false };
  const rest = after.slice(prefix.length);
  const slotAt = rest.indexOf(":r:");
  // A slot cursor re-includes its item so the unfinished sibling slots remain.
  return slotAt >= 0
    ? { skip: false, afterId: rest.slice(0, slotAt), inclusive: true }
    : { skip: false, afterId: rest, inclusive: false };
}

function maxKey(...keys: (string | null)[]): string | null {
  let out: string | null = null;
  for (const key of keys) if (key !== null && (out === null || key > out)) out = key;
  return out;
}

function chunks<T>(items: readonly T[], size = 500): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * SQL form of the per-slot "missing" evaluation below (same rules as the Series wanted
 * predicate): a monitored matching representation (or a required slot without one), no live file
 * on a monitored matching representation and, for the legacy default slot, no live legacy file.
 * It only pre-filters candidates; the JS evaluation still decides every target.
 */
function missingSlotsSql(domain: "movie" | "series", item: SqlRef, slots: readonly SlotShape[]) {
  const reps = (alias: string) =>
    domain === "movie"
      ? sql`movie_representations ${sql.raw(alias)} join movie_editions ${sql.raw(`${alias}_ed`)}
          on ${sql.raw(`${alias}_ed`)}.id = ${sql.raw(alias)}.edition_id
          where ${sql.raw(`${alias}_ed`)}.movie_identity_id = ${item} and ${sql.raw(`${alias}_ed`)}.id=(select chosen.id from movie_editions chosen where chosen.movie_identity_id=${item} order by chosen.is_default desc,chosen.id limit 1)`
      : sql`episode_representations ${sql.raw(alias)}
          where ${sql.raw(alias)}.episode_identity_id = ${item}`;
  const repFiles =
    domain === "movie" ? sql`movie_representation_files` : sql`episode_representation_files`;
  const legacy =
    domain === "movie"
      ? sql`select 1 from movie_edition_files lf join movie_editions led on led.id = lf.edition_id
          join file_assets lfa on lfa.id = lf.file_asset_id and lfa.missing_since is null
          where led.movie_identity_id = ${item} and led.id=(select chosen.id from movie_editions chosen where chosen.movie_identity_id=${item} order by chosen.is_default desc,chosen.id limit 1)`
      : sql`select 1 from episode_file_mappings lf
          join file_assets lfa on lfa.id = lf.file_asset_id and lfa.missing_since is null
          where lf.episode_identity_id = ${item}`;
  const checks = slots.map(
    (slot) => sql`(
      ${domain === "series" ? seriesSlotSeasonGateSql(sql`(select he.series_identity_id from episodes he where he.identity_id=${item})`, slot.key, sql`(select he.season_number from episodes he where he.identity_id=${item})`) : sql`1`} = 1 and
      (exists (select 1 from ${reps("hm")} and hm.slot_key = ${slot.key} and hm.monitored = 1)
        or (${domain === "series" ? seriesSlotFallbackSql(sql`(select he.series_identity_id from episodes he where he.identity_id = ${item})`, slot.key, slot.required, sql`(select he.season_number from episodes he where he.identity_id = ${item})`) : sql`${slot.required ? 1 : 0}`} = 1
          and not exists (select 1 from ${reps("hn")} and hn.slot_key = ${slot.key})))
      and not exists (select 1 from ${reps("ha")} and ha.slot_key = ${slot.key} and ha.monitored = 1
        and exists (select 1 from ${repFiles} hrf join file_assets hfa on hfa.id = hrf.file_asset_id
          and hfa.missing_since is null where hrf.representation_id = ha.id))
      and not (${slot.key === "default" ? 1 : 0} = 1
        and not exists (select 1 from ${reps("hx")})
        and exists (${legacy}))
    )`
  );
  return checks.length ? sql<boolean>`(${sql.join(checks, sql` or `)})` : sql<boolean>`0 = 1`;
}

/** Cutoff/upgrade candidates need at least one live file (representation or legacy mapping). */
function hasLiveFileSql(domain: "movie" | "series", item: SqlRef) {
  return domain === "movie"
    ? sql<boolean>`(exists (select 1 from movie_representations hr
          join movie_editions hed on hed.id = hr.edition_id
          join movie_representation_files hrf on hrf.representation_id = hr.id
          join file_assets hfa on hfa.id = hrf.file_asset_id and hfa.missing_since is null
          where hed.movie_identity_id = ${item} and hed.id=(select chosen.id from movie_editions chosen where chosen.movie_identity_id=${item} order by chosen.is_default desc,chosen.id limit 1))
        or exists (select 1 from movie_edition_files lf join movie_editions led on led.id = lf.edition_id
          join file_assets lfa on lfa.id = lf.file_asset_id and lfa.missing_since is null
          where led.movie_identity_id = ${item} and led.id=(select chosen.id from movie_editions chosen where chosen.movie_identity_id=${item} order by chosen.is_default desc,chosen.id limit 1)))`
    : sql<boolean>`(exists (select 1 from episode_representations hr
          join episode_representation_files hrf on hrf.representation_id = hr.id
          join file_assets hfa on hfa.id = hrf.file_asset_id and hfa.missing_since is null
          where hr.episode_identity_id = ${item})
        or exists (select 1 from episode_file_mappings lf
          join file_assets lfa on lfa.id = lf.file_asset_id and lfa.missing_since is null
          where lf.episode_identity_id = ${item}))`;
}

/**
 * Candidate pre-filter: dispatches on the effective profile exactly like
 * `RepresentationProfileRepository.resolveForItem` (explicit assignment, else the domain default).
 */
function candidatePrefilterSql(
  type: CampaignsTable["type"],
  domain: "movie" | "series",
  item: SqlRef,
  profileColumn: SqlRef,
  allProfiles: readonly ProfileView[],
  domainDefault: ProfileView | null
) {
  if (type !== "missing") return hasLiveFileSql(domain, item);
  const slotsOf = (profile: ProfileView | null): SlotShape[] =>
    profile?.slots.length ? profile.slots : [{ key: "default", required: true }];
  const cases = allProfiles.map(
    (profile) =>
      sql`(${profileColumn} = ${profile.id} and ${missingSlotsSql(domain, item, slotsOf(profile))})`
  );
  const unassigned = allProfiles.length
    ? sql`(${profileColumn} is null or ${profileColumn} not in (${sql.join(allProfiles.map((profile) => profile.id))}))`
    : sql`1 = 1`;
  cases.push(sql`(${unassigned} and ${missingSlotsSql(domain, item, slotsOf(domainDefault))})`);
  return sql<boolean>`(${sql.join(cases, sql` or `)})`;
}

type RepRow = { id: string; slot_key: string; monitored: number; item_id: string; quality_profile_id:string|null };
type FileRow = { path: string; import_quality: string | null; size_bytes:number };
type LoadedFiles = Awaited<ReturnType<typeof loadCandidateFiles>>;

function appendTo<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** Batch-load representations and live files for one candidate page (no per-item queries). */
async function loadCandidateFiles(
  db: Db,
  domain: "movie" | "series",
  ids: readonly string[],
  episodeContext: readonly EpisodeSlotMonitoringContext[]
) {
  const reps = new Map<string, RepRow[]>();
  const repFiles = new Map<string, FileRow[]>();
  const legacyFiles = new Map<string, FileRow[]>();
  for (const part of chunks(ids)) {
    const rows: RepRow[] =
      domain === "movie"
        ? await db
            .selectFrom("movie_representations")
            .innerJoin("movie_editions", "movie_editions.id", "movie_representations.edition_id")
            .select([
              "movie_representations.id",
              "movie_representations.slot_key",
              "movie_representations.monitored",
              "movie_representations.quality_profile_id",
              "movie_editions.movie_identity_id as item_id",
            ])
            .where("movie_editions.movie_identity_id", "in", part)
            .where(sql<boolean>`movie_editions.id=(select chosen.id from movie_editions chosen where chosen.movie_identity_id=movie_editions.movie_identity_id order by chosen.is_default desc,chosen.id limit 1)` )
            .execute()
        : await db
            .selectFrom("episode_representations")
            .select(["id", "slot_key", "monitored", "quality_profile_id", "episode_identity_id as item_id"])
            .where("episode_identity_id", "in", part)
            .execute();
    for (const row of rows) appendTo(reps, row.item_id, row);
  }
  const monitoredRepIds = [...reps.values()]
    .flat()
    .filter((rep) => rep.monitored === 1)
    .map((rep) => rep.id);
  for (const part of chunks(monitoredRepIds)) {
    const rows =
      domain === "movie"
        ? await db
            .selectFrom("movie_representation_files")
            .innerJoin("file_assets", "file_assets.id", "movie_representation_files.file_asset_id")
            .select([
              "movie_representation_files.representation_id",
              "file_assets.path",
              "file_assets.import_quality",
              "file_assets.size_bytes",
            ])
            .where("movie_representation_files.representation_id", "in", part)
            .where("file_assets.missing_since", "is", null)
            .execute()
        : await db
            .selectFrom("episode_representation_files")
            .innerJoin(
              "file_assets",
              "file_assets.id",
              "episode_representation_files.file_asset_id"
            )
            .select([
              "episode_representation_files.representation_id",
              "file_assets.path",
              "file_assets.import_quality",
              "file_assets.size_bytes",
            ])
            .where("episode_representation_files.representation_id", "in", part)
            .where("file_assets.missing_since", "is", null)
            .execute();
    for (const row of rows)
      appendTo(repFiles, row.representation_id, {
        path: row.path,
        import_quality: row.import_quality,
        size_bytes:row.size_bytes,
      });
  }
  const withoutReps = ids.filter((id) => !reps.has(id));
  for (const part of chunks(withoutReps)) {
    const rows =
      domain === "movie"
        ? await db
            .selectFrom("movie_edition_files")
            .innerJoin("movie_editions", "movie_editions.id", "movie_edition_files.edition_id")
            .innerJoin("file_assets", "file_assets.id", "movie_edition_files.file_asset_id")
            .select([
              "movie_editions.movie_identity_id as item_id",
              "file_assets.path",
              "file_assets.import_quality",
              "file_assets.size_bytes",
            ])
            .where("movie_editions.movie_identity_id", "in", part)
            .where(sql<boolean>`movie_editions.id=(select chosen.id from movie_editions chosen where chosen.movie_identity_id=movie_editions.movie_identity_id order by chosen.is_default desc,chosen.id limit 1)` )
            .where("file_assets.missing_since", "is", null)
            .execute()
        : await db
            .selectFrom("episode_file_mappings")
            .innerJoin("file_assets", "file_assets.id", "episode_file_mappings.file_asset_id")
            .select([
              "episode_file_mappings.episode_identity_id as item_id",
              "file_assets.path",
              "file_assets.import_quality",
              "file_assets.size_bytes",
            ])
            .where("episode_file_mappings.episode_identity_id", "in", part)
            .where("file_assets.missing_since", "is", null)
            .execute();
    for (const row of rows)
      appendTo(legacyFiles, row.item_id, { path: row.path, import_quality: row.import_quality, size_bytes:row.size_bytes });
  }
  const { monitorIntents, seasonGates } =
    domain === "series"
      ? await readEpisodeSlotMonitoringContext(db, episodeContext)
      : {
          monitorIntents: new Map<string, Map<string, boolean>>(),
          seasonGates: new Map<string, Map<string, boolean>>(),
        };
  const upgradeProtectedItems=await protectedVideoItems(db,domain==="movie"?ids:[],domain==="series"?ids:[]);
  return { reps, repFiles, legacyFiles, monitorIntents, seasonGates, upgradeProtectedItems };
}

/**
 * Hunt target scan. Domains are visited in cursor-key order (`b:` books, `c:` comic issues,
 * `e:` episodes, `m:` movies); each is paged in SQL from the cursor, with the "has a live file for
 * this slot" test pre-filtered in SQL and representations/files batch-loaded per page. A page is
 * `complete` only when every domain was scanned to its end without reaching `limit` or `maxScan`.
 */
export async function collectHuntTargets(
  db: Db,
  campaign: Pick<CampaignsTable, "domain" | "type">,
  after: string | null,
  limit: number,
  options: CollectOptions = {}
): Promise<HuntTargetPage> {
  const { scope, policyOverride, onlyProfileId } = options;
  const maxScan = options.maxScan ?? HUNT_MAX_SCAN;
  // A small scan bound also shrinks the SQL page so the bound is honoured precisely.
  const pageSize = scope ? SCAN_PAGE : Math.max(1, Math.min(SCAN_PAGE, maxScan));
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
  let lastScanned: string | null = null;
  let limitHit = false;
  let scanCapHit = false;
  let scanned = 0;
  const push = (target: HuntTarget): boolean => {
    targets.push(target);
    if (targets.length >= limit) limitHit = true;
    return limitHit;
  };
  const overridden = (policy: DecisionPolicy): DecisionPolicy =>
    policyOverride && policy.profileId === policyOverride.profileId ? policyOverride : policy;
  const defaultPolicy = overridden(await loadDefaultPolicy(db));
  const profileCache = new Map<string, Awaited<ReturnType<typeof profiles.resolveForItem>>>();
  const policyCache = new Map<string, Awaited<ReturnType<typeof loadPolicyById>>>();
  // FE014 (opt-in): per-quality-profile "stop upgrades" rules. Empty (the default) = no change.
  const upgradeStopRules = campaign.type !== "missing" ? await loadUpgradeStopRules(db) : new Map<string, UpgradeStopRule>();
  const scanRegistry = new DomainBehaviorRegistry<{ scan: () => Promise<void> }>();
  scanRegistry.register({
    declaration: getDomain("book"),
    cursorNamespaces: ["b:"],
    ports: {
      scan: async () => {
        if (
          !scope &&
          campaign.type === "missing" &&
          (!campaign.domain || campaign.domain === "book")
        ) {
          const monitoring = new BookMonitoringService(db);
          // Book keys sort before every existing domain. If cursor has moved beyond b:, no Book is left.
          if (after === null || after.startsWith("b:") || after < "b:") {
            let afterId = after?.startsWith("b:") ? after.slice(2) : null;
            while (!limitHit) {
              const rows = await monitoring.wantedPage(afterId, Math.min(200, Math.max(20, limit)));
              if (!rows.length) break;
              for (const row of rows) {
                const target = {
                  resourceRef: row.resourceRef,
                  cursorKey: `b:${row.targetId}`,
                  representationSlot: row.format,
                };
                if (
                  (after === null || target.cursorKey > after) &&
                  !acquisitionBlocks.match({
                    domain: "book",
                    resourceRef: target.resourceRef,
                    representationSlot: row.format,
                  })
                ) {
                  lastScanned = maxKey(lastScanned, target.cursorKey);
                  if (push(target)) break;
                }
              }
              afterId = rows.at(-1)!.targetId;
            }
          }
        }
      },
    },
  });
  scanRegistry.register({
    declaration: getDomain("comic"),
    cursorNamespaces: ["c:"],
    ports: {
      scan: async () => {
        if (
          !scope &&
          !limitHit &&
          campaign.type === "missing" &&
          (!campaign.domain || campaign.domain === "comics")
        ) {
          const start = domainStart(after, "c:");
          let afterId = start.afterId;
          while (!start.skip && !limitHit) {
            let query = db
              .selectFrom("comic_issues")
              .innerJoin(
                "comic_series",
                "comic_series.identity_id",
                "comic_issues.series_identity_id"
              )
              .select([
                "comic_issues.identity_id",
                "comic_issues.store_date",
                "comic_issues.cover_date",
                "comic_issues.created_at",
              ])
              .select((eb) =>
                eb
                  .selectFrom("comic_issues as sibling")
                  .select((inner) => inner.fn.min("sibling.created_at").as("first"))
                  .whereRef("sibling.series_identity_id", "=", "comic_issues.series_identity_id")
                  .as("series_first_seen_at")
              )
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
              .orderBy("comic_issues.identity_id", "asc")
              .limit(pageSize);
            if (afterId !== null) query = query.where("comic_issues.identity_id", ">", afterId);
            const rows = await query.execute();
            for (const row of rows) {
              scanned++;
              const target = {
                resourceRef: `comic-issue:${row.identity_id}`,
                cursorKey: `c:${row.identity_id}`,
              };
              lastScanned = maxKey(lastScanned, target.cursorKey);
              if (
                comicIssueReleasedForHunt({
                  storeDate: row.store_date,
                  coverDate: row.cover_date,
                  createdAt: row.created_at,
                  seriesFirstSeenAt: row.series_first_seen_at ?? null,
                }) &&
                !acquisitionBlocks.match({ domain: "comic", resourceRef: target.resourceRef }) &&
                push(target)
              )
                break;
            }
            if (limitHit || rows.length < pageSize) break;
            afterId = rows.at(-1)!.identity_id;
            if (scanned >= maxScan) {
              scanCapHit = true;
              break;
            }
          }
        }
      },
    },
  });
  let allProfiles: ProfileView[] | null = null;
  async function scanVideo(domain: "movie" | "series") {
    if (scope ? domain !== "series" : campaign.domain !== null && campaign.domain !== domain)
      return;
    if (limitHit || scanCapHit) return;
    const prefix = domain === "movie" ? "m:" : "e:";
    const start = domainStart(after, prefix);
    if (start.skip) return;
    allProfiles ??= await profiles.list();
    const domainDefault = (await profiles.defaultFor(domain)) ?? null;
    let afterId = start.afterId;
    let inclusive = start.inclusive;
    while (!limitHit) {
      let rows: { id: string; profile_id: string | null; title:string }[];
      let episodeContext: EpisodeSlotMonitoringContext[] = [];
      if (domain === "movie") {
        let query = db
          .selectFrom("movies")
          .select(["identity_id as id", "representation_profile_id as profile_id", "title"])
          .where("monitored", "=", 1)
          .where(
            candidatePrefilterSql(
              campaign.type,
              "movie",
              sql.ref("movies.identity_id"),
              sql.ref("movies.representation_profile_id"),
              allProfiles,
              domainDefault
            )
          )
          .orderBy("identity_id", "asc")
          .limit(pageSize);
        if (afterId !== null) query = query.where("identity_id", inclusive ? ">=" : ">", afterId);
        rows = await query.execute();
      } else {
        let query = db
          .selectFrom("episodes")
          .innerJoin("series", "series.identity_id", "episodes.series_identity_id")
          .select([
            "episodes.identity_id as id",
            sql<string>`series.title || ' · S' || cast(episodes.season_number as text) || ' E' || cast(episodes.episode_number as text) || ' · ' || coalesce(episodes.title,'Untitled episode')`.as("title"),
            "series.representation_profile_id as profile_id",
            "episodes.series_identity_id",
            "episodes.season_number",
          ])
          .where(
            candidatePrefilterSql(
              campaign.type,
              "series",
              sql.ref("episodes.identity_id"),
              sql.ref("series.representation_profile_id"),
              allProfiles,
              domainDefault
            )
          )
          .orderBy("episodes.identity_id", "asc")
          .limit(pageSize);
        if (scope) {
          query = query
            .where("episodes.series_identity_id", "=", scope.seriesIdentityId)
            .where(episodeEligibilityPredicate(new Date(), "episodes", "series"));
          if (scope.episodeIdentityId)
            query = query.where("episodes.identity_id", "=", scope.episodeIdentityId);
        } else {
          // A realized slot cannot bypass native monitoring or an unknown/future air date.
          // All automatic video campaigns use the same current eligibility as Wanted/preview.
          query = query.where(episodeEligibilityPredicate(new Date(), "episodes", "series"));
        }
        if (afterId !== null)
          query = query.where("episodes.identity_id", inclusive ? ">=" : ">", afterId);
        const episodes = await query.execute();
        rows = episodes;
        episodeContext = episodes.map((episode) => ({
          identity_id: episode.id,
          series_identity_id: episode.series_identity_id,
          season_number: episode.season_number,
        }));
      }
      inclusive = false;
      scanned += rows.length;
      // No Hunt (missing, cutoff or upgrade) searches a movie before its minimum availability:
      // Radarr's missing and cutoff-unmet searches both skip movies that are not available.
      // `legacy_status` movies (pre-0131, owner decision 2026-10-28) stay ungated, as before.
      const availability =
        domain === "movie"
          ? await loadMovieAvailability(
              db,
              rows.map((row) => row.id)
            )
          : null;
      const available = rows.filter(
        (row) => availability === null || availability.get(row.id)?.automaticSearch === true
      );
      const loaded = await loadCandidateFiles(
        db,
        domain,
        available.map((row) => row.id),
        episodeContext
      );
      const availableIds = new Set(available.map((row) => row.id));
      for (const row of rows) {
        const baseCursorKey = `${prefix}${row.id}`;
        if (availableIds.has(row.id)) {
          const candidate: Candidate = { id: row.id, domain, profileId: row.profile_id, title:row.title };
          for (const target of await evaluateCandidate(candidate, baseCursorKey, loaded)) {
            if (after !== null && target.cursorKey <= after) continue;
            if (push(target)) break;
          }
          if (limitHit) break;
        }
        lastScanned = maxKey(lastScanned, baseCursorKey);
      }
      if (limitHit) break;
      if (rows.length < pageSize) break;
      afterId = rows.at(-1)!.id;
      // A Series scope inspects one bounded candidate page per call, as before.
      if (scope || scanned >= maxScan) {
        scanCapHit = true;
        break;
      }
    }
  }

  scanRegistry.register({
    declaration: getDomain("series"),
    cursorNamespaces: ["e:"],
    ports: {
      scan: async () => scanVideo("series"),
    },
  });
  scanRegistry.register({
    declaration: getDomain("movie"),
    cursorNamespaces: ["m:"],
    ports: {
      scan: async () => scanVideo("movie"),
    },
  });
  // Registration order is the durable b:/c:/e:/m: cursor order. All adapters share this page budget.
  for (const registration of scanRegistry.list())
    await scanRegistry.requirePort(registration, "scan")();

  async function evaluateCandidate(
    candidate: Candidate,
    baseCursorKey: string,
    loaded: LoadedFiles
  ): Promise<HuntTarget[]> {
    const out: HuntTarget[] = [];
    const resourceRef = `${candidate.domain === "movie" ? "movie" : "episode"}:${candidate.id}`;
    const itemBlock = acquisitionBlocks.match({ domain: candidate.domain, resourceRef,...(campaign.type!=="missing"?{title:candidate.title}:{}) });
    if (itemBlock && itemBlock.scopeType !== "representation") return out;
    const profileKey = `${candidate.domain}:${candidate.profileId ?? "default"}`;
    if (!profileCache.has(profileKey))
      profileCache.set(
        profileKey,
        campaign.type==="missing"?await profiles.resolveForItem(candidate.domain,candidate.profileId)
          :(candidate.profileId?await profiles.get(candidate.profileId):await profiles.defaultFor(candidate.domain))??null
      );
    const profile = profileCache.get(profileKey);
    const reps = loaded.reps.get(candidate.id) ?? [];
    const slots = profile?.slots.length
      ? profile.slots
      : [{ key: "default", required: true, qualityProfileId: null }];
    if(campaign.type!=="missing"){
      // Recorded Wanted evidence is the shared cutoff truth for both automatic campaign modes.
      // Unlike the legacy missing fallback, an unavailable explicit setup is not a default guess.
      const explicit=profile;
      const policies=new Map<string,DecisionPolicy>(policyCache);policies.set("default",defaultPolicy);
      const assignments=new Set([...(explicit?.slots??[{qualityProfileId:null}]).map(slot=>slot.qualityProfileId??"default"),...reps.filter(rep=>rep.monitored===1).map(rep=>rep.quality_profile_id).filter((id):id is string=>id!==null)]);
      for(const assignment of assignments){
        if(!policies.has(assignment)){try{const policy=overridden(await loadPolicyById(db,assignment));policyCache.set(assignment,policy);policies.set(assignment,policy);}catch{/* Shared evaluator reports unavailable policy as unknown. */}}
        const policy=policies.get(assignment);if(policy && onlyProfileId!==undefined && policy.profileId!==onlyProfileId)policies.set(assignment,{...policy,upgradesAllowed:false});
      }
      const files:VideoFileEvidence[]=[];
      for(const rep of reps)for(const file of loaded.repFiles.get(rep.id)??[])files.push({...file,item_id:candidate.id,representation_id:rep.id});
      for(const file of loaded.legacyFiles.get(candidate.id)??[])files.push({...file,item_id:candidate.id,representation_id:null});
      const evidence=await evaluateVideoWantedEvidence(db,{id:candidate.id,domain:candidate.domain,profile_id:candidate.profileId},resourceRef,"cutoff",{profiles,profileCache,policyCache:policies,reps,files,monitorIntents:loaded.monitorIntents,seasonGates:loaded.seasonGates,acquisitionBlocks,limitations:new Set<string>(),upgradeProtectedItems:loaded.upgradeProtectedItems});
      const positive=new Set(evidence.positiveEvidence.map(value=>value.slot)),ordered=[...(explicit?.slots.length?explicit.slots:[{key:"default"}])].sort((a,b)=>encodeURIComponent(a.key)<encodeURIComponent(b.key)?-1:encodeURIComponent(a.key)>encodeURIComponent(b.key)?1:0),multi=ordered.some(slot=>slot.key!=="default");
      let eligible=ordered.filter(slot=>positive.has(slot.key) && (scope?.representationSlot===undefined || scope.representationSlot===slot.key));
      // FE014 (opt-in): a slot whose quality profile stops upgrades for watched/long-owned items is
      // left out. Only read when at least one rule exists; facts are read once per item.
      if(upgradeStopRules.size && eligible.length){
        const facts=await upgradeStopFacts(db,candidate.domain==="movie"?"movie":"episode",candidate.id),now=new Date();
        eligible=eligible.filter(slot=>{
          const rep=reps.find(row=>row.slot_key===slot.key && row.monitored===1);
          const profileId=rep?.quality_profile_id??("qualityProfileId" in slot?slot.qualityProfileId:null)??defaultPolicy.profileId;
          return upgradeStopReason(upgradeStopRules.get(profileId),facts,now)===null;
        });
      }
      return eligible.map(slot=>({resourceRef,cursorKey:multi?`${baseCursorKey}:r:${encodeURIComponent(slot.key)}`:baseCursorKey,...(multi || scope?{representationSlot:slot.key}:{})}));
    }
    const orderedSlots = [...slots].sort((a, b) => {
      const left = encodeURIComponent(a.key);
      const right = encodeURIComponent(b.key);
      return left < right ? -1 : left > right ? 1 : 0;
    });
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
      if (!seriesSlotFallback(loaded.seasonGates, candidate.id, slot.key, true)) continue;
      if (
        matching.length
          ? !matching.some((rep) => rep.monitored === 1)
          : !seriesSlotFallback(loaded.monitorIntents, candidate.id, slot.key, slot.required)
      )
        continue;
      let files: FileRow[] = [];
      const ids = matching.filter((rep) => rep.monitored === 1).map((rep) => rep.id);
      if (ids.length) files = ids.flatMap((id) => loaded.repFiles.get(id) ?? []);
      else if (reps.length === 0 && slot.key === "default")
        files = loaded.legacyFiles.get(candidate.id) ?? [];
      let eligible = false;
      if (campaign.type === "missing") eligible = files.length === 0;
      if (eligible)
        out.push({
          resourceRef,
          cursorKey: multiRepresentation
            ? `${baseCursorKey}:r:${encodeURIComponent(slot.key)}`
            : baseCursorKey,
          ...(multiRepresentation || scope ? { representationSlot: slot.key } : {}),
        });
    }
    return out;
  }

  const complete = !limitHit && !scanCapHit;
  // Past everything inspected; never behind the incoming cursor or the last returned target.
  const nextCursor = maxKey(after, lastScanned, targets.at(-1)?.cursorKey ?? null);
  return { targets, nextCursor, complete };
}

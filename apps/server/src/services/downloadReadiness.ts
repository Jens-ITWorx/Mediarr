import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import type { Db, DownloadClientsTable, DownloadClientObservedJobsTable, GrabsTable, Selectable } from "@mediarr/database";
import { ACTIVE_GRAB_STATUSES, type DownloadRowCategoryDrift, type DownloadRowDestination } from "@mediarr/contracts/list-responses";
import { domainCategoryKey, effectiveCategory, parseDomainCategories } from "@mediarr/download-clients";
import { RepresentationProfileRepository, resolveVideoRoots } from "@mediarr/domain";
import { DEFAULT_TEMPLATES, NamingEngine, namingOptionsFromSettings } from "@mediarr/naming";
import { parseRelease } from "@mediarr/release-engine";
import { isWithin, type RegisteredRoot } from "@mediarr/storage";
import { hiddenVideoTitles } from "./videoLibraryFilters.js";

/** Evidence counts only when it is dated, not from the future and no older than `maxAge`. */
export function isFreshEvidence(at: string | null, maxAge: number, now: number = Date.now()): boolean {
  return (
    at !== null &&
    Number.isFinite(Date.parse(at)) &&
    Date.parse(at) <= now + 5_000 &&
    now - Date.parse(at) <= maxAge
  );
}

const QUEUE_EVIDENCE_MAX_AGE_MS = 15 * 60_000;

/** The recorded inventory used by Full takeover and the cutover checklist. */
export async function readDownloadQueueEvidence(db: Db, clientIds?: string[]) {
  let query = db
    .selectFrom("download_clients")
    .leftJoin("download_client_health", "download_client_health.client_id", "download_clients.id")
    .select(["download_clients.id", "download_clients.updated_at as configuredAt",
      "download_client_health.state", "download_client_health.last_test_at", "download_client_health.job_count"])
    .where("download_clients.enabled", "=", 1)
    .orderBy("download_clients.id");
  if (clientIds?.length === 0) return { clients: [], observed: [] };
  if (clientIds) query = query.where("download_clients.id", "in", clientIds);
  const clients = await query.execute();
  const observed = clients.length === 0 ? [] : await db
    .selectFrom("download_client_observed_jobs")
    .select(["id", "client_id", "ownership", "grab_id", "last_seen_at"])
    .where("client_id", "in", clients.map((client) => client.id))
    .where("gone_at", "is", null)
    .orderBy("id")
    .execute();
  return { clients, observed };
}

type QueueEvidence = Awaited<ReturnType<typeof readDownloadQueueEvidence>>;

export function assessDownloadQueueEvidence(
  client: QueueEvidence["clients"][number],
  observed: QueueEvidence["observed"],
  now: number = Date.now()
) {
  const jobs = observed.filter((job) => job.client_id === client.id);
  const observedAt = Date.parse(client.last_test_at ?? "");
  const configuredAt = Date.parse(client.configuredAt);
  return {
    healthy: client.state === "healthy"
      && isFreshEvidence(client.last_test_at, QUEUE_EVIDENCE_MAX_AGE_MS, now)
      && client.job_count !== null
      && Number.isFinite(configuredAt)
      && configuredAt <= observedAt,
    complete: jobs.length === client.job_count
      && jobs.every((job) => isFreshEvidence(job.last_seen_at, QUEUE_EVIDENCE_MAX_AGE_MS, now)),
    owned: jobs.every((job) => job.ownership === "mediarr" && job.grab_id !== null),
  };
}

/** Internal only: hashes current client identity/routing, never exposes credentials or this hash. */
export function nativeCategoryBinding(client: DownloadClientsTable, rawDomainCategories: string | null): string {
  return createHash("sha256").update(JSON.stringify([1, client.id, client.kind, client.host, client.port, client.use_ssl,
    client.url_base, client.username, client.password, client.api_key, client.category, client.settings, rawDomainCategories])).digest("hex");
}
export async function categoryConfiguration(db: Db, clientId: string): Promise<string | null> {
  return (await db.selectFrom("app_settings").select("value").where("key", "=", domainCategoryKey(clientId)).executeTakeFirst())?.value ?? null;
}
const categoryEvidence = z.object({ version: z.literal(1), category: z.string().max(256), configBinding: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
type ObservedJob = Selectable<DownloadClientObservedJobsTable>;
const domains: Record<string, string> = { movie: "movie", episode: "series", season: "series", seasons: "series", series: "series", album: "music",
  "book-work": "book-work", "book-edition": "book-edition", "comic-issue": "comic-issue", "comic-volume": "comic-volume", "audiobook": "audiobook", "audiobook-edition": "audiobook" };

export function categoryDrift(input: {
  grab: GrabsTable; observation: ObservedJob | null; client: DownloadClientsTable | null;
  rawDomainCategories: string | null; healthy: boolean; now?: Date;
}): DownloadRowCategoryDrift {
  const unknown = (reason: DownloadRowCategoryDrift["reason"]): DownloadRowCategoryDrift => ({ state: "unknown", expected: null, reported: null, observedAt: null, reason });
  const { grab, observation, client } = input;
  const externalId = (value: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value) ? value.toLowerCase() : value;
  if (!observation || !client || observation.ownership !== "mediarr" || observation.grab_id !== grab.id ||
      client.id !== grab.download_client_id || observation.client_id !== client.id || !grab.external_client_job_id ||
      externalId(observation.external_id) !== externalId(grab.external_client_job_id) || observation.gone_at) return unknown("identity-unproven");
  const observed = Date.parse(observation.last_seen_at), now = (input.now ?? new Date()).getTime();
  if (!Number.isFinite(observed) || observed > now || now - observed > 10 * 60_000) return unknown("stale");
  if (!input.healthy || client.enabled !== 1) return unknown("client-unhealthy");
  let parsed: z.infer<typeof categoryEvidence>;
  try { parsed = categoryEvidence.parse(JSON.parse(observation.native_category_evidence ?? "null")); } catch { return unknown("not-reported"); }
  if (parsed.category !== (observation.category ?? "")) return unknown("not-reported");
  if (parsed.configBinding !== nativeCategoryBinding(client, input.rawDomainCategories)) return unknown("configuration-changed");
  const domain = grab.resource_ref ? domains[grab.resource_ref.split(":")[0]!] : null;
  if (!domain) return unknown("identity-unproven");
  let domainCategories: unknown;
  try { domainCategories = input.rawDomainCategories ? JSON.parse(input.rawDomainCategories) : null; } catch { return unknown("configuration-changed"); }
  const expected = effectiveCategory({ acquisitionDomain: domain, representation: grab.representation_slot, clientCategory: client.category,
    domainCategories: parseDomainCategories(domainCategories) }).category;
  if (expected.length > 256 || /\p{Cc}/u.test(expected)) return unknown("configuration-changed");
  return { state: expected === parsed.category ? "match" : "changed", expected, reported: parsed.category,
    observedAt: observation.last_seen_at, reason: null };
}

export async function downloadCategoryDrifts(db: Db, grabs: readonly GrabsTable[], observed: readonly ObservedJob[]) {
  const ids = [...new Set(grabs.flatMap(grab => grab.download_client_id ? [grab.download_client_id] : []))];
  const clients = ids.length ? await db.selectFrom("download_clients").selectAll().where("id", "in", ids).execute() : [];
  const health = ids.length ? await db.selectFrom("download_client_health").select(["client_id", "state", "last_ok_at"]).where("client_id", "in", ids).execute() : [];
  const keys = ids.map(domainCategoryKey);
  const settings = keys.length ? await db.selectFrom("app_settings").select(["key", "value"]).where("key", "in", keys).execute() : [];
  return new Map(grabs.filter(grab => (ACTIVE_GRAB_STATUSES as readonly string[]).includes(grab.status)).map(grab => {
    const observations = observed.filter(row => row.grab_id === grab.id);
    const observation = observations.length === 1 ? observations[0]! : null;
    const client = clients.find(row => row.id === grab.download_client_id) ?? null, state = health.find(row => row.client_id === grab.download_client_id);
    return [grab.id, categoryDrift({ grab, observation, client, rawDomainCategories: settings.find(row => row.key === domainCategoryKey(grab.download_client_id ?? ""))?.value ?? null,
      healthy: Boolean(state?.state === "healthy" && state.last_ok_at && observation && state.last_ok_at >= observation.last_seen_at) })] as const;
  }));
}

/** Current canonical TITLE folder only. A cached GET never creates a representation or probes disk. */
export async function plannedDownloadDestinations(db: Db, grabs: readonly GrabsTable[], input: {
  roots: readonly RegisteredRoot[]; libraryRoots: { movie: string; series: string };
}) {
  const out = new Map<string, DownloadRowDestination>();
  const rows = await db.selectFrom("app_settings").select(["key", "value"]).where("key", "like", "naming.%").execute();
  const templates: Record<keyof typeof DEFAULT_TEMPLATES, string> = { ...DEFAULT_TEMPLATES };
  for (const row of rows) {
    const name = row.key.slice(7) as keyof typeof templates;
    if (Object.hasOwn(templates, name)) templates[name] = row.value;
  }
  const naming = new NamingEngine({ templates, ...namingOptionsFromSettings(rows) }), profiles = new RepresentationProfileRepository(db);
  const placement = (await db.selectFrom("app_settings").select("value").where("key", "=", "representation.placement").executeTakeFirst())?.value === "merged" ? "merged" : "split";
  const rootRows = await db.selectFrom("root_folders").select(["id", "domain", "path", "label"]).where("domain", "in", ["movie", "series"]).execute();
  const ids = (kind: string) => [...new Set(grabs.flatMap(grab => grab.resource_ref?.startsWith(`${kind}:`) ? [grab.resource_ref.slice(kind.length + 1)] : []))];
  const movieIds = ids("movie"), episodeIds = ids("episode");
  const movieRows = movieIds.length ? await db.selectFrom("movies").select(["identity_id", "title", "year", "representation_profile_id"]).where("identity_id", "in", movieIds).execute() : [];
  const episodeRows = episodeIds.length ? await db.selectFrom("episodes").innerJoin("series", "series.identity_id", "episodes.series_identity_id")
    .select(["episodes.identity_id as episodeId", "series.identity_id", "series.title", "series.year", "series.representation_profile_id"]).where("episodes.identity_id", "in", episodeIds).execute() : [];
  const repIds = [...new Set(grabs.flatMap(grab => grab.representation_slot_id ? [grab.representation_slot_id] : []))];
  const movieReps = repIds.length ? await db.selectFrom("movie_representations").innerJoin("movie_editions", "movie_editions.id", "movie_representations.edition_id")
    .select(["movie_representations.id", "movie_representations.slot_key", "movie_representations.root_folder_id", "movie_editions.movie_identity_id", "movie_editions.is_default"])
    .where("movie_representations.id", "in", repIds).execute() : [];
  const episodeReps = repIds.length ? await db.selectFrom("episode_representations").select(["id", "slot_key", "root_folder_id", "episode_identity_id"]).where("id", "in", repIds).execute() : [];
  const hiddenMovies = await hiddenVideoTitles(db, "movie", movieIds), hiddenSeries = await hiddenVideoTitles(db, "series", [...new Set(episodeRows.map(row => row.identity_id))]);
  const profileCache = new Map<string, ReturnType<RepresentationProfileRepository["get"]>>();
  for (const grab of grabs) {
    if (!(ACTIVE_GRAB_STATUSES as readonly string[]).includes(grab.status)) continue;
    const unknown = (reason: DownloadRowDestination["reason"]) => out.set(grab.id, { state: "unknown", scope: "title-folder", rootLabel: null, relativeFolder: null, source: null, reason });
    const ref = /^(movie|episode):([^:]+)$/.exec(grab.resource_ref ?? "");
    if (!ref) { unknown(/^(season|seasons|series):/.test(grab.resource_ref ?? "") ? "multi-target" : "unsupported-domain"); continue; }
    const parsed = parseRelease(grab.release_title);
    if ((parsed.seasons.length > 0 && ref[1] === "movie") || parsed.isCompleteSeries ||
        parsed.seasons.length > 1 || (parsed.seasons.length > 0 && !parsed.episodes.length) || parsed.episodes.length > 1) { unknown("multi-target"); continue; }
    if (!grab.representation_slot_id || !grab.representation_slot_key) { unknown("slot-unbound"); continue; }
    try {
      const movie = ref[1] === "movie" ? movieRows.find(row => row.identity_id === ref[2]) : null;
      const episode = ref[1] === "episode" ? episodeRows.find(row => row.episodeId === ref[2]) : null;
      const owner = movie ?? episode, domain = movie ? "movie" as const : "series" as const;
      if (!owner) { unknown("slot-unbound"); continue; }
      if ((movie ? hiddenMovies : hiddenSeries).has(owner.identity_id)) { unknown("root-unavailable"); continue; }
      const profileKey = owner.representation_profile_id ?? `default:${domain}`;
      if (!profileCache.has(profileKey)) profileCache.set(profileKey, owner.representation_profile_id ? profiles.get(owner.representation_profile_id) : profiles.defaultFor(domain));
      const profile = await profileCache.get(profileKey)!;
      const slot = profile?.slots.find(candidate => candidate.key === grab.representation_slot_key);
      if (!profile || !slot) { unknown("configuration-changed"); continue; }
      const rep = movie ? movieReps.find(row => row.id === grab.representation_slot_id && row.movie_identity_id === owner.identity_id && row.is_default === 1)
        : episodeReps.find(row => row.id === grab.representation_slot_id && row.episode_identity_id === ref[2]);
      if (!rep || rep.slot_key !== slot.key) { unknown("slot-unbound"); continue; }
      const roots = await resolveVideoRoots(db, { domain, id: owner.identity_id }, profile, slot.key, placement);
      if (roots.configuredRootFolderId !== rep.root_folder_id) { unknown("configuration-changed"); continue; }
      const rootId = placement === "merged" ? roots.placementRootFolderId : rep.root_folder_id;
      const root = rootId ? rootRows.find(row => row.id === rootId && row.domain === domain) : null;
      const rootPath = root?.path ?? (!rootId ? input.libraryRoots[domain] : null);
      if (!rootPath || !input.roots.some(candidate => candidate.kind === "library" && candidate.domain === domain && candidate.writable && isWithin(path.resolve(candidate.path), path.resolve(rootPath)))) { unknown("root-unavailable"); continue; }
      const relativeFolder = naming.previewLibraryFolder({ domain, title: owner.title, year: owner.year, representation: slot.label || slot.key });
      // Full import path budgeting can shorten long directory components. Without the final file,
      // do not promise a folder whose name could still be shortened by that budget.
      if (!relativeFolder || Buffer.byteLength(relativeFolder) > 120 || Buffer.byteLength(path.join(rootPath, relativeFolder)) > 180 ||
          rootPath.split(/[\\/]/).some(component => Buffer.byteLength(component) > 120)) { unknown("naming-unknown"); continue; }
      const target = path.resolve(rootPath, relativeFolder);
      if (input.roots.some(candidate => (candidate.domain === "adult" || candidate.id === "library:adult") &&
          (isWithin(path.resolve(candidate.path), target) || isWithin(target, path.resolve(candidate.path))))) { unknown("root-unavailable"); continue; }
      const label = root?.label && root.label.length <= 160 && !/[\\/\p{Cc}]/u.test(root.label) && !/^[A-Za-z]:/.test(root.label) ? root.label : null;
      out.set(grab.id, { state: "planned", scope: "title-folder", rootLabel: label, relativeFolder, source: "current-canonical-policy", reason: null });
    } catch { unknown("configuration-changed"); }
  }
  return out;
}

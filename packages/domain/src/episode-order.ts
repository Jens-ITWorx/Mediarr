import { createHash } from "node:crypto";
import { sql, type Db } from "@mediarr/database";
import { withRepresentationWrite } from "./representation-write.js";
import { IdentityRepository } from "./identity.js";

export type EpisodeOrderKind = "aired" | "dvd" | "absolute";
export interface ProviderEpisodeOrderOption {
  id: string; name: string; type: number; episodeCount: number; groupCount: number;
}
export interface ProviderEpisodeOrder extends ProviderEpisodeOrderOption {
  groups: { id: string; name: string; order: number; episodes: { id: string; order: number; season: number; episode: number }[] }[];
}
export interface CanonicalOrderEpisode {
  id: string; season: number; episode: number; absolute: number | null;
  providerEpisodeId: string | null; ambiguousAlias: boolean;
}
export interface CompiledEpisodeOrderMember {
  episodeId: string; providerEpisodeId: string; canonicalSeason: number; canonicalEpisode: number;
  season: number | null; episode: number; absolute: number | null;
}
export class EpisodeOrderNeedsReviewError extends Error {
  readonly code = "EPISODE_ORDER_NEEDS_REVIEW";
  constructor(readonly reasons: string[]) { super("The selected provider episode order requires renewed review."); this.name = "EpisodeOrderNeedsReviewError"; }
}
export const episodeOrderDigest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** Only provider IDs bind identities. Labels, titles and approximate durations never do. */
export function compileEpisodeOrder(catalog: readonly CanonicalOrderEpisode[], order: ProviderEpisodeOrder): { members: CompiledEpisodeOrderMember[]; reasons: string[]; providerRevision: string } {
  const reasons = new Set<string>(); const members: CompiledEpisodeOrderMember[] = [];
  if (catalog.length === 0) reasons.add("canonical-catalog-empty");
  if (catalog.length > 5000 || order.episodeCount > 5000 || order.groups.length > 1000)
    return { members, reasons: ["inspection-budget"], providerRevision: episodeOrderDigest([order.id, "over-budget"]) };
  if (catalog.length > 5000 || order.episodeCount > 5000 || order.groups.length > 1000) reasons.add("inspection-budget");
  if (![2, 3].includes(order.type)) reasons.add("unsupported-provider-order");
  if (order.type === 2 && order.groups.length !== 1) reasons.add("ambiguous-absolute-groups");
  if (order.groups.length !== order.groupCount || order.groups.reduce((sum, group) => sum + group.episodes.length, 0) !== order.episodeCount) reasons.add("incomplete-provider-response");
  const aliasCounts = new Map<string, number>();
  for (const row of catalog) if (row.providerEpisodeId) aliasCounts.set(row.providerEpisodeId, (aliasCounts.get(row.providerEpisodeId) ?? 0) + 1);
  const byAlias = new Map(catalog.flatMap((row) => row.providerEpisodeId ? [[row.providerEpisodeId, row] as const] : []));
  const usedIds = new Set<string>(), seasons = new Set<number>();
  for (const group of order.groups) {
    if (!Number.isSafeInteger(group.order) || group.order < 0 || group.order > 999 || seasons.has(group.order)) reasons.add("ambiguous-provider-season");
    seasons.add(group.order);
    const indexes = new Set(group.episodes.map((episode) => episode.order));
    if (indexes.size !== group.episodes.length || group.episodes.some((episode) => !Number.isSafeInteger(episode.order) || episode.order < 0 || episode.order >= group.episodes.length)) reasons.add("ambiguous-provider-episode");
    for (const entry of group.episodes) {
      if (!Number.isSafeInteger(entry.order) || entry.order < 0 || entry.order >= group.episodes.length) continue;
      if (!/^[1-9]\d*$/.test(entry.id) || usedIds.has(entry.id)) reasons.add("duplicate-or-invalid-provider-identity");
      usedIds.add(entry.id);
      const current = byAlias.get(entry.id);
      if (!current) { reasons.add("provider-episode-not-in-catalog"); continue; }
      if (current.ambiguousAlias || aliasCounts.get(entry.id) !== 1) { reasons.add("ambiguous-episode-alias"); continue; }
      if (entry.season !== current.season || entry.episode !== current.episode) { reasons.add("canonical-provider-coordinate-drift"); continue; }
      members.push({ episodeId: current.id, providerEpisodeId: entry.id, canonicalSeason: current.season, canonicalEpisode: current.episode,
        season: order.type === 2 ? null : group.order, episode: entry.order + 1, absolute: order.type === 2 ? entry.order + 1 : null });
    }
  }
  const mappedIds = new Set(members.map((member) => member.episodeId));
  if (catalog.some((row) => !row.providerEpisodeId || row.ambiguousAlias || !mappedIds.has(row.id))) reasons.add("unmapped-canonical-episodes");
  const providerRevision = episodeOrderDigest({ id: order.id, type: order.type, groups: [...order.groups].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)).map((group) => ({ id: group.id, order: group.order, episodes: [...group.episodes].sort((a, b) => a.order - b.order).map((entry) => ({ ...entry })) })) });
  return { members, reasons: [...reasons].sort(), providerRevision };
}

/** Bounded skinny catalog read for review/CAS; acquisition uses indexed member reads below. */
export async function readEpisodeOrderCatalog(db: Db, seriesId: string): Promise<CanonicalOrderEpisode[]> {
  const rows = await db.selectFrom("episodes").select(["identity_id", "season_number", "episode_number", "absolute_number"]).where("series_identity_id", "=", seriesId).orderBy("identity_id").limit(5001).execute();
  if (rows.length > 5000) throw new EpisodeOrderNeedsReviewError(["inspection-budget"]);
  const aliases = rows.length ? await db.selectFrom("external_aliases").select(["identity_id", "value", "verified_at", "confidence"]).where("provider", "=", "tmdb").where("namespace", "=", "episode").where("identity_id", "in", rows.map((row) => row.identity_id)).limit(5001).execute() : [];
  if (aliases.length > 5000) throw new EpisodeOrderNeedsReviewError(["ambiguous-episode-alias"]);
  const values = [...new Set(aliases.map((alias) => alias.value))];
  const owners = values.length ? await db.selectFrom("external_aliases").select(["identity_id", "value"]).where("provider", "=", "tmdb").where("namespace", "=", "episode").where("value", "in", values).limit(10001).execute() : [];
  if (owners.length > 10000) throw new EpisodeOrderNeedsReviewError(["ambiguous-episode-alias"]);
  const byIdentity = new Map<string, typeof aliases>();
  for (const alias of aliases) { const rows = byIdentity.get(alias.identity_id) ?? []; rows.push(alias); byIdentity.set(alias.identity_id, rows); }
  const ownerCounts = new Map<string, number>();
  for (const owner of owners) ownerCounts.set(owner.value, (ownerCounts.get(owner.value) ?? 0) + 1);
  return rows.map((row) => {
    const matches = (byIdentity.get(row.identity_id) ?? []).filter((alias) => alias.verified_at !== null && alias.confidence >= 0.9 && /^[1-9]\d*$/.test(alias.value));
    const value = matches.length === 1 ? matches[0]!.value : null;
    return { id: row.identity_id, season: row.season_number, episode: row.episode_number, absolute: row.absolute_number, providerEpisodeId: value,
      ambiguousAlias: matches.length > 1 || value !== null && ownerCounts.get(value) !== 1 };
  });
}

export async function verifiedSeriesTmdbOrderIdentity(db: Db, seriesId: string): Promise<string> {
  const aliases = await db.selectFrom("external_aliases").select(["value", "verified_at", "confidence"]).where("identity_id", "=", seriesId).where("provider", "=", "tmdb").where("namespace", "=", "series").limit(2).execute();
  const source = aliases[0];
  if (aliases.length !== 1 || !source || !/^[1-9]\d*$/.test(source.value) || !source.verified_at || source.confidence < 0.9) throw new EpisodeOrderNeedsReviewError(["series-provider-identity-unverified"]);
  if (await db.selectFrom("external_aliases").select("id").where("provider", "=", "tmdb").where("namespace", "=", "series").where("value", "=", source.value).where("identity_id", "!=", seriesId).limit(1).executeTakeFirst()) throw new EpisodeOrderNeedsReviewError(["ambiguous-series-provider-identity"]);
  return source.value;
}

/** Governed episode sync binds the actual provider ID once; a changed ID is reviewed, never guessed. */
export async function bindTmdbEpisodeOrderIdentity(db: Db, input: { seriesId: string; episodeId: string; tmdbSeriesId: string; providerEpisodeId: string; season: number; episode: number }, authorize: (db: Db) => Promise<void>): Promise<void> {
  const verify = async (exec: Db) => {
    if (!/^[1-9]\d*$/.test(input.providerEpisodeId) || await verifiedSeriesTmdbOrderIdentity(exec, input.seriesId) !== input.tmdbSeriesId) throw new EpisodeOrderNeedsReviewError(["series-provider-identity-changed"]);
    const episode = await exec.selectFrom("episodes").select(["series_identity_id", "season_number", "episode_number"]).where("identity_id", "=", input.episodeId).executeTakeFirst();
    if (!episode || episode.series_identity_id !== input.seriesId || episode.season_number !== input.season || episode.episode_number !== input.episode) throw new EpisodeOrderNeedsReviewError(["canonical-provider-coordinate-drift"]);
    const aliases = await exec.selectFrom("external_aliases").select(["value", "verified_at", "confidence"]).where("identity_id", "=", input.episodeId).where("provider", "=", "tmdb").where("namespace", "=", "episode").limit(2).execute();
    if (aliases.length > 1 || aliases.some((alias) => alias.value !== input.providerEpisodeId)) throw new EpisodeOrderNeedsReviewError(["episode-provider-identity-changed"]);
    if (await exec.selectFrom("external_aliases").select("id").where("provider", "=", "tmdb").where("namespace", "=", "episode").where("value", "=", input.providerEpisodeId).where("identity_id", "!=", input.episodeId).limit(1).executeTakeFirst()) throw new EpisodeOrderNeedsReviewError(["ambiguous-episode-alias"]);
    return aliases.length === 1 && aliases[0]!.verified_at !== null && aliases[0]!.confidence >= 0.9;
  };
  if (await verify(db)) return;
  await withRepresentationWrite(db, async (trx) => {
    await authorize(trx);
    if (!await verify(trx)) {
      const result = await new IdentityRepository(trx).setExternalAlias(input.episodeId, { provider: "tmdb", namespace: "episode", value: input.providerEpisodeId, confidence: 1 });
      if (result.conflictId) throw new EpisodeOrderNeedsReviewError(["ambiguous-episode-alias"]);
    }
    await authorize(trx);
  });
}

/** Indexed relational drift checks, not a repeated JSON/catalog parse on each search/import. */
export async function assertSeriesEpisodeOrderCurrent(db: Db, seriesId: string) {
  const selection = await db.selectFrom("series_episode_order_selections").selectAll().where("series_identity_id", "=", seriesId).executeTakeFirst();
  if (!selection) return null;
  if (selection.kind === "aired") {
    if (selection.provider !== null || selection.provider_order_id !== null || selection.provider_series_id !== null) throw new EpisodeOrderNeedsReviewError(["invalid-order-selection"]);
    return selection;
  }
  if (!["dvd", "absolute"].includes(selection.kind) || selection.provider !== "tmdb" || !selection.provider_order_id || !selection.provider_revision || await verifiedSeriesTmdbOrderIdentity(db, seriesId) !== selection.provider_series_id) throw new EpisodeOrderNeedsReviewError(["series-provider-identity-changed"]);
  const missing = await db.selectFrom("episodes as e").leftJoin("series_episode_order_members as m", (join) => join.onRef("m.episode_identity_id", "=", "e.identity_id").on("m.series_identity_id", "=", seriesId))
    .select("e.identity_id").where("e.series_identity_id", "=", seriesId).where((eb) => eb.or([eb("m.episode_identity_id", "is", null), eb("m.canonical_season", "!=", eb.ref("e.season_number")), eb("m.canonical_episode", "!=", eb.ref("e.episode_number"))])).limit(1).executeTakeFirst();
  const extra = await db.selectFrom("series_episode_order_members as m").leftJoin("episodes as e", "e.identity_id", "m.episode_identity_id").select("m.episode_identity_id").where("m.series_identity_id", "=", seriesId)
    .where((eb) => eb.or([eb("e.identity_id", "is", null), eb("e.series_identity_id", "!=", seriesId), sql<boolean>`not exists (select 1 from external_aliases a where a.identity_id = m.episode_identity_id and a.provider = 'tmdb' and a.namespace = 'episode' and a.value = m.provider_episode_id and a.verified_at is not null and a.confidence >= 0.9)`, sql<boolean>`exists (select 1 from external_aliases a where a.provider = 'tmdb' and a.namespace = 'episode' and a.value = m.provider_episode_id and a.identity_id <> m.episode_identity_id)`])).limit(1).executeTakeFirst();
  if (missing || extra) throw new EpisodeOrderNeedsReviewError(["canonical-catalog-or-provider-alias-drift"]);
  return selection;
}

export async function readEpisodeNumbering(db: Db, seriesId: string, episodeId: string) {
  const selection = await assertSeriesEpisodeOrderCurrent(db, seriesId);
  const episode = await db.selectFrom("episodes").select(["identity_id", "season_number", "episode_number", "absolute_number"]).where("identity_id", "=", episodeId).where("series_identity_id", "=", seriesId).executeTakeFirst();
  if (!episode) throw new EpisodeOrderNeedsReviewError(["episode-identity-unavailable"]);
  if (!selection || selection.kind === "aired") return { kind: "aired" as const, revision: selection?.revision ?? "aired-default", season: episode.season_number, episode: episode.episode_number, absolute: episode.absolute_number };
  const member = await db.selectFrom("series_episode_order_members").selectAll().where("series_identity_id", "=", seriesId).where("episode_identity_id", "=", episodeId).executeTakeFirst();
  if (!member || !Number.isSafeInteger(member.ordered_episode) || member.ordered_episode <= 0 || selection.kind === "absolute" && (member.ordered_season !== null || member.absolute_number !== member.ordered_episode) || selection.kind === "dvd" && (member.ordered_season === null || member.ordered_season < 0 || member.absolute_number !== null)) throw new EpisodeOrderNeedsReviewError(["invalid-order-member"]);
  return { kind: selection.kind, revision: selection.revision, season: member.ordered_season, episode: member.ordered_episode, absolute: member.absolute_number };
}

export interface SelectedEpisodeNumbering { kind: "dvd" | "absolute"; season: number | null; episode: number; absolute: number | null }
export function episodeOrderNaming(episodes: readonly { identityId: string; seasonNumber: number; episodeNumber: number; absoluteNumber: number | null }[], order: { kind: EpisodeOrderKind; revision: string; members: ReadonlyMap<string, SelectedEpisodeNumbering> }) {
  if (!episodes.length) throw new EpisodeOrderNeedsReviewError(["episode-identity-unavailable"]);
  if (order.kind === "aired") return { season: episodes[0]!.seasonNumber, episodes: episodes.map((episode) => episode.episodeNumber), absoluteEpisodes: episodes.map((episode) => episode.absoluteNumber), namingMode: null, revision: order.revision };
  const mapped = episodes.map((episode) => order.members.get(episode.identityId));
  if (mapped.some((member) => !member || member.kind !== order.kind)) throw new EpisodeOrderNeedsReviewError(["unmapped-canonical-episodes"]);
  const seasons = new Set(mapped.map((member) => member!.season));
  if (order.kind === "dvd" && seasons.size !== 1 || order.kind === "absolute" && new Set(episodes.map((episode) => episode.seasonNumber)).size !== 1) throw new EpisodeOrderNeedsReviewError(["file-spans-order-seasons"]);
  return { season: order.kind === "dvd" ? mapped[0]!.season! : episodes[0]!.seasonNumber, episodes: mapped.map((member) => member!.episode), absoluteEpisodes: mapped.map((member) => member!.absolute), namingMode: order.kind === "absolute" ? "anime" as const : "standard" as const, revision: order.revision };
}
/** One bounded projection for a series page/import/rename; canonical episode columns stay unchanged. */
export async function readSeriesEpisodeOrderNumbers(db: Db, seriesId: string): Promise<{ kind: EpisodeOrderKind; revision: string; members: Map<string, SelectedEpisodeNumbering> }> {
  const selection = await assertSeriesEpisodeOrderCurrent(db, seriesId);
  if (!selection || selection.kind === "aired") return { kind: "aired", revision: selection?.revision ?? "aired-default", members: new Map() };
  const rows = await db.selectFrom("series_episode_order_members").selectAll().where("series_identity_id", "=", seriesId).limit(5001).execute();
  if (rows.length > 5000) throw new EpisodeOrderNeedsReviewError(["inspection-budget"]);
  const members = new Map<string, SelectedEpisodeNumbering>();
  for (const row of rows) {
    if (!Number.isSafeInteger(row.ordered_episode) || row.ordered_episode <= 0 || selection.kind === "absolute" && (row.ordered_season !== null || row.absolute_number !== row.ordered_episode) || selection.kind === "dvd" && (row.ordered_season === null || row.ordered_season < 0 || row.absolute_number !== null)) throw new EpisodeOrderNeedsReviewError(["invalid-order-member"]);
    members.set(row.episode_identity_id, { kind: selection.kind, season: row.ordered_season, episode: row.ordered_episode, absolute: row.absolute_number });
  }
  return { kind: selection.kind, revision: selection.revision, members };
}

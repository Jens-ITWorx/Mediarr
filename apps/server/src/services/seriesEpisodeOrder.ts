import { randomUUID } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import {
  assertSeriesEpisodeOrderCurrent, bumpSeriesSlotMonitoringRevisions, compileEpisodeOrder,
  episodeOrderDigest, EpisodeOrderNeedsReviewError, readEpisodeOrderCatalog,
  verifiedSeriesTmdbOrderIdentity, withRepresentationWrite,
  type CompiledEpisodeOrderMember, type EpisodeOrderKind, type ProviderEpisodeOrder, type ProviderEpisodeOrderOption,
} from "@mediarr/domain";

export interface SeriesEpisodeOrderProvider {
  list(seriesId: string, signal?: AbortSignal): Promise<ProviderEpisodeOrderOption[]>;
  details(orderId: string, signal?: AbortSignal): Promise<ProviderEpisodeOrder>;
}
function changed(): never { throw new AppError(ErrorCode.CONFLICT, "Episode order evidence changed. Refresh and review its preview again.", 409); }
async function state(db: Db, seriesId: string) {
  if (!await db.selectFrom("series").select("identity_id").where("identity_id", "=", seriesId).executeTakeFirst()) throw new AppError(ErrorCode.NOT_FOUND, "Series not found.", 404);
  const [catalog, selection, members, aliases] = await Promise.all([
    readEpisodeOrderCatalog(db, seriesId),
    db.selectFrom("series_episode_order_selections").selectAll().where("series_identity_id", "=", seriesId).executeTakeFirst(),
    db.selectFrom("series_episode_order_members").selectAll().where("series_identity_id", "=", seriesId).orderBy("episode_identity_id").limit(5001).execute(),
    db.selectFrom("external_aliases").select(["value", "verified_at", "confidence"]).where("identity_id", "=", seriesId).where("provider", "=", "tmdb").where("namespace", "=", "series").orderBy("id").limit(3).execute(),
  ]);
  if (members.length > 5000) throw new EpisodeOrderNeedsReviewError(["inspection-budget"]);
  if (selection && !["aired", "dvd", "absolute"].includes(selection.kind)) throw new EpisodeOrderNeedsReviewError(["invalid-order-selection"]);
  const catalogRevision = episodeOrderDigest({ seriesId, catalog, aliases });
  return { catalog, selection, members, catalogRevision, revision: episodeOrderDigest({ catalogRevision, selection, members }) };
}
type State = Awaited<ReturnType<typeof state>>;
type Position = { season: number | null; episode: number; absolute: number | null };
function view(current: State, prospective?: { kind: EpisodeOrderKind; providerOrderId: string | null; members: CompiledEpisodeOrderMember[]; reasons: string[] }) {
  const kind = prospective?.kind ?? current.selection?.kind ?? "aired";
  const target = prospective?.members ?? current.members.map((member) => ({ episodeId: member.episode_identity_id, providerEpisodeId: member.provider_episode_id, canonicalSeason: member.canonical_season, canonicalEpisode: member.canonical_episode, season: member.ordered_season, episode: member.ordered_episode, absolute: member.absolute_number }));
  const byId = new Map(target.map((member) => [member.episodeId, member]));
  const previous = new Map(current.members.map((member) => [member.episode_identity_id, member]));
  const examples = current.catalog.flatMap((episode) => {
    const member = byId.get(episode.id);
    if (kind !== "aired" && !member) return [];
    const old = previous.get(episode.id);
    const from: Position = current.selection && current.selection.kind !== "aired" && old ? { season: old.ordered_season, episode: old.ordered_episode, absolute: old.absolute_number } : { season: episode.season, episode: episode.episode, absolute: episode.absolute };
    const to: Position = kind === "aired" ? { season: episode.season, episode: episode.episode, absolute: episode.absolute } : { season: member!.season, episode: member!.episode, absolute: member!.absolute };
    return [{ episodeId: episode.id, providerEpisodeId: member?.providerEpisodeId ?? episode.providerEpisodeId, from, to }];
  });
  const changedExamples = examples.filter((row) => JSON.stringify(row.from) !== JSON.stringify(row.to));
  const changedIds = new Set(changedExamples.map((row) => row.episodeId));
  return { revision: current.revision, selected: { kind, providerOrderId: prospective ? prospective.providerOrderId : current.selection?.provider_order_id ?? null },
    status: (prospective?.reasons.length ? "needs_review" : current.selection || kind !== "aired" ? "selected" : "default") as "default" | "selected" | "needs_review",
    counts: { episodes: current.catalog.length, mapped: examples.length, changed: changedExamples.length, unmapped: current.catalog.length - examples.length },
    examples: [...changedExamples, ...examples.filter((row) => !changedIds.has(row.episodeId))].slice(0, 20), reviewReasons: prospective?.reasons ?? [] };
}
export async function getSeriesEpisodeOrder(db: Db, seriesId: string) {
  const current = await state(db, seriesId); const result = view(current);
  try { await assertSeriesEpisodeOrderCurrent(db, seriesId); } catch (error) {
    if (!(error instanceof EpisodeOrderNeedsReviewError)) throw error;
    result.status = "needs_review"; result.reviewReasons = error.reasons;
  }
  return result;
}
export async function listSeriesEpisodeOrders(db: Db, seriesId: string, provider: SeriesEpisodeOrderProvider, signal?: AbortSignal) {
  const before = await state(db, seriesId); const source = await verifiedSeriesTmdbOrderIdentity(db, seriesId);
  const options = await provider.list(source, signal);
  signal?.throwIfAborted();
  if ((await state(db, seriesId)).revision !== before.revision) changed();
  return { provider: "tmdb" as const, options: options.filter((option) => option.type === 2 || option.type === 3).map((option) => ({ kind: option.type === 2 ? "absolute" as const : "dvd" as const, providerOrderId: option.id, name: option.name, episodeCount: option.episodeCount, groupCount: option.groupCount })) };
}
type Preview = { seriesId: string; actorScope: string; expectedRevision: string; catalogRevision: string; kind: EpisodeOrderKind; providerOrderId: string | null; providerSeriesId: string | null; providerRevision: string | null; members: CompiledEpisodeOrderMember[]; reasons: string[]; expires: number };
const previews = new Map<string, Preview>();
export async function previewSeriesEpisodeOrder(db: Db, seriesId: string, input: { kind: EpisodeOrderKind; providerOrderId?: string | undefined }, actorScope: string, provider: SeriesEpisodeOrderProvider, signal?: AbortSignal) {
  const current = await state(db, seriesId);
  let providerRevision: string | null = null, providerSeriesId: string | null = null;
  let members: CompiledEpisodeOrderMember[] = [], reasons: string[] = [];
  if (input.kind !== "aired") {
    if (!input.providerOrderId) throw new AppError(ErrorCode.VALIDATION_FAILED, "Choose an actual provider episode order.", 400);
    providerSeriesId = await verifiedSeriesTmdbOrderIdentity(db, seriesId);
    const options = await provider.list(providerSeriesId, signal);
    const option = options.find((candidate) => candidate.id === input.providerOrderId && candidate.type === (input.kind === "dvd" ? 3 : 2));
    if (!option) throw new AppError(ErrorCode.CONFLICT, "The chosen order does not belong to this series/provider variant.", 409);
    const detail = await provider.details(option.id, signal);
    if (detail.id !== option.id || detail.type !== option.type || detail.episodeCount !== option.episodeCount || detail.groupCount !== option.groupCount) changed();
    const compiled = compileEpisodeOrder(current.catalog, detail);
    ({ members, reasons, providerRevision } = compiled);
  }
  signal?.throwIfAborted();
  if ((await state(db, seriesId)).revision !== current.revision) changed();
  for (const [key, preview] of previews) if (preview.expires < Date.now()) previews.delete(key);
  if (previews.size >= 32) previews.delete(previews.keys().next().value!);
  const previewToken = randomUUID(), expires = Date.now() + 10 * 60_000;
  previews.set(previewToken, { seriesId, actorScope, expectedRevision: current.revision, catalogRevision: current.catalogRevision, kind: input.kind, providerOrderId: input.kind === "aired" ? null : input.providerOrderId!, providerSeriesId, providerRevision, members, reasons, expires });
  return { ...view(current, { kind: input.kind, providerOrderId: input.kind === "aired" ? null : input.providerOrderId!, members, reasons }), expectedRevision: current.revision, previewToken, canApply: reasons.length === 0, expiresAt: new Date(expires).toISOString() };
}
export async function saveSeriesEpisodeOrder(db: Db, seriesId: string, input: { expectedRevision: string; previewToken: string }, actorScope: string, actorId: string, authorize: (db: Db) => Promise<void>) {
  const preview = previews.get(input.previewToken);
  if (!preview || preview.seriesId !== seriesId || preview.actorScope !== actorScope || preview.expires <= Date.now() || preview.expectedRevision !== input.expectedRevision || preview.reasons.length) changed();
  await withRepresentationWrite(db, async (trx) => {
    await authorize(trx);
    const current = await state(trx, seriesId);
    if (current.revision !== input.expectedRevision || current.catalogRevision !== preview.catalogRevision) changed();
    const same = (current.selection?.kind ?? "aired") === preview.kind && (current.selection?.provider_order_id ?? null) === preview.providerOrderId && (current.selection?.provider_revision ?? null) === preview.providerRevision;
    if (same) {
      await assertSeriesEpisodeOrderCurrent(trx, seriesId); await authorize(trx); return;
    }
    const selection = { series_identity_id: seriesId, kind: preview.kind, provider: preview.kind === "aired" ? null : "tmdb", provider_order_id: preview.providerOrderId, provider_series_id: preview.providerSeriesId, revision: randomUUID(), catalog_revision: preview.catalogRevision, provider_revision: preview.providerRevision, selected_by: actorId, updated_at: nowIso() };
    await trx.insertInto("series_episode_order_selections").values(selection).onConflict((oc) => oc.column("series_identity_id").doUpdateSet(selection)).execute();
    await trx.deleteFrom("series_episode_order_members").where("series_identity_id", "=", seriesId).execute();
    for (let i = 0; i < preview.members.length; i += 100) await trx.insertInto("series_episode_order_members").values(preview.members.slice(i, i + 100).map((member) => ({ series_identity_id: seriesId, episode_identity_id: member.episodeId, provider_episode_id: member.providerEpisodeId, canonical_season: member.canonicalSeason, canonical_episode: member.canonicalEpisode, ordered_season: member.season, ordered_episode: member.episode, absolute_number: member.absolute }))).execute();
    await bumpSeriesSlotMonitoringRevisions(trx, seriesId);
    await assertSeriesEpisodeOrderCurrent(trx, seriesId); await authorize(trx);
  });
  previews.delete(input.previewToken);
  return getSeriesEpisodeOrder(db, seriesId);
}

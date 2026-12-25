import { applicationMessage } from "@mediarr/contracts/api-messages";
import { randomUUID } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, sql, type Db } from "@mediarr/database";
import { JobEngine } from "@mediarr/jobs";
import type { MusicBrainzReleaseGroupPage } from "@mediarr/metadata";
import { queueFollowedReleases } from "./musicFollow.js";

export interface MusicCatalogGeneration {
  id: string;
  artistId: string;
  artistMbid: string;
  status: string;
  cursor: number;
  providerTotal: number | null;
  receivedCount: number;
  skippedCount: number;
  duplicateCount: number;
  jobId: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}
export interface MusicCatalogStatus {
  current: MusicCatalogGeneration | null;
  last: MusicCatalogGeneration | null;
  activeGenerationId: string | null;
}
export type MusicCatalogProviderPage = (
  artistMbid: string,
  offset: number,
  signal?: AbortSignal
) => Promise<MusicBrainzReleaseGroupPage>;
const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIMIT = 10_000;

/**
 * Discovery only: this service never creates library identities, monitor state or acquisition.
 * For a followed artist, a completed scan queues `music.follow-adopt` (see musicFollow.ts).
 */
export function createMusicCatalogService(db: Db, providerPage: MusicCatalogProviderPage) {
  const artistMbid = async (tx: Db, artistId: string): Promise<string> => {
    if (
      !(await tx
        .selectFrom("artists")
        .select("identity_id")
        .where("identity_id", "=", artistId)
        .executeTakeFirst())
    )
      throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.artist_not_found_9fffac6801"), 404);
    const aliases = await tx
      .selectFrom("external_aliases")
      .select("value")
      .where("identity_id", "=", artistId)
      .where("provider", "=", "musicbrainz")
      .where("namespace", "=", "artist")
      .execute();
    const ids = [...new Set(aliases.map((row) => row.value.toLowerCase()))];
    if (ids.length !== 1 || !MBID.test(ids[0]!))
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.artist_requires_one_unambiguous_musicbrainz_bc0e7f0cba"),
        409
      );
    const holders = await tx
      .selectFrom("external_aliases")
      .select("identity_id")
      .where("provider", "=", "musicbrainz")
      .where("namespace", "=", "artist")
      .where(sql<string>`lower(value)`, "=", ids[0]!)
      .execute();
    if (new Set(holders.map((row) => row.identity_id)).size !== 1)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.musicbrainz_artist_identity_is_shared_1aebdfb0be"),
        409
      );
    return ids[0]!;
  };
  const lock = async (tx: Db, artistId: string) => {
    await tx
      .insertInto("music_catalogs")
      .values({
        artist_identity_id: artistId,
        current_generation_id: null,
        active_generation_id: null,
        last_generation_id: null,
        revision: 0,
      })
      .onConflict((oc) => oc.column("artist_identity_id").doNothing())
      .execute();
    await tx
      .updateTable("music_catalogs")
      .set({ revision: sql<number>`revision + 1` })
      .where("artist_identity_id", "=", artistId)
      .execute();
    return tx
      .selectFrom("music_catalogs")
      .selectAll()
      .where("artist_identity_id", "=", artistId)
      .executeTakeFirstOrThrow();
  };
  const prune = async (tx: Db, artistId: string, keep: (string | null)[]) => {
    const rows = await tx
      .selectFrom("music_catalog_generations")
      .select("id")
      .where("artist_identity_id", "=", artistId)
      .execute();
    for (const row of rows)
      if (!keep.includes(row.id)) {
        await tx.deleteFrom("music_catalog_entries").where("generation_id", "=", row.id).execute();
        await tx.deleteFrom("music_catalog_generations").where("id", "=", row.id).execute();
      }
  };
  const generation = async (tx: Db, id: string | null): Promise<MusicCatalogGeneration | null> => {
    if (!id) return null;
    const row = await tx
      .selectFrom("music_catalog_generations")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    return row
      ? {
          id: row.id,
          artistId: row.artist_identity_id,
          artistMbid: row.artist_mbid,
          status: row.status,
          cursor: row.cursor,
          providerTotal: row.provider_total,
          receivedCount: row.received_count,
          skippedCount: row.skipped_count,
          duplicateCount: row.duplicate_count,
          jobId: row.job_id,
          error: row.error,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          completedAt: row.completed_at,
        }
      : null;
  };
  const enqueue = (tx: Db, generationId: string, offset: number, artistId: string) =>
    new JobEngine(tx).enqueue(
      "music.catalog-page",
      { generationId, offset },
      {
        idempotencyKey: `music.catalog:${generationId}:${offset}`,
        resourceRef: `artist:${artistId}`,
        workload: "enrichment",
        maxAttempts: 3,
      }
    );
  const start = async (
    artistId: string
  ): Promise<{ generationId: string; jobId: string; reused: boolean }> =>
    db.transaction().execute(async (tx) => {
      const mbid = await artistMbid(tx, artistId);
      const state = await lock(tx, artistId);
      if (state.active_generation_id) {
        const active = await tx
          .selectFrom("music_catalog_generations")
          .selectAll()
          .where("id", "=", state.active_generation_id)
          .executeTakeFirst();
        const job = active?.job_id
          ? await tx
              .selectFrom("jobs")
              .select("status")
              .where("id", "=", active.job_id)
              .executeTakeFirst()
          : undefined;
        if (
          active?.status === "running" &&
          active.artist_mbid === mbid &&
          job &&
          ["queued", "running"].includes(job.status)
        )
          return { generationId: active.id, jobId: active.job_id!, reused: true };
        if (active)
          await tx
            .updateTable("music_catalog_generations")
            .set({
              status: "failed",
              error:
                "Previous discovery stopped or artist identity changed; a fresh scan was requested",
              updated_at: nowIso(),
              completed_at: nowIso(),
            })
            .where("id", "=", active.id)
            .execute();
      }
      const id = randomUUID(),
        now = nowIso();
      await tx
        .insertInto("music_catalog_generations")
        .values({
          id,
          artist_identity_id: artistId,
          artist_mbid: mbid,
          status: "running",
          cursor: 0,
          revision: 0,
          provider_total: null,
          received_count: 0,
          skipped_count: 0,
          duplicate_count: 0,
          job_id: null,
          error: null,
          created_at: now,
          updated_at: now,
          completed_at: null,
        })
        .execute();
      const jobId = await enqueue(tx, id, 0, artistId);
      await tx
        .updateTable("music_catalog_generations")
        .set({ job_id: jobId })
        .where("id", "=", id)
        .execute();
      await tx
        .updateTable("music_catalogs")
        .set({ active_generation_id: id, last_generation_id: id })
        .where("artist_identity_id", "=", artistId)
        .execute();
      await prune(tx, artistId, [state.current_generation_id, id]);
      return { generationId: id, jobId, reused: false };
    });
  const processPage = async (
    payload: { generationId: string; offset: number },
    signal?: AbortSignal
  ) => {
    if (!Number.isSafeInteger(payload.offset) || payload.offset < 0 || payload.offset >= LIMIT)
      throw new Error("Invalid catalog offset");
    const initial = await db
      .selectFrom("music_catalog_generations")
      .selectAll()
      .where("id", "=", payload.generationId)
      .executeTakeFirst();
    if (!initial || initial.status !== "running" || initial.cursor !== payload.offset)
      return { status: "superseded", generationId: payload.generationId };
    try {
      signal?.throwIfAborted();
      if ((await artistMbid(db, initial.artist_identity_id)) !== initial.artist_mbid)
        throw new Error("Artist MusicBrainz identity changed during discovery");
      const page = await providerPage(initial.artist_mbid, payload.offset, signal);
      signal?.throwIfAborted();
      return await db.transaction().execute(async (tx) => {
        const state = await lock(tx, initial.artist_identity_id);
        const current = await tx
          .selectFrom("music_catalog_generations")
          .selectAll()
          .where("id", "=", initial.id)
          .executeTakeFirst();
        if (
          state.active_generation_id !== initial.id ||
          !current ||
          current.status !== "running" ||
          current.cursor !== payload.offset ||
          current.revision !== initial.revision
        )
          return { status: "superseded", generationId: initial.id };
        signal?.throwIfAborted();
        if ((await artistMbid(tx, initial.artist_identity_id)) !== initial.artist_mbid)
          throw new Error("Artist MusicBrainz identity changed during discovery");
        const consumed = page.releaseGroups.length + page.skipped;
        const next = payload.offset + consumed;
        const malformed =
          !Number.isSafeInteger(page.total) ||
          page.total < 0 ||
          !Number.isSafeInteger(page.skipped) ||
          page.skipped < 0 ||
          consumed > 100 ||
          page.offset !== payload.offset ||
          next > page.total ||
          (consumed === 0 && next < page.total) ||
          page.nextOffset !== (next < page.total ? next : null);
        let reason = malformed
          ? "Provider returned inconsistent catalog pagination"
          : current.provider_total !== null && current.provider_total !== page.total
            ? "Provider catalog count changed during discovery; refresh again"
            : null;
        let duplicates = 0;
        if (!reason)
          for (const group of page.releaseGroups) {
            if (
              !MBID.test(group.mbid) ||
              !group.title.trim() ||
              !Array.isArray(group.secondaryTypes)
            ) {
              reason = "Provider returned malformed release group";
              break;
            }
            const exists = await tx
              .selectFrom("music_catalog_entries")
              .select("release_group_mbid")
              .where("generation_id", "=", initial.id)
              .where("release_group_mbid", "=", group.mbid.toLowerCase())
              .executeTakeFirst();
            if (exists) {
              duplicates++;
              continue;
            }
            await tx
              .insertInto("music_catalog_entries")
              .values({
                generation_id: initial.id,
                release_group_mbid: group.mbid.toLowerCase(),
                title: group.title,
                primary_type: group.primaryType,
                secondary_types: JSON.stringify(group.secondaryTypes),
                first_release_date: group.firstReleaseDate,
                release_year: group.year,
                album_type: group.albumType,
                source_offset: payload.offset,
              })
              .execute();
          }
        const skipped = current.skipped_count + page.skipped,
          duplicateCount = current.duplicate_count + duplicates;
        if (!reason && (skipped || duplicateCount))
          reason = "Provider catalog contains skipped or duplicate groups; refresh again";
        if (!reason && (next >= LIMIT || current.revision >= 99) && page.nextOffset !== null)
          reason = "Catalog reached the 10,000-entry / 100-page discovery limit";
        const complete = !reason && page.nextOffset === null;
        const status = reason ? "incomplete" : complete ? "complete" : "running";
        const jobId =
          status === "running"
            ? await enqueue(tx, initial.id, next, initial.artist_identity_id)
            : current.job_id;
        signal?.throwIfAborted();
        await tx
          .updateTable("music_catalog_generations")
          .set({
            status,
            cursor: malformed ? current.cursor : next,
            revision: current.revision + 1,
            provider_total: malformed ? current.provider_total : page.total,
            received_count: current.received_count + (malformed ? 0 : consumed),
            skipped_count: malformed ? current.skipped_count : skipped,
            duplicate_count: duplicateCount,
            job_id: jobId,
            error: reason,
            updated_at: nowIso(),
            completed_at: status === "running" ? null : nowIso(),
          })
          .where("id", "=", initial.id)
          .where("revision", "=", current.revision)
          .execute();
        if (complete)
          await queueFollowedReleases(tx, initial.artist_identity_id, state.current_generation_id, initial.id);
        if (status !== "running")
          await tx
            .updateTable("music_catalogs")
            .set({
              active_generation_id: null,
              ...(complete ? { current_generation_id: initial.id } : {}),
            })
            .where("artist_identity_id", "=", initial.artist_identity_id)
            .execute();
        if (complete) await prune(tx, initial.artist_identity_id, [initial.id]);
        return {
          generationId: initial.id,
          status,
          nextOffset: status === "running" ? next : null,
          jobId,
        };
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      await db.transaction().execute(async (tx) => {
        const state = await lock(tx, initial.artist_identity_id);
        if (state.active_generation_id !== initial.id) return;
        const result = await tx
          .updateTable("music_catalog_generations")
          .set({
            status: "failed",
            error:
              "Catalog discovery could not complete. Check the artist identity and provider availability, then refresh again.",
            updated_at: nowIso(),
            completed_at: nowIso(),
          })
          .where("id", "=", initial.id)
          .where("status", "=", "running")
          .where("cursor", "=", payload.offset)
          .where("revision", "=", initial.revision)
          .executeTakeFirst();
        if (Number(result.numUpdatedRows) === 1)
          await tx
            .updateTable("music_catalogs")
            .set({ active_generation_id: null })
            .where("artist_identity_id", "=", initial.artist_identity_id)
            .execute();
      });
      return { generationId: initial.id, status: "failed" };
    }
  };
  const readStatus = async (tx: Db, artistId: string): Promise<MusicCatalogStatus> => {
    if (
      !(await tx
        .selectFrom("artists")
        .select("identity_id")
        .where("identity_id", "=", artistId)
        .executeTakeFirst())
    )
      throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.artist_not_found_9fffac6801"), 404);
    const row = await tx
      .selectFrom("music_catalogs")
      .selectAll()
      .where("artist_identity_id", "=", artistId)
      .executeTakeFirst();
    if (!row) return { current: null, last: null, activeGenerationId: null };
    const current = await generation(tx, row.current_generation_id);
    let last = await generation(tx, row.last_generation_id),
      activeGenerationId = row.active_generation_id;
    if (activeGenerationId && last?.id === activeGenerationId) {
      const job = last.jobId
        ? await tx
            .selectFrom("jobs")
            .select("status")
            .where("id", "=", last.jobId)
            .executeTakeFirst()
        : null;
      if (!job || !["queued", "running"].includes(job.status)) {
        last = {
          ...last,
          status: "failed",
          error: "Discovery job stopped before completion. Refresh again to retry.",
        };
        activeGenerationId = null;
      }
    }
    return { current, last, activeGenerationId };
  };
  const status = (artistId: string): Promise<MusicCatalogStatus> =>
    db
      .transaction()
      .setIsolationLevel("serializable")
      .execute((tx) => readStatus(tx, artistId));
  const list = async (artistId: string, input: { offset: number; limit: number }) =>
    db
      .transaction()
      .setIsolationLevel("serializable")
      .execute(async (tx) => {
        if (
          !Number.isSafeInteger(input.offset) ||
          input.offset < 0 ||
          !Number.isSafeInteger(input.limit) ||
          input.limit < 1 ||
          input.limit > 100
        )
          throw new Error("Invalid catalog page bounds");
        const state = await readStatus(tx, artistId);
        const selected = state.current ?? state.last;
        const rows = selected
          ? await tx
              .selectFrom("music_catalog_entries")
              .selectAll()
              .where("generation_id", "=", selected.id)
              .orderBy("title")
              .orderBy("release_group_mbid")
              .limit(input.limit)
              .offset(input.offset)
              .execute()
          : [];
        const count = selected
          ? await tx
              .selectFrom("music_catalog_entries")
              .select(({ fn }) => fn.countAll<number>().as("count"))
              .where("generation_id", "=", selected.id)
              .executeTakeFirstOrThrow()
          : null;
        const known = rows.length
          ? await tx
              .selectFrom("external_aliases")
              .select("value")
              .where("provider", "=", "musicbrainz")
              .where("namespace", "=", "album")
              .where(
                sql<string>`lower(value)`,
                "in",
                rows.map((row) => row.release_group_mbid)
              )
              .execute()
          : [];
        const knownIds = new Set(known.map((row) => row.value.toLowerCase()));
        return {
          generationId: selected?.id ?? null,
          status: selected?.status ?? null,
          total: Number(count?.count ?? 0),
          offset: input.offset,
          limit: input.limit,
          entries: rows.map((row) => ({
            mbid: row.release_group_mbid,
            title: row.title,
            primaryType: row.primary_type,
            secondaryTypes: JSON.parse(row.secondary_types) as string[],
            firstReleaseDate: row.first_release_date,
            year: row.release_year,
            albumType: row.album_type,
            inLibrary: knownIds.has(row.release_group_mbid),
          })),
        };
      });
  return { start, processPage, status, list };
}

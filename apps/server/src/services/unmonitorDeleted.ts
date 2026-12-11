import { z } from "zod";
import { nowIso, type Db } from "@mediarr/database";
import { withRepresentationWrite, setNativeEpisodeMonitoring } from "@mediarr/domain";
import { AttentionInbox } from "./operations.js";

/**
 * "Unmonitor deleted" (ledger #269 G6): Radarr `autoUnmonitorPreviouslyDownloadedMovies` and
 * Sonarr "Unmonitor Deleted Episodes". Both are OFF by default, as in Radarr/Sonarr, so a file that
 * vanishes outside Mediarr is re-acquired. When on, the library integrity scan that marks a file
 * missing also unmonitors the movie/episode it backed, but only when no other present file still
 * backs that item (another edition or representation keeps it monitored). Nothing is deleted.
 */
export const UNMONITOR_DELETED_KEY = "library.unmonitorDeleted";
export const unmonitorDeletedSchema = z
  .object({ movies: z.boolean(), episodes: z.boolean() })
  .strict();
export type UnmonitorDeletedSettings = z.infer<typeof unmonitorDeletedSchema>;
const OFF: UnmonitorDeletedSettings = { movies: false, episodes: false };

export async function readUnmonitorDeleted(db: Db): Promise<UnmonitorDeletedSettings> {
  const row = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", UNMONITOR_DELETED_KEY)
    .executeTakeFirst();
  if (!row) return OFF;
  try {
    const parsed = unmonitorDeletedSchema.safeParse(JSON.parse(row.value));
    // A damaged value fails closed to the default (off), never to "unmonitor".
    return parsed.success ? parsed.data : OFF;
  } catch {
    return OFF;
  }
}

export async function saveUnmonitorDeleted(
  db: Db,
  value: UnmonitorDeletedSettings
): Promise<UnmonitorDeletedSettings> {
  const now = nowIso();
  const stored = JSON.stringify(value);
  const updated = await db
    .updateTable("app_settings")
    .set({ value: stored, updated_at: now })
    .where("key", "=", UNMONITOR_DELETED_KEY)
    .executeTakeFirst();
  if (Number(updated.numUpdatedRows) === 0)
    await db
      .insertInto("app_settings")
      .values({ key: UNMONITOR_DELETED_KEY, value: stored, updated_at: now })
      .execute();
  return value;
}

export interface UnmonitorDeletedResult {
  movies: string[];
  episodes: string[];
  skipped?: "disabled" | "denied" | "fuse";
  /** assets left out because their storage device was never recorded */
  withoutDevice?: number;
  incidentId?: string;
}

/**
 * Bulk fuse: a scan that loses many files at once (an unmounted share, a renamed folder) must not
 * mass-unmonitor the library. Above this many newly missing files, or above 10% of the scanned
 * inventory once at least FUSE_MIN_FOR_SHARE files are missing, nothing is unmonitored and an
 * attention item asks for review.
 */
export const FUSE_MAX_ASSETS = 25;
export const FUSE_MAX_SHARE = 0.1;
export const FUSE_MIN_FOR_SHARE = 5;

export function unmonitorFuseTripped(missing: number, inventory: number): boolean {
  return (
    missing > FUSE_MAX_ASSETS ||
    (missing >= FUSE_MIN_FOR_SHARE && inventory > 0 && missing > inventory * FUSE_MAX_SHARE)
  );
}

/**
 * Called with the file assets a scan has just marked missing. `authorize` is the central DB
 * mutation gate; under Observe/deny-all nothing is unmonitored. Assets without a recorded storage
 * device are skipped: absence of such a file cannot be told apart from an unmounted device.
 * Monitoring is never restored automatically when a file reappears; the `library.unmonitored-deleted`
 * event lists every movie/episode id (and the asset ids) so an operator can monitor them again.
 */
export async function unmonitorDeletedAfterMissing(
  db: Db,
  missingAssetIds: string[],
  authorize: (db: Db) => Promise<boolean>,
  options: { inventorySize?: number; correlationId?: string } = {}
): Promise<UnmonitorDeletedResult> {
  const result: UnmonitorDeletedResult = { movies: [], episodes: [] };
  if (missingAssetIds.length === 0) return result;
  const settings = await readUnmonitorDeleted(db);
  if (!settings.movies && !settings.episodes) return { ...result, skipped: "disabled" };
  const withDevice: string[] = [];
  for (let i = 0; i < missingAssetIds.length; i += 500)
    withDevice.push(
      ...(
        await db
          .selectFrom("file_assets")
          .select("id")
          .where("id", "in", missingAssetIds.slice(i, i + 500))
          .where("device_id", "is not", null)
          .execute()
      ).map((row) => row.id)
    );
  const withoutDevice = missingAssetIds.length - withDevice.length;
  if (withoutDevice) result.withoutDevice = withoutDevice;
  if (withDevice.length === 0) return result;
  if (unmonitorFuseTripped(withDevice.length, options.inventorySize ?? 0)) {
    const incidentId = await new AttentionInbox(db).raise({
      fingerprint: "library.unmonitor-deleted.fuse",
      kind: "library-unmonitor-deleted-fuse",
      severity: "warning",
      title: "Many library files went missing at once",
      detail: `${withDevice.length} files disappeared in one scan; nothing was unmonitored.`,
      source: "integrity",
      ...(options.correlationId ? { correlationId: options.correlationId } : {}),
      affected: { missingFiles: withDevice.length, inventory: options.inventorySize ?? null },
      actions: [
        "Check that every library share is mounted",
        "Review the missing files, then unmonitor items by hand if they were really deleted",
      ],
      explanation: {
        what: "The library scan found many files missing in a single pass.",
        why: "This usually means an unmounted share or a moved folder, not deleted media.",
        impact: "Unmonitor deleted was paused for this scan; the items stay monitored.",
        dataSafety: "No file was touched and no monitoring flag was changed.",
        attempted: "Unmonitoring the movies and episodes those files backed.",
        recommended: "Remount or restore the files, then run the integrity scan again.",
      },
    });
    return { ...result, skipped: "fuse", incidentId };
  }
  missingAssetIds = withDevice;
  return db.transaction().execute(async (transaction) => {
    if (!(await authorize(transaction))) return { ...result, skipped: "denied" };
    return withRepresentationWrite(transaction, async (trx) => {
      const eligibleEpisodes = new Set<string>();
      const now = nowIso();
      for (let i = 0; i < missingAssetIds.length; i += 500) {
        const ids = missingAssetIds.slice(i, i + 500);
        if (settings.movies) {
          const viaEdition = await trx
            .selectFrom("movie_edition_files as mf")
            .innerJoin("movie_editions as e", "e.id", "mf.edition_id")
            .select("e.movie_identity_id as id")
            .where("mf.file_asset_id", "in", ids)
            .execute();
          const viaRepresentation = await trx
            .selectFrom("movie_representation_files as rf")
            .innerJoin("movie_representations as r", "r.id", "rf.representation_id")
            .innerJoin("movie_editions as e", "e.id", "r.edition_id")
            .select("e.movie_identity_id as id")
            .where("rf.file_asset_id", "in", ids)
            .execute();
          const candidates = [...new Set([...viaEdition, ...viaRepresentation].map((r) => r.id))];
          for (const movieId of candidates) {
            const stillPresent =
              (await trx
                .selectFrom("movie_edition_files as mf")
                .innerJoin("movie_editions as e", "e.id", "mf.edition_id")
                .innerJoin("file_assets as f", "f.id", "mf.file_asset_id")
                .select("f.id")
                .where("e.movie_identity_id", "=", movieId)
                .where("f.missing_since", "is", null)
                .executeTakeFirst()) ??
              (await trx
                .selectFrom("movie_representation_files as rf")
                .innerJoin("movie_representations as r", "r.id", "rf.representation_id")
                .innerJoin("movie_editions as e", "e.id", "r.edition_id")
                .innerJoin("file_assets as f", "f.id", "rf.file_asset_id")
                .select("f.id")
                .where("e.movie_identity_id", "=", movieId)
                .where("f.missing_since", "is", null)
                .executeTakeFirst());
            if (stillPresent) continue;
            const changed = await trx
              .updateTable("movies")
              .set({ monitored: 0, updated_at: now })
              .where("identity_id", "=", movieId)
              .where("monitored", "=", 1)
              .executeTakeFirst();
            if (Number(changed.numUpdatedRows) === 1) result.movies.push(movieId);
          }
        }
        if (settings.episodes) {
          const mapped = await trx
            .selectFrom("episode_file_mappings")
            .select("episode_identity_id as id")
            .where("file_asset_id", "in", ids)
            .execute();
          const represented = await trx
            .selectFrom("episode_representation_files as rf")
            .innerJoin("episode_representations as r", "r.id", "rf.representation_id")
            .select("r.episode_identity_id as id")
            .where("rf.file_asset_id", "in", ids)
            .execute();
          const candidates = [...new Set([...mapped, ...represented].map((r) => r.id))];
          const present = new Set<string>();
          for (let offset = 0; offset < candidates.length; offset += 500) {
            const part = candidates.slice(offset, offset + 500);
            const direct = await trx
              .selectFrom("episode_file_mappings as m")
              .innerJoin("file_assets as f", "f.id", "m.file_asset_id")
              .select("m.episode_identity_id as id")
              .where("m.episode_identity_id", "in", part)
              .where("f.missing_since", "is", null)
              .execute();
            const represented = await trx
              .selectFrom("episode_representation_files as rf")
              .innerJoin("episode_representations as r", "r.id", "rf.representation_id")
              .innerJoin("file_assets as f", "f.id", "rf.file_asset_id")
              .select("r.episode_identity_id as id")
              .where("r.episode_identity_id", "in", part)
              .where("f.missing_since", "is", null)
              .execute();
            for (const row of [...direct, ...represented]) present.add(row.id);
          }
          for (const episodeId of candidates)
            if (!present.has(episodeId)) eligibleEpisodes.add(episodeId);
        }
      }
      // A scan records its policy OFF once; repeated no-op scans must not invalidate
      // unrelated acquisition contexts. Explicit native commands still bump epochs.
      for (const ids of Array.from({ length: Math.ceil(eligibleEpisodes.size / 500) }, (_, i) =>
        [...eligibleEpisodes].slice(i * 500, (i + 1) * 500)
      )) {
        const recorded = await trx
          .selectFrom("episodes as e")
          .innerJoin("episode_monitor_origins as o", "o.episode_identity_id", "e.identity_id")
          .select("e.identity_id")
          .where("e.identity_id", "in", ids)
          .where("e.monitored", "=", 0)
          .where("o.origin", "=", "reapply")
          .execute();
        for (const row of recorded) eligibleEpisodes.delete(row.identity_id);
      }
      if (eligibleEpisodes.size)
        result.episodes.push(
          ...(await setNativeEpisodeMonitoring(trx, [...eligibleEpisodes], false, "reapply"))
            .changedIds
        );
      return result;
    });
  });
}

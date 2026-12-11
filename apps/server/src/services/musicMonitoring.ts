import { applicationMessage } from "@mediarr/contracts/api-messages";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import { musicAlbumMonitoring, musicArtistMonitoring } from "@mediarr/domain";

const conflict = () =>
  new AppError(
    ErrorCode.CONFLICT,
    applicationMessage("apiMessage.music_monitoring_or_its_artist_13156cd5f6"),
    409
  );

export async function setArtistMonitoring(
  db: Db,
  id: string,
  input: { expectedMonitored: boolean; monitored: boolean }
) {
  return db.transaction().execute(async (trx) => {
    // Acquire the SQLite writer before any snapshot; PostgreSQL rechecks this row's
    // expected flag after a competing writer commits. A no-op preserves timestamps.
    const result = await trx
      .updateTable("artists")
      .set({
        monitored: input.monitored ? 1 : 0,
        ...(input.monitored !== input.expectedMonitored ? { updated_at: nowIso() } : {}),
      })
      .where("identity_id", "=", id)
      .where("monitored", "=", input.expectedMonitored ? 1 : 0)
      .executeTakeFirst();
    if (Number(result.numUpdatedRows) !== 1) {
      const row = await trx
        .selectFrom("artists")
        .select("identity_id")
        .where("identity_id", "=", id)
        .executeTakeFirst();
      if (!row) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.artist_not_found_868b28c0f5"), 404);
      throw conflict();
    }
    return {
      ok: true,
      monitored: input.monitored,
      monitoring: musicArtistMonitoring(input.monitored ? 1 : 0),
    };
  });
}

export async function setAlbumMonitoring(
  db: Db,
  id: string,
  input: {
    expectedMonitored: boolean;
    expectedArtistId: string;
    expectedArtistMonitored: boolean;
    monitored: boolean;
  }
) {
  return db.transaction().execute(async (trx) => {
    // First statement is the CAS write, including the reviewed Artist identity and
    // flag. This changes only a stored preference; existing work and media stay intact.
    const result = await trx
      .updateTable("album_groups")
      .set({ monitored: input.monitored ? 1 : 0 })
      .where("identity_id", "=", id)
      .where("monitored", "=", input.expectedMonitored ? 1 : 0)
      .where("artist_identity_id", "=", input.expectedArtistId)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("artists")
            .select("identity_id")
            .whereRef("artists.identity_id", "=", "album_groups.artist_identity_id")
            .where("artists.monitored", "=", input.expectedArtistMonitored ? 1 : 0)
        )
      )
      .executeTakeFirst();
    if (Number(result.numUpdatedRows) !== 1) {
      const row = await trx
        .selectFrom("album_groups")
        .select("identity_id")
        .where("identity_id", "=", id)
        .executeTakeFirst();
      if (!row) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.album_not_found_e12e8d5d9b"), 404);
      throw conflict();
    }
    const row = await trx
      .selectFrom("album_groups")
      .leftJoin("artists", "artists.identity_id", "album_groups.artist_identity_id")
      .select([
        "album_groups.monitored as album",
        "album_groups.artist_identity_id as artistId",
        "artists.monitored as artist",
      ])
      .where("album_groups.identity_id", "=", id)
      .executeTakeFirst();
    const monitoring = row ? musicAlbumMonitoring(row.album, row.artist) : null;
    // A fresh PG read catches committed parent changes during a row-lock wait.
    // Later independent Artist changes can still suppress this stored preference.
    if (
      !monitoring ||
      row?.artistId !== input.expectedArtistId ||
      monitoring.artist !== input.expectedArtistMonitored
    )
      throw conflict();
    return { ok: true, monitored: input.monitored, monitoring };
  });
}

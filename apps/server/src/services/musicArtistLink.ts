import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, sql, nowIso, type Db } from "@mediarr/database";
import { IdentityRepository, MetadataRepository } from "@mediarr/domain";
import type { MusicBrainzArtistIdentity } from "@mediarr/metadata";

export function createMusicArtistLinkService(
  db: Db,
  lookup: (mbid: string) => Promise<MusicBrainzArtistIdentity>
) {
  async function authority(tx: Db, actorId: string, lock = false) {
    let query = tx
      .selectFrom("users")
      .select("id")
      .where("id", "=", actorId)
      .where("role", "=", "admin")
      .where("disabled_at", "is", null);
    if (lock && isPostgresDb(tx)) query = query.forShare().noWait();
    if (!(await query.executeTakeFirst()))
      throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.current_administrator_access_is_required_4a10e2a8c8"), 403);
  }
  async function inspect(tx: Db, artistId: string, source: MusicBrainzArtistIdentity) {
    const artist = await tx
      .selectFrom("artists")
      .select(["identity_id", "name"])
      .where("identity_id", "=", artistId)
      .executeTakeFirst();
    if (!artist) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.artist_not_found_9fffac6801"), 404);
    const existing = await tx
      .selectFrom("external_aliases")
      .select("value")
      .where("identity_id", "=", artistId)
      .where("provider", "=", "musicbrainz")
      .where("namespace", "=", "artist")
      .executeTakeFirst();
    if (existing && existing.value.toLowerCase() !== source.mbid)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.artist_already_has_a_different_4b27b1a095"),
        409
      );
    const holders = await tx
      .selectFrom("external_aliases")
      .select("identity_id")
      .where("provider", "=", "musicbrainz")
      .where("namespace", "=", "artist")
      .where(sql<string>`lower(value)`, "=", source.mbid)
      .execute();
    if (holders.some((row) => row.identity_id !== artistId))
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.this_musicbrainz_artist_is_already_6c649b6a4f"),
        409
      );
    const albums = await tx
      .selectFrom("album_groups")
      .select("title")
      .where("artist_identity_id", "=", artistId)
      .orderBy("title")
      .limit(25)
      .execute();
    const review = {
      artistId,
      localName: artist.name,
      localAlbums: albums.map((row) => row.title),
      source,
      alreadyLinked: Boolean(existing),
    };
    return {
      ...review,
      fingerprint: createHash("sha256").update(JSON.stringify(review)).digest("hex"),
    };
  }
  const preview = async (artistId: string, mbid: string) =>
    inspect(db, artistId, await lookup(mbid));
  const apply = async (artistId: string, mbid: string, fingerprint: string, actorId: string) => {
    await authority(db, actorId);
    const source = await lookup(mbid);
    return db
      .transaction()
      .execute(async (tx) => {
        const key = "music.identity.adoption";
        await tx
          .insertInto("app_settings")
          .values({ key, value: "1", updated_at: nowIso() })
          .onConflict((oc) => oc.column("key").doNothing())
          .execute();
        await tx
          .updateTable("app_settings")
          .set({ value: sql.ref("value") })
          .where("key", "=", key)
          .execute();
        await authority(tx, actorId, true);
        const reviewed = await inspect(tx, artistId, source);
        if (reviewed.alreadyLinked) return { linked: true, alreadyLinked: true, artistId };
        if (reviewed.fingerprint !== fingerprint)
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.artist_or_source_details_changed_45fc0ad093"),
            409
          );
        await new IdentityRepository(tx).setExternalAlias(artistId, {
          provider: "musicbrainz",
          namespace: "artist",
          value: source.mbid,
        });
        await authority(tx, actorId, true);
        await new MetadataRepository(tx).setField(
          artistId,
          "musicbrainzArtistLink",
          { ...source, reviewedBy: actorId, reviewedAt: nowIso(), fingerprint },
          { provider: "manual", sourceId: source.mbid, confidence: 1 }
        );
        await authority(tx, actorId, true);
        return { linked: true, alreadyLinked: false, artistId };
      })
      .catch((error: unknown) => {
        const code =
          error && typeof error === "object" && "code" in error ? String(error.code) : "";
        if (
          [
            "SQLITE_BUSY",
            "SQLITE_BUSY_SNAPSHOT",
            "SQLITE_LOCKED",
            "55P03",
            "40001",
            "40P01",
          ].includes(code)
        )
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.artist_identity_is_busy_reload_e956e468cf"),
            409
          );
        throw error;
      });
  };
  return { preview, apply };
}

import { hasConsistentReadIsolation, isPostgresDb, sql, type Db } from "@mediarr/database";
import { withRepresentationWrite } from "./representation-write.js";
import { MusicFileWriteError } from "./music.js";

export interface MusicRepresentationWriteScope {
  albumId: string;
  editionId: string;
  representationId: string;
}
export class MusicRepresentationWriteError extends Error {
  readonly statusCode = 409;
  constructor(options?: ErrorOptions) {
    super("Music rendition changed or is being edited; retry the complete operation.", options);
    this.name = "MusicRepresentationWriteError";
  }
}
const admissions = new WeakMap<Db, string>();
const fileAdmissions = new WeakMap<Db, string>();
type OwnedStageValidator = (
  trx: Db,
  activeStageIds: readonly string[],
  when: "before" | "after"
) => Promise<void>;
const ownedStageAdmissions = new WeakMap<
  Db,
  {
    scopeKey: string;
    validate: OwnedStageValidator;
  }
>();
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

/** Lock proof only, not an effect capability or physical-presence claim. */
export function hasMusicRepresentationWriteAdmission(db: Db, representationId: string): boolean {
  return db.isTransaction && admissions.get(db) === representationId;
}

export interface MusicRepresentationFileWriteScope extends MusicRepresentationWriteScope {
  trackId: string;
  fileAssetId: string;
}
const fileScopeKey = (scope: MusicRepresentationFileWriteScope) =>
  JSON.stringify([
    scope.albumId,
    scope.editionId,
    scope.representationId,
    scope.trackId,
    scope.fileAssetId,
  ]);
export function hasMusicRepresentationFileWriteAdmission(
  db: Db,
  scope: MusicRepresentationFileWriteScope
): boolean {
  return db.isTransaction && fileAdmissions.get(db) === fileScopeKey(scope);
}
export function hasMusicRepresentationOwnedStageAdmission(
  db: Db,
  scope: MusicRepresentationFileWriteScope
): boolean {
  return (
    hasMusicRepresentationFileWriteAdmission(db, scope) &&
    ownedStageAdmissions.get(db)?.scopeKey === fileScopeKey(scope)
  );
}

/** Exact SQL admission only; consumers still authorize effects and verify ownership and bytes. */
export async function withMusicRepresentationFileWrite<T>(
  db: Db,
  scope: MusicRepresentationFileWriteScope,
  edit: (trx: Db) => Promise<T>,
  options: { ownedStage?: { assertOwnedDerivation: OwnedStageValidator } } = {}
): Promise<T> {
  const keys = ["albumId", "editionId", "representationId", "trackId", "fileAssetId"] as const;
  const validateOwnedStage = options.ownedStage?.assertOwnedDerivation;
  if (
    !scope ||
    Object.keys(scope).length !== keys.length ||
    (options.ownedStage !== undefined && typeof validateOwnedStage !== "function") ||
    keys.some((key) => typeof scope[key] !== "string" || !uuid.test(scope[key]))
  )
    throw new MusicRepresentationWriteError();
  const target = Object.freeze({ ...scope });
  const scopeKey = fileScopeKey(target);
  const validateStages = async (trx: Db, when: "before" | "after") => {
    const rows = await trx
      .selectFrom("staged_derivations")
      .select("id")
      .where("active_source_file_asset_id", "=", target.fileAssetId)
      .orderBy("id")
      .limit(2)
      .execute();
    if (validateOwnedStage) {
      await validateOwnedStage(trx, Object.freeze(rows.map((row) => row.id)), when);
    } else if (rows.length) {
      throw new MusicFileWriteError(
        "Finish or review the active staged derivation before changing this rendition file."
      );
    }
  };
  const mappings = (trx: Db) =>
    trx
      .selectFrom("music_representation_files as m")
      .innerJoin("tracks as t", "t.id", "m.track_id")
      .select([
        "m.representation_id",
        "m.edition_id",
        "m.track_id",
        "m.file_asset_id",
        "t.album_edition_id",
      ])
      .where("m.file_asset_id", "=", target.fileAssetId)
      .orderBy("m.representation_id")
      .orderBy("m.track_id")
      .limit(2)
      .execute();
  const perform = async (trx: Db): Promise<T> => {
    const before = await mappings(trx);
    const row = before[0];
    if (
      before.length !== 1 ||
      !row ||
      row.representation_id !== target.representationId ||
      row.edition_id !== target.editionId ||
      row.album_edition_id !== target.editionId ||
      row.track_id !== target.trackId ||
      row.file_asset_id !== target.fileAssetId
    )
      throw new MusicRepresentationWriteError();
    await validateStages(trx, "before");
    const result = await edit(trx);
    await validateStages(trx, "after");
    if (JSON.stringify(await mappings(trx)) !== JSON.stringify(before))
      throw new MusicRepresentationWriteError();
    return result;
  };
  const locked = async (trx: Db): Promise<T> => {
    if (isPostgresDb(trx)) {
      if (await hasConsistentReadIsolation(trx)) throw new MusicRepresentationWriteError();
      const file = await trx
        .selectFrom("file_assets")
        .select("id")
        .where("id", "=", target.fileAssetId)
        .forUpdate()
        .noWait()
        .executeTakeFirst();
      if (!file) throw new MusicFileWriteError("Music rendition file not found", 404);
    } else {
      const file = await trx
        .updateTable("file_assets")
        .set({ updated_at: sql.ref("updated_at") })
        .where("id", "=", target.fileAssetId)
        .executeTakeFirst();
      if (Number(file.numUpdatedRows) !== 1)
        throw new MusicFileWriteError("Music rendition file not found", 404);
    }
    if (!validateOwnedStage) await validateStages(trx, "before");
    return withMusicRepresentationWrite(
      trx,
      {
        albumId: target.albumId,
        editionId: target.editionId,
        representationId: target.representationId,
      },
      async (admitted) => {
        fileAdmissions.set(admitted, scopeKey);
        if (validateOwnedStage)
          ownedStageAdmissions.set(admitted, { scopeKey, validate: validateOwnedStage });
        try {
          return await perform(admitted);
        } finally {
          ownedStageAdmissions.delete(admitted);
          fileAdmissions.delete(admitted);
        }
      }
    );
  };
  try {
    if (admissions.has(db) || fileAdmissions.has(db) || ownedStageAdmissions.has(db)) {
      const owned = ownedStageAdmissions.get(db);
      if (
        !db.isTransaction ||
        !validateOwnedStage ||
        !owned ||
        owned.scopeKey !== scopeKey ||
        owned.validate !== validateOwnedStage ||
        !hasMusicRepresentationFileWriteAdmission(db, target)
      )
        throw new MusicRepresentationWriteError();
      return await perform(db);
    }
    if (db.isTransaction) return await locked(db);
    const transaction = db.transaction();
    return await (
      isPostgresDb(db) ? transaction.setIsolationLevel("read committed") : transaction
    ).execute(locked);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : null;
    if (
      typeof code === "string" &&
      ["55P03", "40001", "40P01", "SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT", "SQLITE_LOCKED"].includes(
        code
      )
    )
      throw new MusicRepresentationWriteError({ cause: error });
    throw error;
  }
}

/** Consumers authorize effects and revalidate bindings; caller transactions must unwind on errors. */
export async function withMusicRepresentationWrite<T>(
  db: Db,
  scope: MusicRepresentationWriteScope,
  edit: (trx: Db) => Promise<T>
): Promise<T> {
  if (
    !scope ||
    !["albumId", "editionId", "representationId"].every(
      (key) =>
        typeof scope[key as keyof MusicRepresentationWriteScope] === "string" &&
        uuid.test(scope[key as keyof MusicRepresentationWriteScope])
    ) ||
    Object.keys(scope).length !== 3 ||
    admissions.has(db)
  )
    throw new MusicRepresentationWriteError();
  const locked = async (trx: Db) => {
    const postgres = isPostgresDb(trx);
    if (postgres && (await hasConsistentReadIsolation(trx)))
      throw new MusicRepresentationWriteError();
    return withRepresentationWrite(trx, async (fenced) => {
      let albumQuery = fenced
        .selectFrom("album_groups")
        .select(["identity_id", "artist_identity_id"])
        .where("identity_id", "=", scope.albumId);
      if (postgres) albumQuery = albumQuery.forUpdate().noWait();
      const album = await albumQuery.executeTakeFirst();
      if (!album || !uuid.test(album.artist_identity_id)) throw new MusicRepresentationWriteError();
      // Parent key locks exclude new editions/aliases; row locks exclude edits to existing evidence.
      let identitiesQuery = fenced
        .selectFrom("media_identities")
        .select(["id", "kind"])
        .where("id", "in", [scope.albumId, album.artist_identity_id])
        .orderBy("id");
      if (postgres) identitiesQuery = identitiesQuery.forUpdate().noWait();
      const identities = await identitiesQuery.execute();
      if (
        identities.length !== 2 ||
        !identities.some((row) => row.id === scope.albumId && row.kind === "album") ||
        !identities.some((row) => row.id === album.artist_identity_id && row.kind === "artist")
      )
        throw new MusicRepresentationWriteError();
      let artistQuery = fenced
        .selectFrom("artists")
        .select("identity_id")
        .where("identity_id", "=", album.artist_identity_id);
      if (postgres) artistQuery = artistQuery.forUpdate().noWait();
      if (!(await artistQuery.executeTakeFirst())) throw new MusicRepresentationWriteError();
      let editionQuery = fenced
        .selectFrom("album_editions")
        .select("id")
        .where("album_group_identity_id", "=", scope.albumId)
        .orderBy("id")
        .limit(65);
      if (postgres) editionQuery = editionQuery.forUpdate().noWait();
      const editions = await editionQuery.execute();
      if (editions.length > 64 || !editions.some((row) => row.id === scope.editionId))
        throw new MusicRepresentationWriteError();
      const slotQuery = () =>
        fenced
          .selectFrom("music_representations")
          .selectAll()
          .where("id", "=", scope.representationId)
          .where("edition_id", "=", scope.editionId)
          .where(sql<number>`length(audio_target)`, "<=", 512)
          .where(sql<number>`length(slot_key)`, "<=", 32)
          .where(sql<number>`length(configuration_revision)`, "=", 64)
          .where(sql<number>`length(root_folder_id)`, "=", 36)
          .where(sql<number>`length(profile_id)`, "=", 36)
          .where(sql<number>`length(created_at)`, "<=", 64);
      let query = slotQuery();
      if (postgres) query = query.forUpdate().noWait();
      const slot = await query.executeTakeFirst();
      if (
        !slot ||
        slot.status !== "prepared" ||
        !/^[a-f0-9]{64}$/.test(slot.configuration_revision)
      )
        throw new MusicRepresentationWriteError();
      let trackQuery = fenced
        .selectFrom("tracks")
        .select("id")
        .where("album_edition_id", "=", scope.editionId)
        .orderBy("id")
        .limit(10_001);
      if (postgres) trackQuery = trackQuery.forUpdate().noWait();
      const tracks = await trackQuery.execute();
      if (!tracks.length || tracks.length > 10_000 || tracks.some((row) => !uuid.test(row.id)))
        throw new MusicRepresentationWriteError();
      let aliasQuery = fenced
        .selectFrom("external_aliases")
        .select("id")
        .where("identity_id", "in", [scope.albumId, album.artist_identity_id])
        .orderBy("id")
        .limit(257);
      if (postgres) aliasQuery = aliasQuery.forUpdate().noWait();
      if ((await aliasQuery.execute()).length > 256) throw new MusicRepresentationWriteError();
      admissions.set(fenced, scope.representationId);
      try {
        const result = await edit(fenced);
        if (JSON.stringify(await slotQuery().executeTakeFirst()) !== JSON.stringify(slot))
          throw new MusicRepresentationWriteError();
        return result;
      } finally {
        admissions.delete(fenced);
      }
    });
  };
  try {
    if (db.isTransaction) return await locked(db);
    const transaction = db.transaction();
    return await (
      isPostgresDb(db) ? transaction.setIsolationLevel("read committed") : transaction
    ).execute(locked);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : null;
    if (
      typeof code === "string" &&
      ["55P03", "40001", "40P01", "SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT", "SQLITE_LOCKED"].includes(
        code
      )
    )
      throw new MusicRepresentationWriteError({ cause: error });
    throw error;
  }
}

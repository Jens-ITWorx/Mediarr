import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import path from "node:path";
import { AppError, ErrorCode, musicRenditionAcquisitionTargetSchema } from "@mediarr/contracts";
import { hasConsistentReadIsolation, isPostgresDb, sql, type Db } from "@mediarr/database";
import { hasMusicRepresentationWriteAdmission } from "@mediarr/domain";
import {
  MusicRenameProofConflict,
  readMusicReceiptChain,
  type MusicReceiptHistoricalOrigin,
} from "@mediarr/storage";

const conflict = () =>
  new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.music_rename_history_requires_review_c17fdafc82"), 409);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const rowLimit = 500;
const byteLimit = 1_048_576;
const uuid = musicRenditionAcquisitionTargetSchema.shape.representationId;

type Anchor = { plan_id: string; track_id: string; file_asset_id: string | null };
type HistoryBudget = { remainingRows: number; remainingBytes: number };
type RequestedOrigin = {
  id: string;
  fileAssetId: string;
  trackId: string;
  rootPath?: string;
  origin: MusicReceiptHistoricalOrigin;
};

/** Historical rename facts for one prepared rendition; never current-file or mutation authority. */
export async function readMusicRenditionDesiredRenameHistory(
  db: Db,
  input: unknown,
  budget: HistoryBudget = { remainingRows: rowLimit, remainingBytes: byteLimit },
  inputOrigins: readonly RequestedOrigin[] = []
) {
  if (!Array.isArray(inputOrigins) || inputOrigins.length > rowLimit) throw conflict();
  const encodedOrigins = JSON.stringify(inputOrigins);
  if (Buffer.byteLength(encodedOrigins) > byteLimit) throw conflict();
  // All later matching, verification and revision hashing must describe this same input snapshot.
  const origins = JSON.parse(encodedOrigins) as RequestedOrigin[];
  if (
    origins.some(
      (item) =>
        !item ||
        typeof item !== "object" ||
        !item.origin ||
        typeof item.origin !== "object" ||
        Array.isArray(item.origin) ||
        typeof item.id !== "string" ||
        item.id.length < 1 ||
        item.id.length > 256 ||
        !uuid.safeParse(item.fileAssetId).success ||
        !uuid.safeParse(item.trackId).success ||
        (item.rootPath !== undefined &&
          (typeof item.rootPath !== "string" ||
            item.rootPath.length < 1 ||
            Buffer.byteLength(item.rootPath) > 8192))
    ) ||
    new Set(origins.map((item) => item.id)).size !== origins.length
  )
    throw conflict();
  const rowsAllowed = budget.remainingRows;
  const bytesAllowed = budget.remainingBytes;
  if (
    !Number.isSafeInteger(rowsAllowed) ||
    rowsAllowed < 0 ||
    rowsAllowed > rowLimit ||
    !Number.isSafeInteger(bytesAllowed) ||
    bytesAllowed < 0 ||
    bytesAllowed > byteLimit
  )
    throw conflict();
  const parsed = musicRenditionAcquisitionTargetSchema.safeParse(input);
  if (!parsed.success)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_music_rename_history_target_773ec9b942"), 400);
  const target = parsed.data;
  const read = async (trx: Db) => {
    const admitted = hasMusicRepresentationWriteAdmission(trx, target.representationId);
    if (!admitted && !(await hasConsistentReadIsolation(trx))) throw conflict();
    const prepared = await trx
      .selectFrom("music_representations as r")
      .innerJoin("album_editions as e", "e.id", "r.edition_id")
      .select("r.id")
      .where("r.id", "=", target.representationId)
      .where("r.edition_id", "=", target.editionId)
      .where("e.album_group_identity_id", "=", target.albumIdentityId)
      .where("r.status", "=", "prepared")
      .executeTakeFirst();
    if (!prepared) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.music_representation_not_found_d72e7a2818"), 404);

    const postgres = isPostgresDb(trx);
    let remainingRows = rowsAllowed;
    let remainingBytes = bytesAllowed;
    const numericColumns = new Set([
      "op_count",
      "step_index",
      "attempt",
      "size_bytes",
      "link_count",
    ]);
    const bytes = (column: string) =>
      numericColumns.has(column)
        ? postgres
          ? sql`octet_length(cast(${sql.ref(column)} as text))`
          : sql`length(cast(${sql.ref(column)} as text))`
        : postgres
          ? sql`octet_length(${sql.ref(column)})`
          : sql`length(cast(${sql.ref(column)} as blob))`;
    const textSafe = (column: string, maximum: number) => {
      const ref = sql.ref(column);
      const storage = postgres ? sql`true` : sql`typeof(${ref}) in ('text', 'null')`;
      return sql`(${storage} and coalesce(${bytes(column)}, 0) <= ${maximum})`;
    };
    const charge = async (
      table: string,
      scope: ReturnType<typeof sql>,
      fields: readonly (readonly [string, number])[],
      numeric: readonly string[] = []
    ) => {
      if (postgres && admitted) {
        const locked = await sql<{
          locked: number;
        }>`select 1 as locked from ${sql.table(table)} where ${scope} limit ${remainingRows + 1} for update nowait`.execute(
          trx
        );
        if (locked.rows.length > remainingRows) throw conflict();
      }
      const safe = sql.join(
        [
          ...fields.map(([column, maximum]) => textSafe(column, maximum)),
          ...numeric.map((column) => {
            const ref = sql.ref(column);
            const valid = sql`(${postgres ? sql`true` : sql`typeof(${ref}) = 'integer'`} and ${ref} >= 0 and ${ref} <= cast(${Number.MAX_SAFE_INTEGER} as bigint))`;
            return column === "link_count" ? sql`(${ref} is null or ${valid})` : valid;
          }),
        ],
        sql` and `
      );
      const sizeExpr = sql.join(
        [
          ...fields.map(([column]) => sql`coalesce(${bytes(column)}, 0)`),
          ...numeric.map((column) => sql`coalesce(${bytes(column)}, 0)`),
        ],
        sql` + `
      );
      const result = await sql<{
        count: number | string;
        size: number | string;
        safe: number;
      }>`select count(*) as count, coalesce(sum(${sizeExpr}), 0) as size, coalesce(min(case when ${safe} then 1 else 0 end), 1) as safe from ${sql.table(table)} where ${scope}`.execute(
        trx
      );
      const count = Number(result.rows[0]?.count);
      const size = Number(result.rows[0]?.size);
      if (
        !Number.isSafeInteger(count) ||
        count < 0 ||
        count > remainingRows ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        size > remainingBytes ||
        result.rows[0]?.safe !== 1
      )
        throw conflict();
      remainingRows -= count;
      remainingBytes -= size;
      return count;
    };
    if (postgres && admitted) {
      await sql`select id from music_representations where id = ${target.representationId} and edition_id = ${target.editionId} for update nowait`.execute(
        trx
      );
    }
    const registeredCount = await charge(
      "music_representation_files",
      sql`representation_id = ${target.representationId} and edition_id = ${target.editionId}`,
      [
        ["representation_id", 36],
        ["edition_id", 36],
        ["track_id", 36],
        ["file_asset_id", 36],
      ]
    );
    const registered = await sql<{
      track_id: string | null;
      file_asset_id: string | null;
    }>`select case when ${textSafe("track_id", 36)} then track_id else null end as track_id, case when ${textSafe("file_asset_id", 36)} then file_asset_id else null end as file_asset_id from music_representation_files where representation_id = ${target.representationId} and edition_id = ${target.editionId} order by track_id limit ${registeredCount + 1}`.execute(
      trx
    );
    if (
      registered.rows.length !== registeredCount ||
      registered.rows.some((row) => !row.track_id || !row.file_asset_id)
    )
      throw conflict();
    const scope = sql`i.edition_id = ${target.editionId} and a.representation_id = ${target.representationId} and a.edition_id = ${target.editionId}`;
    const anchorFields = [
      ["a.plan_id", 256],
      ["a.track_id", 36],
      ["i.file_asset_id", 36],
      ["i.status", 16],
      ["i.payload", 262144],
      ["i.created_at", 40],
      ["i.completed_at", 40],
      ["i.execution_token", 256],
      ["i.execution_owner", 256],
      ["i.execution_phase", 16],
    ] as const;
    const anchorSafe = sql.join(
      anchorFields.map(([column, max]) => textSafe(column, max)),
      sql` and `
    );
    const anchorBytes = sql.join(
      anchorFields.map(([column]) => sql`coalesce(${bytes(column)}, 0)`),
      sql` + `
    );
    if (postgres && admitted) {
      const locked =
        await sql`select 1 as locked from music_import_fulfillments i inner join music_rendition_imports a on a.plan_id = i.plan_id where ${scope} limit ${remainingRows + 1} for update of a, i nowait`.execute(
          trx
        );
      if (locked.rows.length > remainingRows) throw conflict();
    }
    const anchorBudget = await sql<{
      count: number | string;
      size: number | string;
      safe: number;
    }>`select count(*) as count, coalesce(sum(${anchorBytes}), 0) as size, coalesce(min(case when ${anchorSafe} then 1 else 0 end), 1) as safe from music_rendition_imports a inner join music_import_fulfillments i on i.plan_id = a.plan_id where ${scope}`.execute(
      trx
    );
    const anchorCount = Number(anchorBudget.rows[0]?.count);
    const anchorSize = Number(anchorBudget.rows[0]?.size);
    if (
      !Number.isSafeInteger(anchorCount) ||
      anchorCount < 0 ||
      anchorCount > remainingRows ||
      !Number.isSafeInteger(anchorSize) ||
      anchorSize < 0 ||
      anchorSize > remainingBytes ||
      anchorBudget.rows[0]?.safe !== 1
    )
      throw conflict();
    remainingRows -= anchorCount;
    remainingBytes -= anchorSize;
    const rows = await sql<
      Anchor & { bounded: number }
    >`select case when ${anchorSafe} and count(*) over () = ${anchorCount} and sum(${anchorBytes}) over () = ${anchorSize} then a.plan_id else null end as plan_id, case when ${anchorSafe} and count(*) over () = ${anchorCount} and sum(${anchorBytes}) over () = ${anchorSize} then a.track_id else null end as track_id, case when ${anchorSafe} and count(*) over () = ${anchorCount} and sum(${anchorBytes}) over () = ${anchorSize} then i.file_asset_id else null end as file_asset_id, case when ${anchorSafe} then 1 else 0 end as bounded from music_rendition_imports a inner join music_import_fulfillments i on i.plan_id = a.plan_id where ${scope} order by a.plan_id limit ${rowLimit + 1}`.execute(
      trx
    );
    if (
      rows.rows.length !== anchorCount ||
      rows.rows.some((row) => row.bounded !== 1 || !row.plan_id || !row.track_id)
    )
      throw conflict();
    const facts: {
      planId: string;
      chainRevision: string | null;
      renameCount: number;
      witnesses?: string[];
    }[] = [];
    const blockers = new Set<string>();
    const verifiedOrigins: string[] = [];
    const registeredIds = new Set(registered.rows.map((row) => row.file_asset_id!));
    const lockAsset = async (fileAssetId: string) => {
      if (postgres && admitted)
        await sql`select 1 as locked from file_assets where id = ${fileAssetId} for update nowait`.execute(
          trx
        );
    };
    const preflightCanonicalMetadata = async (fileAssetId: string) => {
      const mapped = sql`file_asset_id = ${fileAssetId}`;
      await charge(
        "file_assets",
        sql`id = ${fileAssetId}`,
        [
          ["path", 8192],
          ["device_id", 64],
          ["inode", 64],
        ],
        ["size_bytes", "link_count"]
      );
      await charge("music_representation_files", mapped, [
        ["representation_id", 36],
        ["edition_id", 36],
        ["track_id", 36],
        ["file_asset_id", 36],
      ]);
      const representations = sql`id in (select representation_id from music_representation_files where ${mapped})`;
      await charge("music_representations", representations, [
        ["id", 36],
        ["edition_id", 36],
        ["root_folder_id", 36],
        ["profile_id", 36],
        ["slot_key", 32],
        ["configuration_revision", 64],
        ["status", 32],
      ]);
      await charge(
        "root_folders",
        sql`id in (select root_folder_id from music_representations where ${representations})`,
        [
          ["id", 36],
          ["domain", 32],
          ["path", 8192],
        ]
      );
      await charge(
        "tracks",
        sql`id in (select track_id from music_representation_files where ${mapped})`,
        [
          ["id", 36],
          ["album_edition_id", 36],
        ]
      );
      await charge(
        "album_editions",
        sql`id in (select edition_id from music_representation_files where ${mapped})`,
        [
          ["id", 36],
          ["album_group_identity_id", 36],
        ]
      );
      await charge("album_groups", sql`identity_id = ${target.albumIdentityId}`, [
        ["artist_identity_id", 36],
      ]);
      // Reserve the chain reader's bounded duplicate metadata joins and ownership projections.
      if (remainingRows < 16 || remainingBytes < 32768) throw conflict();
      remainingRows -= 16;
      remainingBytes -= 32768;
    };
    for (const fileAssetId of registeredIds) await lockAsset(fileAssetId);
    const scannedFiles = new Set<string>();
    for (const anchor of rows.rows) {
      const fileAssetId = anchor.file_asset_id;
      if (
        typeof fileAssetId !== "string" ||
        !uuid.safeParse(anchor.track_id).success ||
        !uuid.safeParse(fileAssetId).success
      ) {
        blockers.add("rename_history_requires_review");
        facts.push({ planId: digest(anchor.plan_id), chainRevision: null, renameCount: 0 });
        continue;
      }
      const anchorStart = { rows: remainingRows, bytes: remainingBytes };
      const matchingOrigins = origins.filter(
        (origin) => origin.fileAssetId === fileAssetId && origin.trackId === anchor.track_id
      );
      await lockAsset(fileAssetId!);
      const intentScope = sql`plan_id = ${anchor.plan_id}`;
      const intentByAsset = await charge(
        "music_import_fulfillments",
        sql`file_asset_id = ${fileAssetId}`,
        [
          ["plan_id", 256],
          ["edition_id", 36],
          ["track_id", 36],
          ["transfer_id", 256],
          ["payload", 262144],
          ["status", 16],
          ["file_asset_id", 36],
          ["created_at", 40],
          ["completed_at", 40],
          ["execution_token", 256],
          ["execution_owner", 256],
          ["execution_phase", 16],
        ]
      );
      if (intentByAsset !== 1) throw conflict();
      await charge("music_import_fulfillments", intentScope, [
        ["plan_id", 256],
        ["edition_id", 36],
        ["track_id", 36],
        ["transfer_id", 256],
        ["payload", 262144],
        ["status", 16],
        ["file_asset_id", 36],
        ["created_at", 40],
        ["completed_at", 40],
        ["execution_token", 256],
        ["execution_owner", 256],
        ["execution_phase", 16],
      ]);
      const originalIntent = await sql<{
        payload: string | null;
      }>`select case when ${textSafe("payload", 262144)} then payload else null end as payload from music_import_fulfillments where plan_id = ${anchor.plan_id}`.execute(
        trx
      );
      try {
        const saved = JSON.parse(originalIntent.rows[0]?.payload ?? "null") as {
          version?: unknown;
          binding?: { version?: unknown };
        } | null;
        if (saved?.version === 1 || saved?.binding?.version === 1)
          blockers.add("legacy_v1_import_requires_review");
      } catch {
        /* The bounded row's digest below keeps malformed changes in the revision. */
      }
      const imported = await charge(
        "import_plans",
        sql`id = ${anchor.plan_id}`,
        [
          ["id", 256],
          ["status", 32],
          ["plan", 262144],
          ["completed_at", 40],
        ],
        ["op_count"]
      );
      if (imported !== 1) throw conflict();
      const importSteps = await charge(
        "file_operations",
        sql`plan_id = ${anchor.plan_id}`,
        [
          ["id", 36],
          ["kind", 32],
          ["state", 32],
          ["source_path", 8192],
          ["target_path", 8192],
          ["expected", 64000],
          ["started_at", 40],
          ["finished_at", 40],
          ["error", 16384],
        ],
        ["step_index", "attempt"]
      );
      if (importSteps > 6) throw conflict();
      const renameScope = sql`file_asset_id = ${anchor.file_asset_id}`;
      const renameCount = await charge("rename_operations", renameScope, [
        ["plan_id", 71],
        ["resource_ref", 42],
        ["status", 32],
        ["active_file_asset_id", 36],
        ["payload", 128000],
      ]);
      scannedFiles.add(fileAssetId);
      if (renameCount > 9) throw conflict();
      const renamePlans = await sql<{
        plan_id: string;
        status: string | null;
        payload: string | null;
        resource_ref: string | null;
        active_file_asset_id: string | null;
      }>`select case when ${textSafe("plan_id", 71)} then plan_id else null end as plan_id, case when ${textSafe("status", 32)} then status else null end as status, case when ${textSafe("payload", 128000)} then payload else null end as payload, case when ${textSafe("resource_ref", 42)} then resource_ref else null end as resource_ref, case when ${textSafe("active_file_asset_id", 36)} then active_file_asset_id else null end as active_file_asset_id from rename_operations where ${renameScope} order by plan_id limit 10`.execute(
        trx
      );
      if (renamePlans.rows.length !== renameCount || renamePlans.rows.some((row) => !row.plan_id))
        throw conflict();
      const witnesses = renamePlans.rows.map((operation) => digest(operation));
      if (renamePlans.rows.some((operation) => operation.status !== "completed"))
        blockers.add("rename_operation_requires_review");
      for (const operation of renamePlans.rows) {
        const journalCount = await charge(
          "import_plans",
          sql`id = ${operation.plan_id}`,
          [
            ["id", 256],
            ["status", 32],
            ["plan", 128000],
          ],
          ["op_count"]
        );
        if (journalCount !== 1) throw conflict();
        const stepCount = await charge(
          "file_operations",
          sql`plan_id = ${operation.plan_id}`,
          [
            ["id", 36],
            ["kind", 32],
            ["state", 32],
            ["source_path", 8192],
            ["target_path", 8192],
            ["expected", 32000],
            ["started_at", 40],
            ["finished_at", 40],
          ],
          ["step_index", "attempt"]
        );
        if (stepCount > 4) throw conflict();
      }
      try {
        await preflightCanonicalMetadata(fileAssetId);
        // Repeated origins reuse the bounded capture, but each canonical read still consumes allowance.
        const additional = Math.max(0, matchingOrigins.length - 1);
        const extraRows = (anchorStart.rows - remainingRows) * additional;
        const extraBytes = (anchorStart.bytes - remainingBytes) * additional;
        if (extraRows > remainingRows || extraBytes > remainingBytes) throw conflict();
        remainingRows -= extraRows;
        remainingBytes -= extraBytes;
        const chain = await readMusicReceiptChain(trx, fileAssetId!, {
          scope: {
            version: 2,
            albumId: target.albumIdentityId,
            editionId: target.editionId,
            representationId: target.representationId,
            trackId: anchor.track_id,
          },
          ...(matchingOrigins[0] ? { historicalOrigin: matchingOrigins[0].origin } : {}),
        });
        if (!chain) {
          blockers.add("rename_history_requires_review");
          facts.push({
            planId: digest(anchor.plan_id),
            chainRevision: null,
            renameCount: 0,
            witnesses,
          });
        } else {
          if (
            matchingOrigins[0]?.rootPath !== undefined &&
            path.resolve(matchingOrigins[0].rootPath) !== path.resolve(chain.libraryRoot)
          )
            throw new MusicRenameProofConflict();
          for (const origin of matchingOrigins.slice(1)) {
            const repeated = await readMusicReceiptChain(trx, fileAssetId, {
              scope: {
                version: 2,
                albumId: target.albumIdentityId,
                editionId: target.editionId,
                representationId: target.representationId,
                trackId: anchor.track_id,
              },
              historicalOrigin: origin.origin,
            });
            if (!repeated) throw new MusicRenameProofConflict();
            if (
              origin.rootPath !== undefined &&
              path.resolve(origin.rootPath) !== path.resolve(repeated.libraryRoot)
            )
              throw new MusicRenameProofConflict();
          }
          verifiedOrigins.push(...matchingOrigins.map((origin) => origin.id));
          facts.push({
            planId: digest(anchor.plan_id),
            chainRevision: digest(chain),
            renameCount: chain.renameCount,
            witnesses,
          });
        }
      } catch (error) {
        if (!(error instanceof MusicRenameProofConflict)) throw error;
        blockers.add("rename_history_requires_review");
        facts.push({
          planId: digest(anchor.plan_id),
          chainRevision: null,
          renameCount: 0,
          witnesses,
        });
        break;
      }
    }
    for (const fileAssetId of registeredIds) {
      if (scannedFiles.has(fileAssetId)) continue;
      const count = await charge("rename_operations", sql`file_asset_id = ${fileAssetId}`, [
        ["plan_id", 71],
        ["resource_ref", 42],
        ["status", 32],
        ["active_file_asset_id", 36],
        ["payload", 128000],
      ]);
      if (!count) continue;
      blockers.add("orphan_rename_history_requires_review");
      const operations = await sql<{
        plan_id: string | null;
        status: string | null;
        payload: string | null;
      }>`select case when ${textSafe("plan_id", 71)} then plan_id else null end as plan_id, case when ${textSafe("status", 32)} then status else null end as status, case when ${textSafe("payload", 128000)} then payload else null end as payload from rename_operations where file_asset_id = ${fileAssetId} order by plan_id limit ${count + 1}`.execute(
        trx
      );
      if (operations.rows.length !== count) throw conflict();
      facts.push({
        planId: digest(fileAssetId),
        chainRevision: null,
        renameCount: 0,
        witnesses: operations.rows.map((operation) => digest(operation)),
      });
    }
    if (origins.some((origin) => !verifiedOrigins.includes(origin.id)))
      blockers.add("historical_origin_requires_review");
    return {
      assessment: {
        version: 1 as const,
        target,
        renameCount: facts.reduce((sum, fact) => sum + fact.renameCount, 0),
        settled: blockers.size === 0,
        completeness: "partial" as const,
        blockers: [...blockers].sort(),
        revision: digest({
          target,
          facts,
          ...(origins.length ? { origins } : {}),
          blockers: [...blockers].sort(),
        }),
      },
      verifiedOrigins: blockers.size ? [] : verifiedOrigins,
      consumed: { rows: rowsAllowed - remainingRows, bytes: bytesAllowed - remainingBytes },
    };
  };
  try {
    if (db.isTransaction) return await read(db);
    const transaction = db.transaction();
    return await (
      isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute(read);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : null;
    if (code && ["55P03", "40001", "40P01"].includes(code)) throw conflict();
    throw error;
  }
}

export async function inspectMusicRenditionDesiredRenameHistory(
  db: Db,
  input: unknown,
  budget?: HistoryBudget
) {
  return (await readMusicRenditionDesiredRenameHistory(db, input, budget)).assessment;
}

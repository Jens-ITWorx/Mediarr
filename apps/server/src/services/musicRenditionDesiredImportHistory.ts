import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import {
  AppError,
  ErrorCode,
  AudioRenditionTargetSchema,
  musicRenditionAcquisitionTargetSchema,
  audioRenditionObservation,
} from "@mediarr/contracts";
import { hasConsistentReadIsolation, isPostgresDb, sql, type Db } from "@mediarr/database";
import { hasMusicRepresentationWriteAdmission } from "@mediarr/domain";
import {
  validateSavedMusicRenditionBinding,
  validateSavedMusicDesiredRenditionBinding,
  parseDesiredRenditionTransferEnvelope,
  type MusicImportBinding,
  type MusicRenditionBinding,
} from "@mediarr/soulseek";
import {
  completedImportReceiptFromJournal,
  readBoundedImportJournal,
  type ImportPlan,
  isWithin,
} from "@mediarr/storage";

const conflict = () =>
  new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.music_import_history_requires_review_6e01b79c8a"), 409);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const uuid = z.string().uuid();
const timestamp = z.string().max(40).datetime({ offset: true });
const historicalBindingSchema = z.strictObject({
  version: z.literal(1),
  albumIdentityId: uuid,
  editionId: uuid,
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  artist: z.string().min(1).max(8192),
  title: z.string().min(1).max(8192),
  releaseYear: z.number().int().min(1).max(9999).nullable(),
  tracks: z
    .array(
      z.strictObject({
        id: uuid,
        discNumber: z.number().int().min(1),
        trackNumber: z.number().int().min(1),
        title: z.string().min(1).max(8192),
        durationSeconds: z.number().min(0).nullable(),
      })
    )
    .min(1)
    .max(10000),
});
const payloadSchema = z
  .object({
    version: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    binding: z.unknown(),
    libraryRoot: z.string().min(1).max(8192),
    source: z.string().min(1).max(8192),
    fulfillment: z.object({ trackId: uuid, file: z.string().min(1).max(8192) }).passthrough(),
  })
  .passthrough();
const intentFields = [
  ["plan_id", 256],
  ["transfer_id", 256],
  ["edition_id", 36],
  ["track_id", 36],
  ["payload", 262144],
  ["status", 16],
  ["file_asset_id", 36],
  ["created_at", 40],
  ["completed_at", 40],
  ["execution_token", 256],
  ["execution_owner", 256],
  ["execution_phase", 16],
] as const;
const anchorFields = [
  ["plan_id", 256],
  ["representation_id", 36],
  ["edition_id", 36],
  ["track_id", 36],
] as const;
type Row = Record<string, string | null> & { bounded: number };

interface TransferReceiptWitness {
  transferId: string;
  representationId: string | null;
  trackId: string;
  bindingDigest: string;
  desired?: { bindingDigest: string; integrity: string; correlationId: string | null };
}

const importBudgetSchema = z.strictObject({
  remainingRows: z.number().int().min(0).max(500),
  remainingBytes: z.number().int().min(0).max(1048576),
});

async function captureMusicRenditionDesiredImportHistory(
  db: Db,
  input: unknown,
  limits: z.infer<typeof importBudgetSchema> = { remainingRows: 500, remainingBytes: 1048576 }
) {
  const parsed = musicRenditionAcquisitionTargetSchema.safeParse(input);
  if (!parsed.success)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_music_import_history_target_b70e65cf79"), 400);
  const target = parsed.data;
  const bounds = importBudgetSchema.safeParse(limits);
  if (!bounds.success) throw conflict();
  const read = async (trx: Db) => {
    const admitted = hasMusicRepresentationWriteAdmission(trx, target.representationId);
    if (!admitted && !(await hasConsistentReadIsolation(trx))) throw conflict();
    const present = await trx
      .selectFrom("music_representations as r")
      .innerJoin("album_editions as e", "e.id", "r.edition_id")
      .select("r.id")
      .where("r.id", "=", target.representationId)
      .where("r.edition_id", "=", target.editionId)
      .where("e.album_group_identity_id", "=", target.albumIdentityId)
      .where("r.status", "=", "prepared")
      .executeTakeFirst();
    if (!present) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.music_representation_not_found_d72e7a2818"), 404);
    const postgres = isPostgresDb(trx);
    const bytes = (column: string) =>
      postgres
        ? sql`octet_length(${sql.ref(column)})`
        : sql`length(cast(${sql.ref(column)} as blob))`;
    const safeText = (column: string, maximum: number) => {
      const storage = postgres ? sql`true` : sql`typeof(${sql.ref(column)}) in ('text', 'null')`;
      return sql`(${storage} and coalesce(${bytes(column)}, 0) <= ${maximum})`;
    };
    const budget = { remainingBytes: bounds.data.remainingBytes };
    let remainingRows = bounds.data.remainingRows;
    const capture = async (
      table:
        | "music_import_fulfillments"
        | "music_rendition_imports"
        | "soulseek_transfers"
        | "root_folders",
      fields: readonly (readonly [string, number])[],
      scope: ReturnType<typeof sql>
    ) => {
      const key = table === "soulseek_transfers" || table === "root_folders" ? "id" : "plan_id";
      if (postgres && admitted) {
        const locked = await sql<{
          identity: string | null;
        }>`select case when ${safeText(key, 256)} then ${sql.ref(key)} else null end as identity from ${sql.table(table)} where ${scope} order by ${sql.ref(key)} limit ${remainingRows + 1} for update nowait`.execute(
          trx
        );
        if (locked.rows.length > remainingRows || locked.rows.some((row) => !row.identity))
          throw conflict();
      }
      const safe = sql.join(
        fields.map(([column, maximum]) => safeText(column, maximum)),
        sql` and `
      );
      const rowBytes = sql.join(
        fields.map(([column]) => sql`coalesce(${bytes(column)}, 0)`),
        sql` + `
      );
      const summary = await sql<{
        count: number | string;
        bytes: number | string;
        safe: number;
      }>`select count(*) as count, coalesce(sum(${rowBytes}), 0) as bytes, coalesce(min(case when ${safe} then 1 else 0 end), 1) as safe from ${sql.table(table)} where ${scope}`.execute(
        trx
      );
      const count = Number(summary.rows[0]?.count),
        size = Number(summary.rows[0]?.bytes);
      if (
        !Number.isSafeInteger(count) ||
        count < 0 ||
        count > remainingRows ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        size > budget.remainingBytes ||
        summary.rows[0]?.safe !== 1
      )
        throw conflict();
      const bounded = sql`${safe} and count(*) over () = ${count} and sum(${rowBytes}) over () = ${size}`;
      const selected = fields.map(
        ([column, maximum]) =>
          sql`case when ${safeText(column, maximum)} and ${bounded} then ${sql.ref(column)} else null end as ${sql.id(column)}`
      );
      const rows =
        await sql<Row>`select ${sql.join(selected)}, case when ${bounded} then 1 else 0 end as bounded from ${sql.table(table)} where ${scope} order by ${sql.ref(key)} limit 501`.execute(
          trx
        );
      if (rows.rows.length !== count || rows.rows.some((row) => row.bounded !== 1))
        throw conflict();
      budget.remainingBytes -= size;
      remainingRows -= count;
      return rows.rows;
    };
    const intents = await capture(
      "music_import_fulfillments",
      intentFields,
      sql`edition_id = ${target.editionId}`
    );
    const anchors = await capture(
      "music_rendition_imports",
      anchorFields,
      sql`edition_id = ${target.editionId} or representation_id = ${target.representationId}`
    );
    const blockers = new Set<string>();
    const proofs: unknown[] = [];
    const receipts: TransferReceiptWitness[] = [];
    const prepared = new Map<string, Record<string, string | null>>();
    const desiredRoots = new Map<string, Row>();
    const verifyPrepared = async (binding: MusicRenditionBinding) => {
      let config = prepared.get(binding.representationId);
      if (!config) {
        if (remainingRows < 1) throw conflict();
        const columns = [
          ["r.profile_id", 36, "profileId"],
          ["r.root_folder_id", 36, "rootId"],
          ["r.edition_id", 36, "editionId"],
          ["r.slot_key", 32, "slotKey"],
          ["r.audio_target", 1024, "audioTarget"],
          ["r.configuration_revision", 64, "preparedRevision"],
          ["r.status", 16, "status"],
          ["root.domain", 32, "rootDomain"],
          ["root.path", 8192, "rootPath"],
        ] as const;
        const uniqueGoal = postgres
          ? sql`case when ${bytes("r.audio_target")} > 1024 then false else r.audio_target is json with unique keys end`
          : sql`case when typeof(r.audio_target) != 'text' or ${bytes("r.audio_target")} > 1024 then false when json_valid(r.audio_target) then not exists (select 1 from json_tree(r.audio_target) as members where members.key is not null group by members.parent, members.key having count(*) > 1) else false end`;
        const safe = sql.join(
          [...columns.map(([column, maximum]) => safeText(column, maximum)), uniqueGoal],
          sql` and `
        );
        const rowBytes = sql.join(
          columns.map(([column]) => sql`coalesce(${bytes(column)}, 0)`),
          sql` + `
        );
        const scope = sql`r.id = ${binding.representationId} and r.edition_id = ${target.editionId}`;
        const summary = await sql<{
          count: number | string;
          bytes: number | string;
          safe: number;
        }>`select count(*) as count, coalesce(sum(${rowBytes}), 0) as bytes, coalesce(min(case when ${safe} then 1 else 0 end), 1) as safe from music_representations r inner join root_folders root on root.id = r.root_folder_id where ${scope}`.execute(
          trx
        );
        const count = Number(summary.rows[0]?.count),
          size = Number(summary.rows[0]?.bytes);
        if (count !== 1) throw new SyntaxError("Missing prepared configuration");
        if (
          !Number.isSafeInteger(size) ||
          size < 0 ||
          size > budget.remainingBytes ||
          summary.rows[0]?.safe !== 1
        )
          throw conflict();
        const bounded = sql`${safe} and count(*) over () = 1 and sum(${rowBytes}) over () = ${size}`;
        const selected = columns.map(
          ([column, , alias]) =>
            sql`case when ${bounded} then ${sql.ref(column)} else null end as ${sql.id(alias)}`
        );
        const rows =
          await sql<Row>`select ${sql.join(selected)}, case when ${bounded} then 1 else 0 end as bounded from music_representations r inner join root_folders root on root.id = r.root_folder_id where ${scope}`.execute(
            trx
          );
        if (rows.rows.length !== 1 || rows.rows[0]!.bounded !== 1) throw conflict();
        config = rows.rows[0]!;
        budget.remainingBytes -= size;
        remainingRows--;
        prepared.set(binding.representationId, config);
      }
      if (
        config.profileId !== binding.profileId ||
        config.rootId !== binding.root.id ||
        config.editionId !== binding.editionId ||
        config.slotKey !== binding.slotKey ||
        config.preparedRevision !== binding.preparedConfigurationRevision ||
        config.status !== "prepared" ||
        config.rootDomain !== "music" ||
        !config.rootPath ||
        !config.audioTarget ||
        path.resolve(config.rootPath) !== path.resolve(binding.root.path) ||
        JSON.stringify(AudioRenditionTargetSchema.parse(JSON.parse(config.audioTarget))) !==
          JSON.stringify(AudioRenditionTargetSchema.parse(binding.audioGoal))
      )
        throw new SyntaxError("Conflicting prepared configuration");
    };
    const ids = new Set(intents.map((row) => row.plan_id));
    if (anchors.some((anchor) => !ids.has(anchor.plan_id)))
      blockers.add("import_history_requires_review");
    for (const intent of intents) {
      if (blockers.size) break;
      if (!intent.plan_id || !intent.payload || intent.edition_id !== target.editionId)
        throw conflict();
      if (
        intent.status !== "completed" ||
        intent.execution_token !== null ||
        intent.execution_owner !== null ||
        intent.execution_phase !== null
      ) {
        blockers.add("unfinished_imports");
        break;
      }
      if (postgres && admitted) {
        await sql`select id from import_plans where id = ${intent.plan_id} for update nowait`.execute(
          trx
        );
        await sql`select 1 as locked from file_operations where plan_id = ${intent.plan_id} limit 65 for share nowait`.execute(
          trx
        );
      }
      try {
        const unique = postgres
          ? sql<{
              valid: number;
            }>`select case when payload is json with unique keys then 1 else 0 end as valid from music_import_fulfillments where plan_id = ${intent.plan_id} and payload = ${intent.payload}`
          : sql<{
              valid: number;
            }>`select case when json_valid(payload) then case when not exists (select 1 from json_tree(payload) as members where members.key is not null group by members.parent, members.key having count(*) > 1) then 1 else 0 end else 0 end as valid from music_import_fulfillments where plan_id = ${intent.plan_id} and payload = ${intent.payload}`;
        const validity = await unique.execute(trx);
        if (validity.rows[0]?.valid !== 1) throw new SyntaxError("Invalid retained JSON");
        const payload = payloadSchema.parse(JSON.parse(intent.payload));
        if (
          !payload.binding ||
          typeof payload.binding !== "object" ||
          Array.isArray(payload.binding)
        )
          throw new SyntaxError("Invalid retained binding");
        let historical: MusicImportBinding;
        let desiredEvidence: TransferReceiptWitness["desired"];
        let desiredTransfer: Row | undefined;
        if (payload.version === 2 || payload.version === 3) {
          const binding = validateSavedMusicRenditionBinding(payload.binding);
          await verifyPrepared(binding);
          let importRoot = binding.root.path;
          if (payload.version === 3) {
            const desired = validateSavedMusicDesiredRenditionBinding(payload.desiredBinding);
            const correlationId = z
              .string()
              .max(256)
              .nullable()
              .parse(payload.transferCorrelationId);
            const integrity = z
              .string()
              .regex(/^[a-f0-9]{64}$/)
              .parse(payload.transferIntegrity);
            const codec = z.string().min(1).max(64).parse(payload.fulfillment.codec);
            if (
              JSON.stringify(desired.preparedBinding) !== JSON.stringify(payload.binding) ||
              desired.track.id !== intent.track_id ||
              audioRenditionObservation(desired.audioGoal, [codec]).status !== "matches" ||
              !isWithin(path.resolve(desired.root.path), path.resolve(payload.fulfillment.file))
            )
              throw new SyntaxError("Conflicting desired import binding");
            if (!desiredRoots.has(desired.root.id)) {
              const roots = await capture(
                "root_folders",
                [
                  ["id", 36],
                  ["domain", 32],
                  ["path", 8192],
                ],
                sql`id = ${desired.root.id}`
              );
              if (roots.length !== 1) throw new SyntaxError("Missing desired import root");
              desiredRoots.set(desired.root.id, roots[0]!);
            }
            const root = desiredRoots.get(desired.root.id)!;
            if (
              root.domain !== "music" ||
              !root.path ||
              path.resolve(root.path) !== path.resolve(desired.root.path)
            )
              throw new SyntaxError("Conflicting desired import root");
            const transfers = await capture(
              "soulseek_transfers",
              [
                ["id", 36],
                ["resource_ref", 256],
                ["album_identity_id", 36],
                ["username", 1024],
                ["candidate", 262144],
                ["state", 32],
                ["completed_path", 8192],
                ["correlation_id", 256],
              ],
              sql`id = ${intent.transfer_id}`
            );
            if (transfers.length !== 1 || !transfers[0]!.candidate)
              throw new SyntaxError("Missing desired import transfer");
            desiredTransfer = transfers[0]!;
            const envelope = parseDesiredRenditionTransferEnvelope(desiredTransfer.candidate!);
            if (
              desiredTransfer.resource_ref !==
                `music-rendition-desired:${binding.representationId}` ||
              desiredTransfer.album_identity_id !== binding.albumIdentityId ||
              desiredTransfer.username !== envelope.candidate.username ||
              !["completed", "needs_review", "imported"].includes(desiredTransfer.state ?? "") ||
              desiredTransfer.completed_path !== envelope.destination ||
              desiredTransfer.correlation_id !== correlationId ||
              envelope.integrity !== integrity ||
              JSON.stringify(envelope.binding) !== JSON.stringify(payload.binding) ||
              JSON.stringify(envelope.desiredBinding) !== JSON.stringify(payload.desiredBinding)
            )
              throw new SyntaxError("Conflicting desired import transfer");
            desiredEvidence = {
              bindingDigest: digest(payload.desiredBinding),
              integrity,
              correlationId,
            };
            importRoot = desired.root.path;
          }
          historical = {
            version: 1,
            albumIdentityId: binding.albumIdentityId,
            editionId: binding.editionId,
            revision: binding.contentRevision,
            artist: binding.artist,
            title: binding.title,
            releaseYear: binding.releaseYear,
            tracks: binding.tracks,
          };
          const anchor = anchors.filter((row) => row.plan_id === intent.plan_id);
          if (
            anchor.length !== 1 ||
            anchor[0]!.representation_id !== binding.representationId ||
            anchor[0]!.edition_id !== binding.editionId ||
            anchor[0]!.track_id !== intent.track_id ||
            path.resolve(payload.libraryRoot) !== path.resolve(importRoot)
          )
            throw new SyntaxError("Conflicting retained anchor");
        } else {
          historical = historicalBindingSchema.parse(payload.binding);
          if (anchors.some((row) => row.plan_id === intent.plan_id))
            throw new SyntaxError("Conflicting legacy anchor");
        }
        if (
          historical.albumIdentityId !== target.albumIdentityId ||
          historical.editionId !== target.editionId ||
          payload.fulfillment.trackId !== intent.track_id ||
          !uuid.safeParse(intent.file_asset_id).success ||
          !timestamp.safeParse(intent.completed_at).success ||
          !timestamp.safeParse(intent.created_at).success
        )
          throw new SyntaxError("Conflicting retained import");
        if (!intent.transfer_id?.trim())
          throw new SyntaxError("Missing retained transfer identity");
        const track = historical.tracks.filter((row) => row.id === intent.track_id);
        if (
          track.length !== 1 ||
          new Set(historical.tracks.map((row) => row.id)).size !== historical.tracks.length ||
          track[0]!.discNumber !== payload.fulfillment.discNumber ||
          track[0]!.trackNumber !== payload.fulfillment.trackNumber ||
          track[0]!.title !== payload.fulfillment.title
        )
          throw new SyntaxError("Conflicting historical track");
        const owned = await sql<{
          count: number | string;
        }>`select count(*) as count from tracks where album_edition_id = ${target.editionId} and id in (${sql.join(historical.tracks.map((row) => row.id))})`.execute(
          trx
        );
        if (Number(owned.rows[0]?.count) !== historical.tracks.length)
          throw new SyntaxError("Conflicting historical track ownership");
        const counts = await sql<{
          plans: number | string;
          operations: number | string;
        }>`select (select count(*) from import_plans where id = ${intent.plan_id}) as plans, (select count(*) from file_operations where plan_id = ${intent.plan_id}) as operations`.execute(
          trx
        );
        const planCount = Number(counts.rows[0]?.plans),
          operations = Number(counts.rows[0]?.operations);
        if (
          planCount !== 1 ||
          !Number.isSafeInteger(operations) ||
          operations < 1 ||
          operations > 64
        )
          throw new SyntaxError("Incomplete retained journal");
        if (1 + operations > remainingRows) throw conflict();
        remainingRows -= 1 + operations;
        const proof = await readBoundedImportJournal(trx, intent.plan_id, undefined, budget);
        const plan = JSON.parse(proof.journal.plan) as ImportPlan;
        if (
          plan.files?.length !== 1 ||
          plan.files[0]!.sourcePath !== payload.source ||
          plan.files[0]!.targetPath !== payload.fulfillment.file
        )
          throw new SyntaxError("Conflicting retained plan");
        const receipt = completedImportReceiptFromJournal(plan, proof);
        proofs.push({
          planId: intent.plan_id,
          revision: digest({ proof, receipt, ...(desiredTransfer ? { desiredTransfer } : {}) }),
        });
        receipts.push({
          transferId: intent.transfer_id,
          representationId:
            payload.version === 2 || payload.version === 3
              ? (payload.binding as MusicRenditionBinding).representationId
              : null,
          trackId: intent.track_id!,
          bindingDigest: digest(payload.binding),
          ...(desiredEvidence ? { desired: desiredEvidence } : {}),
        });
      } catch (error) {
        if (error instanceof AppError) throw error;
        const code =
          error && typeof error === "object" && "code" in error ? String(error.code) : null;
        if (code && ["55P03", "40001", "40P01"].includes(code)) throw error;
        blockers.add("import_history_requires_review");
        proofs.push({ planId: intent.plan_id, requiresReview: true });
        // A rejected proof may already have hydrated bytes without decrementing its shared budget.
        break;
      }
    }
    const assessment = {
      version: 1 as const,
      target,
      importCount: intents.length,
      settled: blockers.size === 0,
      blockers: [...blockers].sort(),
      revision: digest({
        target,
        intents,
        anchors,
        prepared: [...prepared],
        proofs,
        ...(desiredRoots.size ? { desiredRoots: [...desiredRoots] } : {}),
      }),
    };
    return {
      assessment,
      receipts,
      consumed: {
        rows: assessment.settled
          ? bounds.data.remainingRows - remainingRows
          : bounds.data.remainingRows,
        bytes: assessment.settled
          ? bounds.data.remainingBytes - budget.remainingBytes
          : bounds.data.remainingBytes,
      },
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

/** Historical import facts only. Current catalogue authority, other families and physical presence are separate. */
export async function inspectMusicRenditionDesiredImportHistory(db: Db, input: unknown) {
  return (await captureMusicRenditionDesiredImportHistory(db, input)).assessment;
}

/** Private composition witnesses, not a public DTO or a transfer/import effect grant. */
export async function readMusicRenditionDesiredTransferReceipts(
  db: Db,
  input: unknown,
  limits?: z.infer<typeof importBudgetSchema>
) {
  return captureMusicRenditionDesiredImportHistory(db, input, limits);
}

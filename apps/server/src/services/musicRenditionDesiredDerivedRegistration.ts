import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  AppError,
  ErrorCode,
  musicAudioInspectionSchema,
  musicRenditionAcquisitionTargetSchema,
} from "@mediarr/contracts";
import { hasConsistentReadIsolation, isPostgresDb, sql, type Db } from "@mediarr/database";
import { hasMusicRepresentationWriteAdmission } from "@mediarr/domain";
import {
  assertExclusiveMusicFileInventory,
  hasCanonicalFileReferences,
  MusicRenameProofConflict,
  DeletionTargetConflict,
  flacTagCopyReviewSchema,
  mp3TagCopyReviewSchema,
  musicCopyVersionMatches,
  type DerivationReceipt,
} from "@mediarr/storage";
import {
  musicTitleCopyBindingsSchema,
  musicTitleCopyMetadataSchema,
  musicTitleCopyReceiptSchema,
} from "./musicTitleCopyContracts.js";
import { musicAudioInspectionSourceSchema } from "./musicTrackFiles.js";

export interface DerivedRegistrationRequest {
  derivationId: string;
  sourceFileAssetId: string;
  derivedFileAssetId: string;
  targetPath: string;
  receipt: DerivationReceipt;
  bindings: Extract<z.infer<typeof musicTitleCopyBindingsSchema>, { version: 2 }>;
  review: unknown;
  sealedProof: unknown;
}

const conflict = () =>
  new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.music_derived_registration_requires_review_886dfb2cf3"), 409);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const uuid = z.string().uuid();
const date = z.string().max(40).datetime({ offset: true });
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const hash = flacTagCopyReviewSchema.shape.source.shape.sha256;
const requestSchema = z.strictObject({
  derivationId: z.string().regex(/^flac-title-[a-f0-9]{64}$/),
  sourceFileAssetId: uuid,
  derivedFileAssetId: uuid,
  targetPath: z.string().min(1).max(8192),
  receipt: musicTitleCopyReceiptSchema,
  bindings: musicTitleCopyBindingsSchema,
  review: z.unknown(),
  sealedProof: z.unknown(),
});
const reviewSchema = z.union([flacTagCopyReviewSchema, mp3TagCopyReviewSchema]);
const proofSchema = z
  .object({
    kind: z.enum(["flac_tags_v2", "mp3_tags_v3", "mp3_tags_v4"]),
    tool: z.enum(["metaflac", "jamp3"]),
    toolVersion: z.enum(["1.4.2", "0.6.1"]),
    tagsDigest: hash,
  })
  .passthrough();
type Request = z.infer<typeof requestSchema>;
type Budget = { remainingRows: number; remainingBytes: number };
type Fact = Record<string, unknown>;
type Field = readonly [string, number, "number"?];
const assetFields: readonly Field[] = [
  ["id", 36],
  ["path", 8192],
  ["size_bytes", 16, "number"],
  ["mtime", 40],
  ["media_info", 262144],
  ["discovered_at", 40],
  ["verified_at", 40],
  ["missing_since", 40],
  ["created_at", 40],
  ["updated_at", 40],
  ["device_id", 64],
  ["inode", 64],
  ["link_count", 16, "number"],
  ["quick_hash", 256],
  ["import_quality", 64000],
  ["import_revision", 256],
  ["post_processing_until", 40],
];
const physicalFields: readonly Field[] = [
  ["id", 36],
  ["device_id", 64],
  ["inode", 64],
  ["size_bytes", 16, "number"],
  ["link_count", 16, "number"],
  ["sample_hash", 256],
  ["first_seen_at", 40],
  ["last_seen_at", 40],
];
const claimFields: readonly Field[] = [
  ["id", 36],
  ["physical_file_id", 36],
  ["owner_kind", 32],
  ["owner_ref", 256],
  ["path", 8192],
  ["active", 1, "number"],
  ["created_at", 40],
  ["removed_at", 40],
];

function matchingReceipt(value: Fact, receipt: DerivationReceipt) {
  return (
    value.device_id === receipt.deviceId &&
    value.inode === receipt.inode &&
    value.size_bytes === receipt.sizeBytes &&
    value.link_count === 1
  );
}

function requestProof(
  request: Request,
  target: z.infer<typeof musicRenditionAcquisitionTargetSchema>
) {
  const bindings = request.bindings;
  const review = reviewSchema.safeParse(request.review);
  const proof = proofSchema.safeParse(request.sealedProof);
  if (bindings.version !== 2 || !review.success || !proof.success) return null;
  const bound = bindings.request;
  const source = review.data.source;
  const origin = bindings.origin.sourceReceipt;
  if (
    bound.albumId !== target.albumIdentityId ||
    bound.editionId !== target.editionId ||
    bound.representationId !== target.representationId ||
    bound.fileId !== request.sourceFileAssetId ||
    request.derivationId !== `flac-title-${bound.token}` ||
    request.sourceFileAssetId === request.derivedFileAssetId ||
    bindings.containment[3]!.targetPath !== request.targetPath ||
    bindings.containment[0]!.targetPath === request.targetPath ||
    origin.sha256 !== source.sha256 ||
    origin.deviceId !== source.identity.deviceId ||
    origin.inode !== source.identity.inode ||
    origin.sizeBytes !== source.identity.sizeBytes ||
    !musicCopyVersionMatches(review.data.version,bound.mode) ||
    proof.data.kind !== (bound.mode === "tags" ? "flac_tags_v2" : review.data.version === 4 ? "mp3_tags_v4" : "mp3_tags_v3") ||
    proof.data.tool !== (bound.mode === "tags" ? "metaflac" : "jamp3") ||
    proof.data.toolVersion !== (bound.mode === "tags" ? "1.4.2" : "0.6.1") ||
    proof.data.tagsDigest !== digest(review.data.tags)
  )
    return null;
  return { bindings, review: review.data };
}

function registeredMetadata(
  asset: Fact,
  request: Request,
  proof: NonNullable<ReturnType<typeof requestProof>>
) {
  if (typeof asset.media_info !== "string" || asset.unique_json !== 1 || asset.storage_valid !== 1)
    return false;
  let info: Fact;
  try {
    const parsed: unknown = JSON.parse(asset.media_info);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    info = parsed as Fact;
  } catch {
    return false;
  }
  const metadata = musicTitleCopyMetadataSchema.safeParse(info.musicTitleCopy);
  const inspection = musicAudioInspectionSchema.safeParse(info.musicAudioInspection);
  const source = musicAudioInspectionSourceSchema.safeParse(info.musicAudioInspectionSource);
  if (!metadata.success || metadata.data.version !== 2 || !inspection.success || !source.success)
    return false;
  const stored = metadata.data,
    observed = inspection.data,
    evidence = source.data;
  const tags = proof.review.tags;
  return (
    stored.derivationId === request.derivationId &&
    stored.originalFileId === request.sourceFileAssetId &&
    stored.originalSha256 === proof.review.source.sha256 &&
    stored.derivedSha256 === request.receipt.sha256 &&
    stored.representationId === proof.bindings.request.representationId &&
    isDeepStrictEqual(stored.origin, proof.bindings.origin) &&
    stored.mode === proof.bindings.request.mode &&
    (["title", "album", "discNumber", "trackNumber"] as const).every(
      (key) =>
        stored[key] === tags[key] &&
        // A partial profile retag leaves an unmanaged core tag as it was observed.
        (tags[key] === undefined || observed.tags[key] === tags[key])
    ) &&
    observed.technical.codec === (stored.mode === "tags" ? "flac" : "mp3") &&
    observed.observedAt === stored.observedAt &&
    evidence.sha256 === request.receipt.sha256 &&
    evidence.deviceId === request.receipt.deviceId &&
    evidence.inode === request.receipt.inode &&
    evidence.sizeBytes === request.receipt.sizeBytes &&
    evidence.mtime === asset.mtime &&
    BigInt(evidence.mtimeNs) / 1_000_000n === BigInt(Date.parse(evidence.mtime))
  );
}

/** Registration evidence only; callers must separately prove canonical staged lineage and origin. */
export async function inspectMusicRenditionDesiredDerivedRegistration(
  db: Db,
  inputTarget: unknown,
  inputRequests: readonly DerivedRegistrationRequest[],
  inputBudget: Budget
) {
  // Freeze caller-owned objects before isolation checks or any database/plugin await.
  let snapshot: { target: unknown; requests: unknown[]; budget: Budget };
  try {
    const encoded = JSON.stringify({
      target: inputTarget,
      requests: inputRequests,
      budget: inputBudget,
    });
    if (Buffer.byteLength(encoded) > 1_048_576) throw conflict();
    snapshot = JSON.parse(encoded);
  } catch {
    throw conflict();
  }
  const target = musicRenditionAcquisitionTargetSchema.safeParse(snapshot.target);
  const budget = snapshot.budget;
  if (
    !target.success ||
    !Array.isArray(snapshot.requests) ||
    snapshot.requests.length > 500 ||
    !budget ||
    !integer.max(500).safeParse(budget.remainingRows).success ||
    !integer.max(1_048_576).safeParse(budget.remainingBytes).success
  )
    throw conflict();
  const identifierCounts = {
    derivationId: new Map<string, number>(),
    derivedFileAssetId: new Map<string, number>(),
  };
  for (const rawRequest of snapshot.requests) {
    if (!rawRequest || typeof rawRequest !== "object" || Array.isArray(rawRequest)) continue;
    const fields = rawRequest as Record<string, unknown>;
    for (const key of ["derivationId", "derivedFileAssetId"] as const) {
      const identifier = fields[key];
      if (typeof identifier === "string") {
        const counts = identifierCounts[key];
        counts.set(identifier, (counts.get(identifier) ?? 0) + 1);
      }
    }
  }
  const parsed = snapshot.requests.map((request) => requestSchema.safeParse(request));
  const requests = parsed.flatMap((result) => (result.success ? [result.data] : []));

  const read = async (trx: Db) => {
    const admitted = hasMusicRepresentationWriteAdmission(trx, target.data.representationId);
    if (!admitted && !(await hasConsistentReadIsolation(trx))) throw conflict();
    const postgres = isPostgresDb(trx);
    let remainingRows = budget.remainingRows,
      remainingBytes = budget.remainingBytes;
    const charge = (rows: number, bytes: number) => {
      if (
        !Number.isSafeInteger(rows) ||
        rows < 0 ||
        rows > remainingRows ||
        !Number.isSafeInteger(bytes) ||
        bytes < 0 ||
        bytes > remainingBytes
      )
        throw conflict();
      remainingRows -= rows;
      remainingBytes -= bytes;
    };
    // Canonical exclusivity hydrates at most two owners and two aliases. Consumer lookup is scalar.
    charge(requests.length * 5, requests.length * (32768 + 64));
    let remainingLocks = remainingRows;
    const either = (predicates: ReturnType<typeof sql>[]) =>
      predicates.length ? sql`(${sql.join(predicates, sql` or `)})` : sql`false`;
    const identities = either(
      requests.map(
        (request) =>
          sql`device_id = ${request.receipt.deviceId} and inode = ${request.receipt.inode}`
      )
    );
    const owners = either(
      requests.map(
        (request) => sql`owner_ref = ${request.derivedFileAssetId} or path = ${request.targetPath}`
      )
    );
    const assetScope = either([
      ...requests.map(
        (request) => sql`id = ${request.derivedFileAssetId} or path = ${request.targetPath}`
      ),
      ...(requests.length ? [identities] : []),
    ]);
    const physicalScope = sql`${identities} or id in (select physical_file_id from ownership_claims where ${owners})`;
    const claimScope = sql`${owners} or physical_file_id in (select id from physical_files where ${identities})`;
    const families = [
      { table: "file_assets", fields: assetFields, scope: assetScope },
      { table: "physical_files", fields: physicalFields, scope: physicalScope },
      { table: "ownership_claims", fields: claimFields, scope: claimScope },
    ];
    const cellBytes = (field: Field) =>
      postgres
        ? sql`octet_length(cast(${sql.ref(field[0])} as text))`
        : sql`length(cast(${sql.ref(field[0])} as blob))`;
    const storedType = (field: Field) =>
      postgres
        ? sql`true`
        : sql`(${sql.ref(field[0])} is null or typeof(${sql.ref(field[0])}) = ${field[2] === "number" ? "integer" : "text"})`;
    const fieldBytes = (field: Field) =>
      postgres
        ? sql`coalesce(${cellBytes(field)}, 0)`
        : sql`case when ${storedType(field)} then coalesce(${cellBytes(field)}, 0) else length(hex(${sql.ref(field[0])})) end`;
    const bounded = (field: Field) => sql`coalesce(${cellBytes(field)}, 0) <= ${field[1]}`;
    const all = (terms: ReturnType<typeof sql>[]) => sql.join(terms, sql` and `);
    const sizeOf = (fields: readonly Field[]) => sql.join(fields.map(fieldBytes), sql` + `);
    const summarize = async (family: (typeof families)[number]) => {
      const result = await sql<{
        count: string | number;
        bytes: string | number;
        bounded: number;
      }>`select count(*) as count, coalesce(sum(${sizeOf(family.fields)}), 0) as bytes, coalesce(min(case when ${all(family.fields.map(bounded))} then 1 else 0 end), 1) as bounded from ${sql.table(family.table)} where ${family.scope}`.execute(
        trx
      );
      const count = Number(result.rows[0]?.count),
        bytes = Number(result.rows[0]?.bytes);
      if (
        !Number.isSafeInteger(count) ||
        count < 0 ||
        !Number.isSafeInteger(bytes) ||
        bytes < 0 ||
        result.rows[0]?.bounded !== 1
      )
        throw conflict();
      return { count, bytes };
    };
    const captures: {
      family: (typeof families)[number];
      summary: { count: number; bytes: number };
    }[] = [];
    for (const family of families) {
      if (postgres && admitted) {
        const locked =
          await sql`select 1 as locked from ${sql.table(family.table)} where ${family.scope} order by id limit ${remainingLocks + 1} for update nowait`.execute(
            trx
          );
        if (locked.rows.length > remainingLocks) throw conflict();
        remainingLocks -= locked.rows.length;
      }
      const summary = await summarize(family);
      charge(summary.count, summary.bytes);
      captures.push({ family, summary });
    }
    const facts: Record<string, Fact[]> = {};
    for (const { family, summary } of captures) {
      const within = sql`count(*) over () = ${summary.count} and sum(${sizeOf(family.fields)}) over () = ${summary.bytes}`;
      const columns = family.fields.map(
        (field) =>
          sql`case when ${within} and ${bounded(field)} and ${storedType(field)} then ${sql.ref(field[0])} else null end as ${sql.id(field[0])}`
      );
      if (!postgres)
        for (const field of family.fields)
          columns.push(
            sql`case when ${within} and ${bounded(field)} and not ${storedType(field)} then hex(${sql.ref(field[0])}) else null end as ${sql.id(`invalid_${field[0]}`)}`
          );
      columns.push(
        sql`case when ${all(family.fields.map(storedType))} then 1 else 0 end as storage_valid`
      );
      columns.push(
        sql`case when ${within} and ${all(family.fields.map(bounded))} then 1 else 0 end as bounded`
      );
      if (family.table === "file_assets") {
        const uniqueJson = postgres
          ? sql`case when media_info is null then false else media_info is json with unique keys end`
          : sql`case when typeof(media_info) != 'text' then false when not json_valid(media_info) then false else not exists (select 1 from json_tree(media_info) as member where member.key is not null group by member.parent, member.key having count(*) > 1) end`;
        columns.push(
          sql`case when ${within} and ${bounded(["media_info", 262144])} then case when ${uniqueJson} then 1 else 0 end else 0 end as unique_json`
        );
      }
      const result =
        await sql<Fact>`select ${sql.join(columns)} from ${sql.table(family.table)} where ${family.scope} order by id limit ${summary.count + 1}`.execute(
          trx
        );
      if (result.rows.length !== summary.count || result.rows.some((row) => row.bounded !== 1))
        throw conflict();
      facts[family.table] = result.rows;
    }
    const verifiedDerivations: string[] = [];
    const outcomes: Fact[] = [];
    for (const result of parsed) {
      if (!result.success) {
        outcomes.push({ validRequest: false });
        continue;
      }
      const request = result.data;
      const proof = requestProof(request, target.data);
      const asset = facts.file_assets!.find((row) => row.id === request.derivedFileAssetId);
      const physical = facts.physical_files!.filter(
        (row) => row.device_id === request.receipt.deviceId && row.inode === request.receipt.inode
      );
      const activeClaims = facts.ownership_claims!.filter(
        (row) =>
          row.active === 1 &&
          (row.physical_file_id === physical[0]?.id ||
            row.owner_ref === request.derivedFileAssetId ||
            row.path === request.targetPath)
      );
      const outcome = {
        derivationId: request.derivationId,
        registered: false,
        exclusive: false,
        canonicalConsumer: null as boolean | null,
      };
      outcomes.push(outcome);
      const validPhysical =
        physical.length === 1 &&
        physical[0]!.storage_valid === 1 &&
        uuid.safeParse(physical[0]!.id).success &&
        matchingReceipt(physical[0]!, request.receipt) &&
        date.safeParse(physical[0]!.first_seen_at).success &&
        date.safeParse(physical[0]!.last_seen_at).success;
      const validClaims = facts.ownership_claims!.every(
        (claim) =>
          claim.storage_valid === 1 &&
          uuid.safeParse(claim.id).success &&
          uuid.safeParse(claim.physical_file_id).success &&
          ["torrent", "library", "import-source", "recycle", "tombstone"].includes(
            String(claim.owner_kind)
          ) &&
          typeof claim.owner_ref === "string" &&
          claim.owner_ref.length > 0 &&
          typeof claim.path === "string" &&
          claim.path.length > 0 &&
          [0, 1].includes(Number(claim.active)) &&
          date.safeParse(claim.created_at).success &&
          (claim.removed_at === null || date.safeParse(claim.removed_at).success)
      );
      if (
        !proof ||
        !asset ||
        !validPhysical ||
        !validClaims ||
        !matchingReceipt(asset, request.receipt) ||
        asset.path !== request.targetPath ||
        asset.missing_since !== null ||
        asset.post_processing_until !== null ||
        !date.safeParse(asset.verified_at).success ||
        !date.safeParse(asset.mtime).success ||
        ![asset.created_at, asset.updated_at, asset.discovered_at].every(
          (value) => date.safeParse(value).success
        ) ||
        activeClaims.length !== 1 ||
        activeClaims[0]!.storage_valid !== 1 ||
        activeClaims[0]!.physical_file_id !== physical[0]!.id ||
        activeClaims[0]!.owner_kind !== "library" ||
        activeClaims[0]!.owner_ref !== request.derivedFileAssetId ||
        activeClaims[0]!.path !== request.targetPath ||
        activeClaims[0]!.removed_at !== null ||
        !uuid.safeParse(activeClaims[0]!.id).success ||
        !date.safeParse(activeClaims[0]!.created_at).success ||
        identifierCounts.derivationId.get(request.derivationId) !== 1 ||
        identifierCounts.derivedFileAssetId.get(request.derivedFileAssetId) !== 1 ||
        !registeredMetadata(asset, request, proof)
      )
        continue;
      outcome.registered = true;
      try {
        await assertExclusiveMusicFileInventory(
          trx,
          request.derivedFileAssetId,
          request.targetPath,
          request.receipt
        );
        outcome.exclusive = true;
        outcome.canonicalConsumer = await hasCanonicalFileReferences(
          trx,
          request.derivedFileAssetId
        );
      } catch (error) {
        if (
          !(error instanceof MusicRenameProofConflict) &&
          !(error instanceof DeletionTargetConflict)
        )
          throw error;
        continue;
      }
      if (!outcome.canonicalConsumer) verifiedDerivations.push(request.derivationId);
    }
    if (postgres && admitted)
      for (const { family, summary } of captures)
        if (!isDeepStrictEqual(await summarize(family), summary)) throw conflict();
    return {
      verifiedDerivations,
      revision: digest({ target: target.data, requests: snapshot.requests, facts, outcomes }),
      consumed: {
        rows: budget.remainingRows - remainingRows,
        bytes: budget.remainingBytes - remainingBytes,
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
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (["55P03", "40001", "40P01"].includes(code)) throw conflict();
    throw error;
  }
}

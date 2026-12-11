import { createHash } from "node:crypto";
import path from "node:path";
import { lstat } from "node:fs/promises";
import {
  assertAudiobookMetadataImportsWritable,
  inspectAudiobookJobsForReadiness,
  parseGeneratedFulfillment,
  readAudiobookAcquisitionIntent,
  readOriginalAudiobookImportEvidence,
  readGeneratedAudiobookImportEvidence,
} from "@mediarr/audiobooks";
import { hasConsistentReadIsolation, isPostgresDb, sql, type Db } from "@mediarr/database";
import { statIdentity } from "@mediarr/storage";
import { hasWholeAudiobookDirectory } from "./existing-books.js";

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const REPRESENTATION_LIMIT = 256;
const PART_LIMIT = 4096;
const FULFILLMENT_LIMIT = 32;
const INTENT_LIMIT = 32;
const GRAB_LIMIT = 32;
const OWNERSHIP_LIMIT = 4096;
const PAYLOAD_LIMIT = 16_384;
const MAX_EVIDENCE_BYTES = 1_048_576;
const MAX_IMPORT_EVIDENCE_ENTRY_BYTES = 262_144;

export interface AudiobookDesiredReadiness {
  editable: boolean;
  blockers: string[];
  revision: string;
  /** Material only, not an authority grant: callers must separately fence wishes and job history. */
  materialRevision: string;
  populated: boolean;
}

const byteLength = (db: Db, column: string) =>
  isPostgresDb(db)
    ? sql<number>`octet_length(coalesce(${sql.ref(column)}, ''))`
    : sql<number>`length(cast(coalesce(${sql.ref(column)}, '') as blob))`;

const boundedText = (db: Db, column: string, max: number) =>
  sql<
    string | null
  >`case when ${byteLength(db, column)} <= ${max} then ${sql.ref(column)} else null end`;

const digest = (evidence: unknown) =>
  createHash("sha256").update(JSON.stringify(evidence)).digest("hex");

function validRows<T extends { id: string | null }>(
  rows: T[],
  limit: number,
  blockers: Set<string>
) {
  if (rows.length > limit) blockers.add("inventory_overflow");
  if (rows.some((row) => !row.id)) blockers.add("inventory_ambiguous");
  return rows.slice(0, limit);
}

/** Read-only assessment used before a caller offers populated Edition reconfiguration. */
export async function reviewAudiobookDesiredReadiness(
  db: Db,
  editionId: string
): Promise<AudiobookDesiredReadiness> {
  if (db.isTransaction) {
    if (!(await hasConsistentReadIsolation(db))) {
      return {
        editable: false,
        populated: false,
        blockers: ["read_snapshot_required"],
        revision: digest({ editionId, blockers: ["read_snapshot_required"] }),
        materialRevision: digest({ editionId, blockers: ["read_snapshot_required"] }),
      };
    }
    return reviewSnapshot(db, editionId);
  }
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute((snapshot) => reviewSnapshot(snapshot, editionId));
}

async function reviewSnapshot(db: Db, editionId: string): Promise<AudiobookDesiredReadiness> {
  const blockers = new Set<string>();
  const evidence: Record<string, unknown> = { editionIdValid: UUID.test(editionId) };
  if (!UUID.test(editionId)) {
    blockers.add("invalid_edition");
    return {
      editable: false,
      blockers: [...blockers],
      revision: digest(evidence),
      materialRevision: digest(evidence),
      populated: false,
    };
  }

  const edition = await db
    .selectFrom("audiobook_editions as e")
    .innerJoin("media_identities as i", "i.id", "e.identity_id")
    .select([
      boundedText(db, "e.identity_id", 36).as("id"),
      boundedText(db, "e.work_identity_id", 36).as("workId"),
      boundedText(db, "i.kind", 64).as("identityKind"),
      boundedText(db, "e.quality_profile_id", 36).as("qualityProfileId"),
      boundedText(db, "e.updated_at", 40).as("updatedAt"),
      boundedText(db, "e.manual_locks", 32_768).as("manualLocks"),
      "e.expected_part_count as expectedPartCount",
    ])
    .where("e.identity_id", "=", editionId)
    .executeTakeFirst();
  evidence.edition = edition ?? null;
  if (!edition || edition.id !== editionId || edition.identityKind !== "audiobook-edition") {
    blockers.add("edition_unavailable");
    return {
      editable: false,
      blockers: [...blockers].sort(),
      revision: digest(evidence),
      materialRevision: digest(evidence),
      populated: false,
    };
  }
  if (!UUID.test(edition.workId ?? "") || !edition.updatedAt || edition.manualLocks === null)
    blockers.add("edition_ambiguous");

  const desired = await db
    .selectFrom("audiobook_desired_assignments")
    .select([
      boundedText(db, "edition_identity_id", 36).as("editionId"),
      boundedText(db, "quality_profile_id", 36).as("qualityProfileId"),
      boundedText(db, "root_folder_id", 36).as("rootFolderId"),
      boundedText(db, "audio_target", 256).as("audioTarget"),
      "revision",
      boundedText(db, "created_at", 40).as("createdAt"),
      boundedText(db, "updated_at", 40).as("updatedAt"),
    ])
    .where("edition_identity_id", "=", editionId)
    .executeTakeFirst();
  evidence.desiredAssignment = desired ?? null;

  const representationRows = await db
    .selectFrom("audiobook_representations")
    .select([
      boundedText(db, "id", 200).as("id"),
      boundedText(db, "kind", 32).as("kind"),
      boundedText(db, "source", 32).as("source"),
      boundedText(db, "status", 32).as("status"),
      boundedText(db, "provenance", PAYLOAD_LIMIT).as("provenance"),
      boundedText(db, "container", 1000).as("container"),
      boundedText(db, "quality", 1000).as("quality"),
      "total_duration_seconds as totalDurationSeconds",
      "part_count as partCount",
      "is_default as isDefault",
    ])
    .where("edition_identity_id", "=", editionId)
    .orderBy("id")
    .limit(REPRESENTATION_LIMIT + 1)
    .execute();
  const representations = validRows(representationRows, REPRESENTATION_LIMIT, blockers);
  evidence.representations = representations;

  const partRows = await db
    .selectFrom("audiobook_parts as p")
    .innerJoin("audiobook_representations as r", "r.id", "p.representation_id")
    .leftJoin("file_assets as a", "a.id", "p.file_asset_id")
    .select([
      boundedText(db, "p.id", 200).as("id"),
      boundedText(db, "p.representation_id", 200).as("representationId"),
      boundedText(db, "p.file_asset_id", 200).as("assetId"),
      boundedText(db, "p.status", 32).as("status"),
      boundedText(db, "p.title", 8192).as("title"),
      boundedText(db, "a.path", 8192).as("path"),
      boundedText(db, "a.device_id", 64).as("device"),
      boundedText(db, "a.inode", 64).as("inode"),
      boundedText(db, "a.mtime", 40).as("mtime"),
      sql<number>`case when a.missing_since is null then 0 else 1 end`.as("missing"),
      "a.size_bytes as sizeBytes",
      "p.disc_number as discNumber",
      "p.part_number as partNumber",
      "p.duration_seconds as durationSeconds",
    ])
    .where("r.edition_identity_id", "=", editionId)
    .orderBy("p.id")
    .limit(PART_LIMIT + 1)
    .execute();
  const parts = validRows(partRows, PART_LIMIT, blockers);
  evidence.parts = parts;

  const fulfillmentRows = await db
    .selectFrom("audiobook_import_fulfillments as f")
    .leftJoin("import_plans as p", "p.id", "f.plan_id")
    .leftJoin("audiobook_representations as r", "r.id", "f.representation_id")
    .select([
      boundedText(db, "f.plan_id", 200).as("id"),
      boundedText(db, "f.status", 32).as("status"),
      boundedText(db, "f.representation_id", 200).as("representationId"),
      boundedText(db, "r.source", 32).as("representationSource"),
      boundedText(db, "f.completed_at", 40).as("completedAt"),
      boundedText(db, "p.status", 32).as("planStatus"),
      boundedText(db, "p.completed_at", 40).as("planCompletedAt"),
      boundedText(db, "f.payload", MAX_IMPORT_EVIDENCE_ENTRY_BYTES).as("payload"),
      boundedText(db, "p.plan", MAX_IMPORT_EVIDENCE_ENTRY_BYTES).as("plan"),
    ])
    .where("f.edition_identity_id", "=", editionId)
    .orderBy("f.plan_id")
    .limit(FULFILLMENT_LIMIT + 1)
    .execute();
  const boundedFulfillments = validRows(fulfillmentRows, FULFILLMENT_LIMIT, blockers);
  let importEvidenceBytes = 0;
  const fulfillmentEvidence = boundedFulfillments.map(({ payload, plan, ...row }) => {
    if (payload === null || plan === null) blockers.add("import_evidence_overflow");
    importEvidenceBytes += Buffer.byteLength(payload ?? "") + Buffer.byteLength(plan ?? "");
    if (importEvidenceBytes > MAX_EVIDENCE_BYTES) blockers.add("import_evidence_overflow");
    return {
      ...row,
      payloadHash: payload === null ? null : digest(payload),
      planHash: plan === null ? null : digest(plan),
    };
  });
  evidence.fulfillments = fulfillmentEvidence;
  if (boundedFulfillments.some((row) => row.status !== "completed"))
    blockers.add("import_unsettled");

  let importEvidenceVerified = true;
  try {
    await assertAudiobookMetadataImportsWritable(db, editionId, () => new Error("blocked"));
  } catch {
    importEvidenceVerified = false;
    blockers.add("import_evidence_unverified");
  }

  const journalBudget = { remainingBytes: MAX_EVIDENCE_BYTES - importEvidenceBytes };
  const journalEvidence: Array<{ planId: string; revision: string | null }> = [];
  for (const row of boundedFulfillments) {
    if (!row.id || !row.representationId || !row.payload || row.status !== "completed") {
      importEvidenceVerified = false;
      blockers.add("import_journal_unverified");
      continue;
    }
    try {
      if (journalBudget.remainingBytes < 0) throw new Error("Evidence budget exhausted");
      const payload: unknown = JSON.parse(row.payload);
      if (!payload || typeof payload !== "object" || Array.isArray(payload))
        throw new Error("Invalid import payload");
      const candidate = { planId: row.id, representationId: row.representationId };
      if (Object.hasOwn(payload, "purpose")) {
        const proof = await readGeneratedAudiobookImportEvidence(
          db,
          editionId,
          {
            ...candidate,
            payload: parseGeneratedFulfillment(row.payload),
          },
          journalBudget
        );
        journalEvidence.push({ planId: row.id, revision: proof.revision });
      } else {
        const original = payload as Record<string, unknown>;
        const proof = await readOriginalAudiobookImportEvidence(
          db,
          editionId,
          {
            ...candidate,
            payload: original,
          },
          journalBudget
        );
        const representation = representations.find((rep) => rep.id === row.representationId);
        // Absent originals require the separate verified retirement lineage above. A copy retired
        // by a reviewed replacement (TODO 286) left through the deletion journal; its import
        // journal is still verified, but its parts no longer hold the imported bytes.
        if (representation && representation.status !== "retired") {
          const expected = original.parts as Array<{
            target: string;
            disc: number;
            part: number;
            title: string | null;
            durationSeconds: number | null;
          }>;
          const retained = parts.filter((part) => part.representationId === row.representationId);
          if (
            representation.source !== "acquired" ||
            representation.kind !== original.kind ||
            representation.partCount !== expected.length ||
            retained.length !== expected.length ||
            representation.container !== original.container ||
            representation.quality !== original.quality ||
            representation.totalDurationSeconds !== original.totalDurationSeconds ||
            expected.some((part) => {
              const actual = retained.find(
                (p) => p.discNumber === part.disc && p.partNumber === part.part
              );
              const receipt = proof.receipts.get(path.resolve(part.target));
              return (
                !actual ||
                !receipt ||
                actual.path !== part.target ||
                actual.device !== receipt.deviceId ||
                actual.inode !== receipt.inode ||
                actual.sizeBytes !== receipt.sizeBytes ||
                actual.title !== part.title ||
                actual.durationSeconds !== part.durationSeconds
              );
            })
          )
            throw new Error("Retained original differs from its import evidence");
        }
        journalEvidence.push({ planId: row.id, revision: proof.revision });
      }
    } catch {
      importEvidenceVerified = false;
      blockers.add("import_journal_unverified");
      journalEvidence.push({ planId: row.id, revision: null });
    }
  }
  evidence.journals = journalEvidence;

  const intents = await db
    .selectFrom("audiobook_acquisition_intents")
    .select([
      boundedText(db, "grab_id", 200).as("id"),
      boundedText(db, "status", 32).as("status"),
      boundedText(db, "plan_id", 200).as("planId"),
      boundedText(db, "representation_id", 200).as("representationId"),
      boundedText(db, "updated_at", 40).as("updatedAt"),
      sql<number>`case when ${byteLength(db, "payload")} <= 16384 then ${byteLength(db, "payload")} else 16385 end`.as(
        "payloadBytes"
      ),
      boundedText(db, "payload", 16_384).as("payload"),
    ])
    .where("edition_identity_id", "=", editionId)
    .orderBy("grab_id")
    .limit(INTENT_LIMIT + 1)
    .execute();
  const boundedIntents = validRows(intents, INTENT_LIMIT, blockers);
  if (boundedIntents.some((row) => row.payload === null)) blockers.add("intent_evidence_overflow");
  evidence.intents = boundedIntents.map(({ payload, ...row }) => ({
    ...row,
    payloadHash: payload === null ? null : digest(payload),
  }));
  if (boundedIntents.some((row) => row.status !== "completed")) blockers.add("intent_unsettled");

  const validatedIntents = new Map<string, { planId: string; representationId: string }>();
  for (const intent of boundedIntents) {
    if (intent.status !== "completed" || !intent.id) continue;
    try {
      const validated = await readAudiobookAcquisitionIntent(db, intent.id);
      if (
        !validated ||
        validated.status !== "completed" ||
        validated.planId !== intent.planId ||
        validated.representationId !== intent.representationId
      ) {
        blockers.add("intent_evidence_unverified");
        continue;
      }
      validatedIntents.set(intent.id, {
        planId: validated.planId!,
        representationId: validated.representationId!,
      });
    } catch {
      blockers.add("intent_evidence_unverified");
    }
  }

  const resourceRef = `audiobook-edition:${editionId}`;
  const grabs = await db
    .selectFrom("grabs")
    .select([
      boundedText(db, "id", 200).as("id"),
      boundedText(db, "status", 32).as("status"),
      boundedText(db, "resource_ref", 256).as("resourceRef"),
      boundedText(db, "import_plan_id", 200).as("importPlanId"),
      boundedText(db, "correlation_id", 200).as("correlationId"),
      boundedText(db, "completed_at", 40).as("completedAt"),
    ])
    .where("resource_ref", "=", resourceRef)
    .orderBy("id")
    .limit(GRAB_LIMIT + 1)
    .execute();
  const boundedGrabs = validRows(grabs, GRAB_LIMIT, blockers);
  evidence.grabs = boundedGrabs;
  const settledFulfillments = new Map(
    boundedFulfillments
      .filter(
        (row) =>
          row.status === "completed" &&
          row.planStatus === "completed" &&
          !!row.completedAt &&
          !!row.planCompletedAt &&
          !!row.payload &&
          !!row.plan &&
          !!row.id &&
          !!row.representationId &&
          (row.representationSource === "acquired" || row.representationSource === "generated")
      )
      .map((row) => [
        row.id!,
        { representationId: row.representationId!, source: row.representationSource! },
      ])
  );
  for (const grab of boundedGrabs) {
    if (grab.status === "reconciliation_required") {
      blockers.add("grab_reconciliation_required");
      continue;
    }
    if (!grab.id || !grab.importPlanId) {
      if (!["failed", "abandoned"].includes(grab.status ?? "")) blockers.add("grab_unsettled");
      continue;
    }
    if (["failed", "abandoned"].includes(grab.status ?? "")) continue;
    else if (
      ["completed", "imported"].includes(grab.status ?? "") &&
      validatedIntents.has(grab.id) &&
      validatedIntents.get(grab.id)?.planId === grab.importPlanId &&
      settledFulfillments.get(grab.importPlanId)?.representationId ===
        validatedIntents.get(grab.id)?.representationId &&
      importEvidenceVerified
    )
      continue;
    else blockers.add("grab_unsettled");
  }

  const jobEvidence = await inspectAudiobookJobsForReadiness(db, editionId);
  evidence.jobs = jobEvidence.evidence;
  for (const blocker of jobEvidence.blockers) blockers.add(blocker);
  for (const job of jobEvidence.evidence.filter(
    (row) => row.status === "succeeded" && !row.nonMaterial
  )) {
    if (
      !job.fulfillmentPlanId ||
      !settledFulfillments.has(job.fulfillmentPlanId) ||
      !importEvidenceVerified
    )
      blockers.add("job_without_verified_fulfillment");
  }

  const partRefs = parts.flatMap((part) => [
    ...(part.id ? [`audiobook-part:${part.id}`] : []),
    ...(part.assetId ? [part.assetId] : []),
  ]);
  const ownershipRows = partRefs.length
    ? await db
        .selectFrom("ownership_claims")
        .leftJoin("physical_files as physical", "physical.id", "ownership_claims.physical_file_id")
        .select([
          boundedText(db, "physical_file_id", 200).as("physicalFileId"),
          boundedText(db, "owner_kind", 32).as("ownerKind"),
          boundedText(db, "owner_ref", 256).as("ownerRef"),
          boundedText(db, "path", 8192).as("path"),
          boundedText(db, "removed_at", 40).as("removedAt"),
          sql<number>`case when ownership_claims.removed_at is null then 0 else 1 end`.as(
            "removed"
          ),
          boundedText(db, "physical.device_id", 64).as("device"),
          boundedText(db, "physical.inode", 64).as("inode"),
          "physical.size_bytes as sizeBytes",
          "active",
        ])
        .where("owner_kind", "=", "library")
        .where("owner_ref", "in", partRefs)
        .orderBy("physical_file_id")
        .orderBy("owner_kind")
        .orderBy("owner_ref")
        .limit(OWNERSHIP_LIMIT + 1)
        .execute()
    : [];
  evidence.ownership = validRows(
    ownershipRows.map((row) => ({
      ...row,
      id: `${row.physicalFileId}\0${row.ownerKind}\0${row.ownerRef}`,
    })),
    OWNERSHIP_LIMIT,
    blockers
  );

  // Registering existing material deliberately creates no acquisition/import fulfillment. Its
  // separate lineage is the canonical registration + current file/physical ownership evidence;
  // the provenance label alone never proves eligibility or grants a filesystem mutation.
  const registrations: Array<{ representationId: string | null; verified: boolean }> = [];
  for (const representation of representations) {
    const imported = [...settledFulfillments.values()].some(
      (settled) =>
        settled.representationId === representation.id && settled.source === representation.source
    );
    let registered = false;
    if (!imported && representation.provenance) {
      try {
        const provenance: unknown = JSON.parse(representation.provenance);
        if (
          !provenance ||
          typeof provenance !== "object" ||
          Array.isArray(provenance) ||
          Object.keys(provenance).some((key) => !["operation", "path", "evidence"].includes(key)) ||
          !("operation" in provenance) ||
          provenance.operation !== "register-existing" ||
          !("path" in provenance) ||
          typeof provenance.path !== "string" ||
          !("evidence" in provenance) ||
          typeof provenance.evidence !== "string" ||
          !["tags", "sidecar", "filename"].includes(provenance.evidence) ||
          edition.expectedPartCount !== 1 ||
          representation.source !== "acquired" ||
          representation.kind !== "single-file" ||
          representation.status !== "filled" ||
          representation.partCount !== 1
        )
          throw new Error("Registration lineage is not a whole single-file edition");
        const retained = parts.filter((part) => part.representationId === representation.id);
        const part = retained[0];
        if (
          retained.length !== 1 ||
          !part?.assetId ||
          part.status !== "present" ||
          part.missing !== 0 ||
          !part.path ||
          !path.isAbsolute(part.path) ||
          part.path !== provenance.path ||
          !part.device ||
          !part.inode ||
          !part.mtime ||
          !Number.isSafeInteger(part.sizeBytes) ||
          part.sizeBytes! <= 0 ||
          part.partNumber !== 1 ||
          (part.discNumber !== null && part.discNumber !== 1) ||
          part.durationSeconds !== representation.totalDurationSeconds
        )
          throw new Error("Registration part is ambiguous");
        const claims = ownershipRows.filter(
          (claim) => claim.ownerRef === part.assetId && claim.active === 1
        );
        const claim = claims[0];
        if (
          claims.length !== 1 ||
          !claim?.physicalFileId ||
          claim.removed !== 0 ||
          claim.path !== part.path ||
          claim.device !== part.device ||
          claim.inode !== part.inode ||
          claim.sizeBytes !== part.sizeBytes
        )
          throw new Error("Registration has no matching active physical library claim");
        if (
          !(await lstat(part.path)).isFile() ||
          !(await hasWholeAudiobookDirectory(part.path, false))
        )
          throw new Error("Registration is no longer an unambiguous whole file");
        const actual = await statIdentity(part.path);
        registered =
          actual.deviceId === part.device &&
          actual.inode === part.inode &&
          actual.sizeBytes === part.sizeBytes &&
          actual.mtime === part.mtime;
      } catch {
        registered = false;
      }
      registrations.push({ representationId: representation.id, verified: registered });
    }
    if (
      !representation.id ||
      !representation.source ||
      (representation.status !== "filled" && representation.status !== "retired") ||
      (!imported && !registered) ||
      !importEvidenceVerified
    )
      blockers.add("representation_unverified");
  }
  evidence.registrations = registrations;

  // retired representations are settled history; only the current copy must be complete, and an
  // edition holding only retired copies is wanted again like an unpopulated one
  const retired = new Set(
    representations.filter((row) => row.status === "retired").map((row) => row.id)
  );
  const currentParts = parts.filter((row) => !retired.has(row.representationId));
  const populated = representations.length > retired.size || currentParts.length > 0;
  if (!populated) blockers.add("edition_not_populated");
  if (representations.some((row) => row.status !== "filled" && row.status !== "retired"))
    blockers.add("representation_unsettled");
  if (currentParts.some((row) => row.status !== "present" || !row.assetId))
    blockers.add("parts_unsettled");
  if (currentParts.some((row) => row.missing !== 0)) blockers.add("assets_missing");
  if (Buffer.byteLength(JSON.stringify(evidence), "utf8") > MAX_EVIDENCE_BYTES)
    blockers.add("evidence_overflow");

  const sortedBlockers = [...blockers].sort();
  const materialBlockers = sortedBlockers.filter(
    (blocker) =>
      !jobEvidence.blockers.includes(blocker) && blocker !== "job_without_verified_fulfillment"
  );
  return {
    editable: populated && sortedBlockers.length === 0,
    blockers: sortedBlockers,
    revision: digest({ evidence, blockers: sortedBlockers }),
    materialRevision: digest({
      evidence: { ...evidence, desiredAssignment: null, jobs: null },
      blockers: materialBlockers,
    }),
    populated,
  };
}

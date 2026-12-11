import { randomUUID } from "node:crypto";
import path from "node:path";
import { lstat } from "node:fs/promises";
import {
  nowIso,
  isPostgresDb,
  sql,
  type Db,
  type AudiobookEditionsTable,
  type WorksTable,
  type AuthorsTable,
} from "@mediarr/database";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import {
  hasCanonicalFileReferences,
  OwnershipGraph,
  sourceContentSnapshot,
  statIdentity,
  verifyTargetContainment,
  type TargetContainmentEvidence,
  type TargetReceipt,
  type ImportPlan,
} from "@mediarr/storage";
import { AudiobookRepository, persistedAudiobookDurationSeconds } from "./repository.js";
import {
  applyChapterEvidence,
  validateChapters,
  type ChapterInput,
  type ChapterRecord,
} from "./chapters.js";
import {
  assertAudiobookChapterMetadataWritable,
  AudiobookChapterMetadataError,
} from "./chapter-metadata.js";

export type AuthorizeAudiobookMetadata = (transaction?: Db) => Promise<EffectCapability | null>;

/** Serialize Edition writes with chapter edits on both SQLite and PostgreSQL. */
export async function lockAudiobookEdition(db: Db, editionId: string): Promise<void> {
  const row = await db
    .updateTable("audiobook_editions")
    .set({ updated_at: sql.ref("updated_at") })
    .where("identity_id", "=", editionId)
    .executeTakeFirst();
  if (Number(row.numUpdatedRows) !== 1)
    throw new AudiobookFulfillmentConflict("edition unavailable");
}

/** Parent metadata writers lock these same domain rows. Keep them stable until fulfillment commits. */
export async function lockAudiobookImportParents(db: Db, editionId: string): Promise<void> {
  await lockAudiobookEdition(db, editionId);
  const edition = await db
    .selectFrom("audiobook_editions")
    .select("work_identity_id")
    .where("identity_id", "=", editionId)
    .executeTakeFirstOrThrow();
  await db
    .updateTable("works")
    .set({ title: sql.ref("title") })
    .where("identity_id", "=", edition.work_identity_id)
    .execute();
  const work = await db
    .selectFrom("works")
    .select("author_identity_id")
    .where("identity_id", "=", edition.work_identity_id)
    .executeTakeFirstOrThrow();
  await db
    .updateTable("authors")
    .set({ name: sql.ref("name") })
    .where("identity_id", "=", work.author_identity_id)
    .execute();
  for (const id of [editionId, edition.work_identity_id, work.author_identity_id].sort())
    await db
      .updateTable("media_identities")
      .set({ kind: sql.ref("kind") })
      .where("id", "=", id)
      .execute();
}

/** New material bindings exclude operational preferences, not canonical/resolver dependencies. */
export function audiobookMaterialBindingRows(rows: {
  edition: Pick<
    AudiobookEditionsTable,
    | "identity_id"
    | "work_identity_id"
    | "subtitle"
    | "language"
    | "abridged"
    | "publisher"
    | "publication_date"
    | "isbn"
    | "total_duration_seconds"
    | "expected_part_count"
    | "quality_profile_id"
    | "manual_locks"
  >;
  work: Pick<
    WorksTable,
    | "identity_id"
    | "author_identity_id"
    | "title"
    | "series_name"
    | "series_position"
    | "first_published_year"
  >;
  author: Pick<AuthorsTable, "identity_id" | "name" | "sort_name">;
}) {
  const { edition: e, work: w, author: a } = rows;
  return {
    edition: {
      identity_id: e.identity_id,
      work_identity_id: e.work_identity_id,
      subtitle: e.subtitle,
      language: e.language,
      abridged: e.abridged,
      publisher: e.publisher,
      publication_date: e.publication_date,
      isbn: e.isbn,
      total_duration_seconds: e.total_duration_seconds,
      expected_part_count: e.expected_part_count,
      quality_profile_id: e.quality_profile_id,
      manual_locks: e.manual_locks,
    },
    work: {
      identity_id: w.identity_id,
      author_identity_id: w.author_identity_id,
      title: w.title,
      series_name: w.series_name,
      series_position: w.series_position,
      first_published_year: w.first_published_year,
    },
    author: { identity_id: a.identity_id, name: a.name, sort_name: a.sort_name },
  };
}

export function audiobookBindingVersion(payload: unknown): 1 | 2 {
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    throw new AudiobookFulfillmentConflict("fulfillment binding recipe is unavailable");
  if (!Object.hasOwn(payload, "bindingVersion")) return 1;
  if ((payload as { bindingVersion?: unknown }).bindingVersion === 2) return 2;
  throw new AudiobookFulfillmentConflict("fulfillment binding recipe is unsupported");
}

/** Default remains the exact legacy serialization; callers must explicitly select the new recipe. */
export async function audiobookImportBinding(
  db: Db,
  editionId: string,
  version: 1 | 2 = 1
): Promise<string> {
  const repo = new AudiobookRepository(db);
  const edition = await repo.getEditionRow(editionId);
  const work = edition ? await repo.getWork(edition.work_identity_id) : undefined;
  const author = work ? await repo.getAuthor(work.author_identity_id) : undefined;
  if (!edition || !work || !author)
    throw new AudiobookFulfillmentConflict("edition parent unavailable");
  const kinds = await db
    .selectFrom("media_identities")
    .select(["id", "kind"])
    .where("id", "in", [editionId, work.identity_id, author.identity_id])
    .orderBy("id")
    .execute();
  if (
    kinds.length !== 3 ||
    !kinds.some((r) => r.id === editionId && r.kind === "audiobook-edition") ||
    !kinds.some((r) => r.id === work.identity_id && r.kind === "work") ||
    !kinds.some((r) => r.id === author.identity_id && r.kind === "author")
  )
    throw new AudiobookFulfillmentConflict("edition parent identity changed");
  return JSON.stringify({
    ...(version === 2
      ? audiobookMaterialBindingRows({ edition, work, author })
      : { edition, work, author }),
    kinds,
    narrators: await repo.listNarrators(editionId),
  });
}

export interface AudiobookFulfillmentPayload {
  version: 1;
  /** Absent in immutable legacy payloads; never default or backfill this persisted discriminator. */
  bindingVersion?: 2;
  binding: string;
  libraryRoot: string;
  targets: TargetContainmentEvidence[];
  parts: {
    target: string;
    disc: number;
    part: number;
    title: string | null;
    durationSeconds: number | null;
  }[];
  chapters: ChapterInput[];
  kind: "multi-file" | "single-file";
  container: string;
  quality: string | null;
  isDefault: boolean;
  totalDurationSeconds: number | null;
}

export class AudiobookFulfillmentConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AudiobookFulfillmentConflict";
  }
}

export function requirePersistedAudiobookDurationSeconds(value: number | null): number | null {
  try {
    return persistedAudiobookDurationSeconds(value);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw new AudiobookFulfillmentConflict(error.message);
  }
}

export class AudiobookChapterConflict extends AudiobookFulfillmentConflict {
  readonly details;

  constructor(totalDurationSeconds: number | null, chapterIndexes: number[]) {
    super(
      "Imported metadata conflicts with the chapter timeline; correct the Edition chapters before recovering this journal."
    );
    this.name = "AudiobookChapterConflict";
    this.details = {
      reason: "chapter-timeline-conflict" as const,
      totalDurationSeconds,
      chapterIndexes: [...new Set(chapterIndexes)].slice(0, 20),
    };
  }
}

async function requireValidFulfillmentChapters(
  repo: AudiobookRepository,
  editionId: string,
  measuredDuration: number | null
): Promise<void> {
  const edition = await repo.getEditionRow(editionId);
  if (!edition) throw new AudiobookFulfillmentConflict("edition unavailable");
  // Expected Edition metadata cannot extend the timeline proven by the placed representation.
  const duration =
    edition.total_duration_seconds == null
      ? measuredDuration
      : measuredDuration == null
        ? edition.total_duration_seconds
        : Math.min(edition.total_duration_seconds, measuredDuration);
  const issues = validateChapters(await repo.getChapters(editionId), duration);
  if (issues.length)
    throw new AudiobookChapterConflict(
      duration,
      issues.map((issue) => issue.idx)
    );
}

export async function requireAudiobookMetadata(
  authorize: AuthorizeAudiobookMetadata,
  transaction?: Db
): Promise<void> {
  assertCapability(await authorize(transaction), "DB_MUTATE", "audiobooks.import.fulfill");
}

/** No byte movement or source probe: recover only the exact objects recorded by this completed journal. */
export async function fulfillAudiobookImport(
  db: Db,
  planId: string,
  editionId: string,
  libraryRoot: string,
  authorize: AuthorizeAudiobookMetadata
): Promise<{
  representationId: string;
  chapterCount: number;
  files: string[];
  purpose?: "generated-m4b";
}> {
  await requireAudiobookMetadata(authorize);
  // Inspect the discriminator within a fixed byte budget before any legacy hydration or parsing.
  const discriminator = await db
    .selectFrom("audiobook_import_fulfillments")
    .select(
      sql<string | null>`case when ${
        isPostgresDb(db) ? sql`octet_length(payload)` : sql`length(cast(payload as blob))`
      } <= 262144 then payload else null end`.as("payload")
    )
    .where("plan_id", "=", planId)
    .where("edition_identity_id", "=", editionId)
    .executeTakeFirst();
  if (!discriminator?.payload)
    throw new AudiobookFulfillmentConflict("fulfillment evidence unavailable");
  let profile: unknown;
  try {
    profile = JSON.parse(discriminator.payload);
  } catch {
    throw new AudiobookFulfillmentConflict("fulfillment evidence unavailable");
  }
  if (profile && typeof profile === "object" && Object.hasOwn(profile, "purpose")) {
    if ((profile as { purpose: unknown }).purpose !== "generated-m4b")
      throw new AudiobookFulfillmentConflict("fulfillment purpose is unsupported");
    return (await import("./generated-fulfillment.js")).fulfillGeneratedAudiobook(
      db,
      planId,
      editionId,
      libraryRoot,
      authorize
    );
  }
  if (profile && typeof profile === "object" && Object.hasOwn(profile, "generation"))
    throw new AudiobookFulfillmentConflict("generated evidence requires its explicit purpose");
  const seed = await db
    .selectFrom("audiobook_import_fulfillments")
    .selectAll()
    .where("plan_id", "=", planId)
    .where("edition_identity_id", "=", editionId)
    .where("payload", "=", discriminator.payload)
    .executeTakeFirst();
  if (!seed || !["pending", "completed"].includes(seed.status))
    throw new AudiobookFulfillmentConflict(
      "fulfillment changed or is unavailable for this edition"
    );
  const payload = JSON.parse(seed.payload) as AudiobookFulfillmentPayload;
  audiobookBindingVersion(payload);
  if (
    payload.version !== 1 ||
    !payload.parts.length ||
    !payload.targets.length ||
    path.resolve(payload.libraryRoot) !== path.resolve(libraryRoot)
  )
    throw new AudiobookFulfillmentConflict("fulfillment evidence or configured library changed");
  const preflight =
    seed.status === "pending"
      ? await (async () => {
          const journal = await db
            .selectFrom("import_plans")
            .selectAll()
            .where("id", "=", planId)
            .executeTakeFirstOrThrow();
          const plan = JSON.parse(journal.plan) as ImportPlan;
          const steps = await db
            .selectFrom("file_operations")
            .selectAll()
            .where("plan_id", "=", planId)
            .orderBy("step_index")
            .execute();
          if (
            journal.status !== "completed" ||
            !plan.captureTargetIdentity ||
            journal.op_count !== steps.length ||
            !steps.every((s) => s.state === "done") ||
            plan.files.length !== payload.targets.length
          )
            throw new AudiobookFulfillmentConflict(
              "journal is incomplete or lacks object receipts"
            );
          const verified = [];
          for (const file of plan.files) {
            const containment = payload.targets.find(
              (t) => path.resolve(t.targetPath) === path.resolve(file.targetPath)
            );
            if (!containment || !(await verifyTargetContainment(containment)))
              throw new AudiobookFulfillmentConflict("library root or target parent changed");
            const placement = steps.filter(
              (s) =>
                s.target_path === file.targetPath &&
                ["hardlink", "reflink", "place"].includes(s.kind)
            );
            const receipt =
              placement.length === 1
                ? (JSON.parse(placement[0]!.expected) as { targetReceipt?: TargetReceipt })
                    .targetReceipt
                : null;
            if (
              !receipt ||
              receipt.type !== "file" ||
              !/^[a-f0-9]{64}$/.test(receipt.sha256) ||
              receipt.sha256 !== file.sourceContentSha256
            )
              throw new AudiobookFulfillmentConflict("final object receipt unavailable");
            // Historical nlink may change when generated scratch is removed. Dev/ino/full bytes may not.
            const snapshot = await sourceContentSnapshot(file.targetPath, {
              deviceId: receipt.deviceId,
              inode: receipt.inode,
              type: "file",
              sizeBytes: receipt.sizeBytes,
            }).catch(() => null);
            if (!snapshot || snapshot.sha256 !== receipt.sha256)
              throw new AudiobookFulfillmentConflict(
                "placed target object or complete bytes changed"
              );
            verified.push({
              file,
              receipt,
              snapshot,
              identity: await statIdentity(file.targetPath),
            });
          }
          for (const part of payload.parts) {
            if (!verified.some((v) => v.file.targetPath === part.target))
              throw new AudiobookFulfillmentConflict(
                "part does not belong to the completed journal"
              );
          }
          return { verified, journal, steps };
        })()
      : null;
  await requireAudiobookMetadata(authorize);
  return db.transaction().execute(async (trx) => {
    // First serialize intent recovery; a second request cannot create another representation.
    await trx
      .updateTable("audiobook_import_fulfillments")
      .set({ status: sql.ref("status") })
      .where("plan_id", "=", planId)
      .execute();
    const intent = await trx
      .selectFrom("audiobook_import_fulfillments")
      .selectAll()
      .where("plan_id", "=", planId)
      .where("edition_identity_id", "=", editionId)
      .where("payload", "=", seed.payload)
      .executeTakeFirst();
    if (!intent) throw new AudiobookFulfillmentConflict("fulfillment not found for this edition");
    const payload = JSON.parse(intent.payload) as AudiobookFulfillmentPayload;
    const bindingVersion = audiobookBindingVersion(payload);
    if (
      payload.version !== 1 ||
      !payload.parts.length ||
      !payload.targets.length ||
      path.resolve(payload.libraryRoot) !== path.resolve(libraryRoot)
    )
      throw new AudiobookFulfillmentConflict("fulfillment evidence or configured library changed");
    await lockAudiobookImportParents(trx, editionId);
    const repo = new AudiobookRepository(trx);
    if (intent.status === "completed") {
      const representation = intent.representation_id
        ? await repo.getRepresentation(intent.representation_id)
        : null;
      if (!representation || representation.edition_identity_id !== editionId)
        throw new AudiobookFulfillmentConflict("completed representation unavailable");
      await requireAudiobookMetadata(authorize, trx);
      const retained = await trx
        .selectFrom("audiobook_import_fulfillments")
        .select(["payload", "status", "representation_id", "completed_at"])
        .where("plan_id", "=", planId)
        .where("edition_identity_id", "=", editionId)
        .where("payload", "=", seed.payload)
        .executeTakeFirst();
      if (
        !retained ||
        retained.status !== "completed" ||
        retained.representation_id !== representation.id ||
        retained.completed_at !== intent.completed_at
      )
        throw new AudiobookFulfillmentConflict(
          "completed fulfillment changed during authorization"
        );
      return {
        representationId: representation.id,
        chapterCount: (await repo.getChapters(editionId)).length,
        files: payload.parts.map((p) => p.target),
      };
    }
    if ((await audiobookImportBinding(trx, editionId, bindingVersion)) !== payload.binding)
      throw new AudiobookFulfillmentConflict(
        "edition or naming metadata changed; review placed files"
      );
    if (!preflight || intent.payload !== seed.payload)
      throw new AudiobookFulfillmentConflict("fulfillment evidence changed during verification");
    const currentJournal = await trx
      .selectFrom("import_plans")
      .selectAll()
      .where("id", "=", planId)
      .executeTakeFirstOrThrow();
    const currentSteps = await trx
      .selectFrom("file_operations")
      .selectAll()
      .where("plan_id", "=", planId)
      .orderBy("step_index")
      .execute();
    if (
      currentJournal.status !== "completed" ||
      currentJournal.plan !== preflight.journal.plan ||
      currentJournal.op_count !== currentSteps.length ||
      JSON.stringify(currentSteps) !== JSON.stringify(preflight.steps)
    )
      throw new AudiobookFulfillmentConflict("completed journal changed during verification");
    const { verified } = preflight;
    await requireAudiobookMetadata(authorize, trx);
    const now = nowIso();
    const assets = new Map<string, string>();
    const ownership = new OwnershipGraph(trx);
    for (const { file, identity, receipt, snapshot } of verified) {
      // Complete hashing happened before acquiring SQL writer locks. Recheck its exact stable
      // object and timestamps now, and again immediately before the transaction commits.
      const current = await lstat(file.targetPath, { bigint: true }).catch(() => null);
      if (
        !(await verifyTargetContainment(
          payload.targets.find((t) => path.resolve(t.targetPath) === path.resolve(file.targetPath))!
        )) ||
        !current?.isFile() ||
        String(current.dev) !== receipt.deviceId ||
        String(current.ino) !== receipt.inode ||
        Number(current.size) !== receipt.sizeBytes ||
        String(current.mtimeNs) !== snapshot.mtimeNs ||
        String(current.ctimeNs) !== snapshot.ctimeNs
      )
        throw new AudiobookFulfillmentConflict("target changed before metadata linkage");
      const existing = await trx
        .selectFrom("file_assets")
        .select(["id", "missing_since"])
        .where("path", "=", file.targetPath)
        .executeTakeFirst();
      // A replacement (TODO 286) lands where the recycled copy was. That row is reused only when it
      // is recorded missing and nothing references it any more; anything else stays a conflict.
      const reusable =
        existing !== undefined &&
        existing.missing_since !== null &&
        !(await hasCanonicalFileReferences(trx, existing.id)) &&
        (await recycledCopyOfThisEdition(trx, editionId, existing.id, file.targetPath));
      if (
        (existing && !reusable) ||
        (await trx
          .selectFrom("ownership_claims")
          .select("id")
          .where("path", "=", file.targetPath)
          .where("owner_kind", "=", "library")
          .where("active", "=", 1)
          .executeTakeFirst())
      )
        throw new AudiobookFulfillmentConflict(
          "placed path already belongs to another library asset"
        );
      const values = {
        size_bytes: identity.sizeBytes,
        mtime: identity.mtime,
        device_id: identity.deviceId,
        inode: identity.inode,
        link_count: identity.linkCount,
        verified_at: now,
        missing_since: null,
        import_quality: null,
        import_revision: null,
        media_info: null,
        quick_hash: null,
        post_processing_until: null,
        updated_at: now,
      };
      const id = existing?.id ?? randomUUID();
      if (existing) {
        const reused = await trx
          .updateTable("file_assets")
          .set(values)
          .where("id", "=", existing.id)
          .where("missing_since", "is not", null)
          .executeTakeFirst();
        if (Number(reused.numUpdatedRows) !== 1)
          throw new AudiobookFulfillmentConflict(
            "placed path already belongs to another library asset"
          );
      } else
        await trx
          .insertInto("file_assets")
          .values({
            id,
            path: file.targetPath,
            ...values,
            discovered_at: now,
            created_at: now,
          })
          .execute();
      await ownership.ingestLibraryFile(id, file.targetPath, identity);
      assets.set(file.targetPath, id);
    }
    const repId = await repo.createRepresentation({
      editionIdentityId: editionId,
      kind: payload.kind,
      container: payload.container,
      quality: payload.quality,
      source: "acquired",
      isDefault: payload.isDefault,
      provenance: { importPlanId: planId },
    });
    for (const part of payload.parts)
      await repo.addPart({
        representationId: repId,
        disc: part.disc,
        part: part.part,
        title: part.title,
        durationSeconds: requirePersistedAudiobookDurationSeconds(part.durationSeconds),
        status: "present",
        fileAssetId: assets.get(part.target)!,
      });
    await repo.setRepresentationStatus(repId, "filled", {
      totalDurationSeconds: requirePersistedAudiobookDurationSeconds(payload.totalDurationSeconds),
      partCount: payload.parts.length,
      container: payload.container,
    });
    const edition = await repo.getEditionRow(editionId);
    const fillsDuration =
      edition?.total_duration_seconds == null && payload.totalDurationSeconds != null;
    // Only our intended null-duration fill may differ from the captured binding, never a late edit.
    let expectedCompletedBinding = payload.binding;
    if (fillsDuration) {
      const expected = JSON.parse(payload.binding) as {
        edition: { total_duration_seconds: number | null };
      };
      expected.edition.total_duration_seconds = requirePersistedAudiobookDurationSeconds(
        payload.totalDurationSeconds!
      );
      expectedCompletedBinding = JSON.stringify(expected);
    }
    const current = await repo.getChapters(editionId);
    const merged = payload.chapters.length
      ? applyChapterEvidence(current, payload.chapters, "embedded", {
          provenance: "import:embedded",
        })
      : null;
    const chapterState = (chapters: readonly ChapterRecord[]) =>
      chapters.map((c) => [
        c.idx,
        c.title,
        c.startSeconds,
        c.endSeconds ?? null,
        c.source,
        c.locked,
        c.provenance ?? null,
      ]);
    const changesChapters =
      !!merged?.applied &&
      JSON.stringify(chapterState(merged.result)) !== JSON.stringify(chapterState(current));
    const assertTimelineChangeWritable = async () => {
      if (!changesChapters && !fillsDuration) return;
      try {
        await assertAudiobookChapterMetadataWritable(trx, editionId);
      } catch (error) {
        if (error instanceof AudiobookChapterMetadataError)
          throw new AudiobookFulfillmentConflict(
            "Recover the pending generated import before changing timeline metadata."
          );
        throw error;
      }
    };
    await assertTimelineChangeWritable();
    if (fillsDuration)
      await trx
        .updateTable("audiobook_editions")
        .set({
          total_duration_seconds: requirePersistedAudiobookDurationSeconds(
            payload.totalDurationSeconds!
          ),
        })
        .where("identity_id", "=", editionId)
        .execute();
    if (merged?.applied) await repo.setChapters(editionId, merged.result);
    await requireValidFulfillmentChapters(repo, editionId, payload.totalDurationSeconds);
    const completedAt = nowIso();
    const completion = await trx
      .updateTable("audiobook_import_fulfillments")
      .set({ status: "completed", representation_id: repId, completed_at: completedAt })
      .where("plan_id", "=", planId)
      .where("edition_identity_id", "=", editionId)
      .where("status", "=", "pending")
      .where("payload", "=", seed.payload)
      .executeTakeFirst();
    if (Number(completion.numUpdatedRows) !== 1)
      throw new AudiobookFulfillmentConflict("fulfillment changed before completion");
    // Verify all retained witnesses after the final grant, including anything its await changed.
    await requireAudiobookMetadata(authorize, trx);
    for (const { file, receipt, snapshot } of verified) {
      const current = await lstat(file.targetPath, { bigint: true }).catch(() => null);
      if (
        !(await verifyTargetContainment(
          payload.targets.find((t) => path.resolve(t.targetPath) === path.resolve(file.targetPath))!
        )) ||
        !current?.isFile() ||
        String(current.dev) !== receipt.deviceId ||
        String(current.ino) !== receipt.inode ||
        Number(current.size) !== receipt.sizeBytes ||
        String(current.mtimeNs) !== snapshot.mtimeNs ||
        String(current.ctimeNs) !== snapshot.ctimeNs
      )
        throw new AudiobookFulfillmentConflict("target changed during metadata linkage");
    }
    await requireValidFulfillmentChapters(repo, editionId, payload.totalDurationSeconds);
    await assertTimelineChangeWritable();
    if ((await audiobookImportBinding(trx, editionId, bindingVersion)) !== expectedCompletedBinding)
      throw new AudiobookFulfillmentConflict(
        "edition or naming metadata changed during completion"
      );
    const finalJournal = await trx
      .selectFrom("import_plans")
      .selectAll()
      .where("id", "=", planId)
      .where("plan", "=", preflight.journal.plan)
      .where("status", "=", "completed")
      .executeTakeFirst();
    const finalSteps = await trx
      .selectFrom("file_operations")
      .selectAll()
      .where("plan_id", "=", planId)
      .orderBy("step_index")
      .execute();
    if (
      JSON.stringify(finalJournal) !== JSON.stringify(preflight.journal) ||
      JSON.stringify(finalSteps) !== JSON.stringify(preflight.steps)
    )
      throw new AudiobookFulfillmentConflict("completed journal changed during authorization");
    const retained = await trx
      .selectFrom("audiobook_import_fulfillments")
      .select(["status", "representation_id", "completed_at", "created_at"])
      .where("plan_id", "=", planId)
      .where("edition_identity_id", "=", editionId)
      .where("payload", "=", seed.payload)
      .executeTakeFirst();
    if (
      !retained ||
      retained.status !== "completed" ||
      retained.representation_id !== repId ||
      retained.completed_at !== completedAt ||
      retained.created_at !== seed.created_at
    )
      throw new AudiobookFulfillmentConflict("fulfillment changed during authorization");
    return {
      representationId: repId,
      chapterCount: merged?.applied ? merged.result.length : current.length,
      files: payload.parts.map((p) => p.target),
    };
  });
}

/**
 * A recycled record may carry a replacement (TODO 286) only when this edition's own completed
 * import placed it and nothing kept per-file state for the old bytes (overrides, transcripts,
 * derivations, renames); anything else stays a conflict for review.
 */
async function recycledCopyOfThisEdition(
  db: Db,
  editionId: string,
  fileAssetId: string,
  targetPath: string
): Promise<boolean> {
  const placed = await db
    .selectFrom("audiobook_import_fulfillments as f")
    .innerJoin("file_operations as op", "op.plan_id", "f.plan_id")
    .select("op.id")
    .where("f.edition_identity_id", "=", editionId)
    .where("f.status", "=", "completed")
    .where("op.target_path", "=", targetPath)
    .where("op.kind", "in", ["place", "hardlink", "reflink"])
    .where("op.state", "=", "done")
    .executeTakeFirst();
  if (!placed) return false;
  const state = await db
    .selectNoFrom((eb) =>
      eb
        .or([
          eb.exists(
            eb
              .selectFrom("file_quality_overrides")
              .select("file_asset_id")
              .where("file_asset_id", "=", fileAssetId)
          ),
          eb.exists(
            eb
              .selectFrom("file_language_overrides")
              .select("file_asset_id")
              .where("file_asset_id", "=", fileAssetId)
          ),
          eb.exists(
            eb
              .selectFrom("file_release_group_overrides")
              .select("file_asset_id")
              .where("file_asset_id", "=", fileAssetId)
          ),
          eb.exists(
            eb
              .selectFrom("media_transcripts")
              .select("file_asset_id")
              .where("file_asset_id", "=", fileAssetId)
          ),
          eb.exists(
            eb
              .selectFrom("rename_operations")
              .select("file_asset_id")
              .where((inner) =>
                inner.or([
                  inner("file_asset_id", "=", fileAssetId),
                  inner("active_file_asset_id", "=", fileAssetId),
                ])
              )
          ),
          eb.exists(
            eb
              .selectFrom("tdarr_derivations")
              .select("source_file_asset_id")
              .where((inner) =>
                inner.or([
                  inner("source_file_asset_id", "=", fileAssetId),
                  inner("imported_file_asset_id", "=", fileAssetId),
                ])
              )
          ),
          eb.exists(
            eb
              .selectFrom("staged_derivations")
              .select("source_file_asset_id")
              .where((inner) =>
                inner.or([
                  inner("source_file_asset_id", "=", fileAssetId),
                  inner("active_source_file_asset_id", "=", fileAssetId),
                  inner("derived_file_asset_id", "=", fileAssetId),
                ])
              )
          ),
          eb.exists(
            eb
              .selectFrom("subtitle_artifacts")
              .select("id")
              .where("media_file_asset_id", "=", fileAssetId)
          ),
        ])
        .as("found")
    )
    .executeTakeFirstOrThrow();
  return !state.found;
}

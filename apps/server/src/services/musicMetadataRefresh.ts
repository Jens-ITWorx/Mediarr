import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError, ErrorCode, isPartialCalendarDate } from "@mediarr/contracts";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import {
  getLibraryMetadata,
  MetadataRepository,
  readAlbumMetadataReadiness,
  withLibraryMetadataWrite,
} from "@mediarr/domain";
import { EventLog, JobEngine, type DomainEvent, type JobContext } from "@mediarr/jobs";
import { assertMusicAlbumMetadataAuthority } from "./musicAlbumMetadata.js";
import type { Runtime } from "./runtime.js";

type RefreshRuntime = Pick<Runtime, "authorizeDatabaseMutation" | "metadata" | "events">;
type Target = { albumId: string; actorUserId: string };
const uuid = z.string().uuid();
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const title = z
  .string()
  .trim()
  .min(1)
  .max(1000)
  .refine((v) => !/[\u0000-\u001f\u007f-\u009f]/.test(v));
const mbid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const payloadV1 = z
  .object({
    version: z.literal(1),
    albumId: uuid,
    actorUserId: uuid,
    expectedRevision: revision,
    releaseGroupMbid: uuid,
  })
  .strict();
const payloadV2 = payloadV1.extend({ version: z.literal(2) }).strict();
const payloadSchema = z.discriminatedUnion("version", [payloadV1, payloadV2]);
const proposalV1 = payloadV1
  .extend({
    title,
    year: z.number().int().min(1).max(9999).optional(),
    confidence: z.number().min(0).max(1),
    receivedAt: z.string().datetime(),
  })
  .strict();
const proposalV2 = payloadV2
  .extend({
    title,
    year: z.number().int().min(1).max(9999).optional(),
    firstReleaseDate: z.string().max(10).refine(isPartialCalendarDate).optional(),
    confidence: z.number().min(0).max(1),
    receivedAt: z.string().datetime(),
  })
  .strict()
  .refine(
    (value) =>
      value.firstReleaseDate === undefined ||
      value.year === undefined ||
      Number(value.firstReleaseDate.slice(0, 4)) === value.year
  );
const proposalSchema = z.discriminatedUnion("version", [proposalV1, proposalV2]);
const suppressedSchema = z
  .object({ suppressed: z.literal(true), skipped: z.string().max(4096) })
  .strict();
const conflict = (message = "Metadata review changed; fetch and review again") =>
  new AppError(ErrorCode.CONFLICT, message, 409);
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const bytes = (db: Db, column: string) =>
  isPostgresDb(db)
    ? sql<number>`octet_length(${sql.ref(column)})`
    : sql<number>`length(cast(${sql.ref(column)} as blob))`;

async function readInput(db: Db, target: Target, lock = false, version: 1 | 2 = 2) {
  const metadata = await getLibraryMetadata(db, "album", target.albumId);
  // A v1 proof owns only title/year. It can survive an upgrade only while date authority
  // and provenance are still absent; even a reviewed null date invalidates that proof.
  const metadataRevision =
    version === 1 && metadata.firstReleaseDate === null && metadata.fields.firstReleaseDate === null
      ? hash({
          identityId: target.albumId,
          domain: "album",
          item: { title: metadata.title, year: metadata.year },
          fields: { title: metadata.fields.title, year: metadata.fields.year },
        })
      : metadata.revision;
  const album = await db
    .selectFrom("album_groups")
    .select(
      sql<
        string | null
      >`case when length(artist_identity_id) = 36 then artist_identity_id else null end`.as(
        "artistId"
      )
    )
    .where("identity_id", "=", target.albumId)
    .executeTakeFirst();
  let query = db
    .selectFrom("external_aliases")
    .select([
      sql<string | null>`case when length(id) = 36 then id else null end`.as("id"),
      sql<string | null>`case when length(value) = 36 then value else null end`.as("value"),
      sql<string | null>`case when length(verified_at) <= 64 then verified_at else null end`.as(
        "verifiedAt"
      ),
      sql<number | null>`case when confidence between 0 and 1 then confidence else null end`.as(
        "confidence"
      ),
    ])
    .where("identity_id", "=", target.albumId)
    .where("provider", "=", "musicbrainz")
    .where("namespace", "=", "album")
    .orderBy("id")
    .limit(2);
  if (lock && isPostgresDb(db)) query = query.forShare().noWait();
  const aliases = await query.execute();
  const alias = aliases.length === 1 ? aliases[0] : undefined;
  let releaseGroupMbid =
    alias?.value &&
    mbid.test(alias.value) &&
    alias.id &&
    uuid.safeParse(alias.id).success &&
    alias.verifiedAt &&
    Number.isFinite(Date.parse(alias.verifiedAt)) &&
    typeof alias.confidence === "number" &&
    Number.isFinite(alias.confidence) &&
    alias.confidence >= 0 &&
    alias.confidence <= 1
      ? alias.value.toLowerCase()
      : null;
  let reason: string | null = null;
  if (!album?.artistId || !uuid.safeParse(album.artistId).success || !releaseGroupMbid)
    reason = "Album requires one valid MusicBrainz release-group identity";
  if (releaseGroupMbid) {
    const holders = await db
      .selectFrom("external_aliases")
      .select((eb) => eb.fn.countAll<number>().as("count"))
      .where("provider", "=", "musicbrainz")
      .where("namespace", "=", "album")
      .where(sql<string>`lower(value)`, "=", releaseGroupMbid)
      .executeTakeFirstOrThrow();
    if (Number(holders.count) !== 1) {
      reason = "MusicBrainz release-group identity is shared; resolve the identity conflict first";
      releaseGroupMbid = null;
    }
  }
  const readiness = await readAlbumMetadataReadiness(db, target.albumId);
  reason ??= readiness.reason;
  return {
    albumId: target.albumId,
    provider: "musicbrainz" as const,
    releaseGroupMbid,
    revision: hash({ metadata: metadataRevision, artistId: album?.artistId, aliases }),
    metadata,
    reason,
  };
}

async function access(db: Db, runtime: RefreshRuntime, target: Target, reason: string | null) {
  try {
    await assertMusicAlbumMetadataAuthority(db, runtime, target.actorUserId);
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    reason = error.message;
  }
  return { canFetch: reason === null, reason };
}

async function snapshot<T>(db: Db, read: (trx: Db) => Promise<T>): Promise<T> {
  if (db.isTransaction) return read(db);
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute(read);
}

async function write<T>(db: Db, albumId: string, apply: (trx: Db) => Promise<T>): Promise<T> {
  return withLibraryMetadataWrite(db, albumId, async (trx, domain) => {
    if (domain !== "album") throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.music_album_not_found_d6403c7984"), 404);
    return apply(trx);
  }).catch((error: unknown) => {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (
      ["SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT", "SQLITE_LOCKED", "55P03", "40001", "40P01"].includes(
        code
      )
    )
      throw conflict("Album metadata is busy; refresh and review again");
    throw error;
  });
}

export async function getMusicMetadataRefresh(db: Db, runtime: RefreshRuntime, target: Target) {
  return snapshot(db, async (trx) => {
    const { reason, ...view } = await readInput(trx, target);
    return { ...view, access: await access(trx, runtime, target, reason) };
  });
}

export async function queueMusicMetadataRefresh(
  db: Db,
  runtime: RefreshRuntime,
  input: Target & { expectedRevision: string; correlationId: string }
) {
  return write(db, input.albumId, async (trx) => {
    await assertMusicAlbumMetadataAuthority(trx, runtime, input.actorUserId, true);
    const view = await readInput(trx, input, true);
    if (view.reason || !view.releaseGroupMbid || view.revision !== input.expectedRevision)
      throw conflict(view.reason ?? undefined);
    const payload = payloadSchema.parse({
      version: 2,
      albumId: input.albumId,
      actorUserId: input.actorUserId,
      expectedRevision: input.expectedRevision,
      releaseGroupMbid: view.releaseGroupMbid,
    });
    const queued = await new JobEngine(trx).enqueueWithOutcome("music.metadata-review", payload, {
      idempotencyKey: `music-metadata:${input.albumId}:${input.actorUserId}:${input.expectedRevision}`,
      resourceRef: `album:${input.albumId}`,
      correlationId: input.correlationId,
      workload: "enrichment",
      maxAttempts: 1,
      timeoutMs: 120_000,
    });
    const stored = await trx
      .selectFrom("jobs")
      .select("id")
      .where("id", "=", queued.id)
      .where("payload", "=", JSON.stringify(payload))
      .where("type", "=", "music.metadata-review")
      .where("resource_ref", "=", `album:${input.albumId}`)
      .where("cancel_requested", "=", 0)
      .where("status", "in", ["queued", "running"])
      .executeTakeFirst();
    if (!stored) throw conflict();
    await assertMusicAlbumMetadataAuthority(trx, runtime, input.actorUserId, true);
    return {
      albumId: input.albumId,
      jobId: queued.id,
      status: "queued" as const,
      disposition: queued.disposition,
    };
  });
}

/** Provider I/O records a proposal only. It never calls the alias-mutating generic refresh. */
export async function executeMusicMetadataRefresh(
  db: Db,
  runtime: RefreshRuntime,
  job: JobContext
) {
  const parsed = payloadSchema.safeParse(job.payload);
  if (!parsed.success || !job.assertActive) throw conflict("Invalid metadata review job");
  const input = parsed.data;
  const assertCurrent = async (trx: Db, lock = false) => {
    if (job.signal.aborted) throw conflict("Metadata review was cancelled");
    await job.assertActive!(trx);
    await assertMusicAlbumMetadataAuthority(trx, runtime, input.actorUserId, lock);
    const view = await readInput(trx, input, lock, input.version);
    if (
      view.reason ||
      view.revision !== input.expectedRevision ||
      view.releaseGroupMbid !== input.releaseGroupMbid
    )
      throw conflict(view.reason ?? undefined);
  };
  await write(db, input.albumId, (trx) => assertCurrent(trx, true));
  const response = await runtime.metadata.fetchProvider(
    "musicbrainz",
    {
      domain: "music",
      aliasValue: input.releaseGroupMbid,
    },
    { priority: "foreground", signal: job.signal, fresh: true }
  );
  const returnedAliases = response.aliases?.filter((alias) => alias.namespace === "music") ?? [];
  if (
    response.noMatch ||
    returnedAliases.length !== 1 ||
    typeof returnedAliases[0]!.value !== "string" ||
    returnedAliases[0]!.value.toLowerCase() !== input.releaseGroupMbid
  )
    throw conflict("MusicBrainz did not prove the reviewed release-group identity");
  const proposal = proposalSchema.safeParse({
    ...input,
    title: response.fields.title,
    ...(response.fields.year !== undefined ? { year: response.fields.year } : {}),
    ...(input.version === 2 &&
    response.fields.firstReleaseDate != null &&
    response.fields.firstReleaseDate !== ""
      ? { firstReleaseDate: response.fields.firstReleaseDate }
      : {}),
    confidence: response.confidence ?? 0.8,
    receivedAt: new Date().toISOString(),
  });
  if (!proposal.success) throw conflict("MusicBrainz returned invalid album metadata");
  await write(db, input.albumId, (trx) => assertCurrent(trx, true));
  return proposal.data;
}

async function readJob(db: Db, target: Target & { jobId: string }, lock = false) {
  let query = db
    .selectFrom("jobs")
    .select([
      "id",
      sql<
        "queued" | "running" | "succeeded" | "failed" | "cancelled" | null
      >`case when status in ('queued','running','succeeded','failed','cancelled') then status else null end`.as(
        "status"
      ),
      sql<
        number | null
      >`case when cancel_requested in (0, 1) then cancel_requested else null end`.as(
        "cancel_requested"
      ),
      sql<
        number | null
      >`case when execution_generation between 0 and 2147483647 then execution_generation else null end`.as(
        "execution_generation"
      ),
      sql<string | null>`case when ${bytes(db, "payload")} <= 4096 then payload else null end`.as(
        "payload"
      ),
      sql<string | null>`case when ${bytes(db, "result")} <= 16384 then result else null end`.as(
        "result"
      ),
    ])
    .where("id", "=", target.jobId)
    .where("type", "=", "music.metadata-review")
    .where("resource_ref", "=", `album:${target.albumId}`);
  if (lock && isPostgresDb(db)) query = query.forShare().noWait();
  const row = await query.executeTakeFirst();
  if (!row) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.metadata_proposal_not_found_69bd446fe0"), 404);
  if (
    !row.status ||
    row.cancel_requested === null ||
    !Number.isSafeInteger(row.execution_generation)
  )
    throw conflict("Stored metadata job evidence is invalid; fetch again");
  let payload: z.infer<typeof payloadSchema>,
    proposal: z.infer<typeof proposalSchema> | null = null,
    suppression: z.infer<typeof suppressedSchema> | null = null;
  try {
    if (typeof row.payload !== "string") throw new Error("Invalid payload");
    payload = payloadSchema.parse(JSON.parse(row.payload));
  } catch {
    throw conflict("Stored metadata proposal is invalid; fetch again");
  }
  if (payload.albumId !== target.albumId || payload.actorUserId !== target.actorUserId)
    throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.metadata_proposal_belongs_to_another_2eb4d51135"), 403);
  if (row.status === "succeeded") {
    try {
      if (typeof row.result !== "string") throw new Error("Invalid result");
      const raw: unknown = JSON.parse(row.result);
      const held = suppressedSchema.safeParse(raw);
      if (held.success) suppression = held.data;
      else proposal = proposalSchema.parse(raw);
    } catch {
      throw conflict("Stored metadata proposal is invalid; fetch again");
    }
  }
  if (
    proposal &&
    Object.entries(payload).some(([key, value]) => proposal![key as keyof typeof payload] !== value)
  )
    throw conflict();
  return {
    row,
    payload,
    proposal,
    suppression,
    revision: hash({
      payload,
      proposal,
      generation: row.execution_generation,
      ...(suppression ? { suppression } : {}),
    }),
  };
}

async function proposalView(
  db: Db,
  runtime: RefreshRuntime,
  target: Target & { jobId: string },
  lock = false
) {
  const stored = await readJob(db, target, lock);
  const current = await readInput(db, target, lock, stored.payload.version);
  const consumed = await db
    .selectFrom("events")
    .select("id")
    .where("type", "=", "music.album-metadata.refreshed")
    .where("job_id", "=", target.jobId)
    .where("resource_ref", "=", `album:${target.albumId}`)
    .executeTakeFirst();
  if (consumed && stored.suppression)
    throw conflict("Stored metadata job evidence is inconsistent; fetch again");
  let reason = current.reason;
  if (consumed) reason = "This metadata proposal has already been applied";
  else if (stored.suppression)
    reason = "Metadata fetch was suppressed; verify access and start a new review";
  else if (stored.row.cancel_requested || stored.row.status !== "succeeded" || !stored.proposal)
    reason =
      stored.row.status === "failed" || stored.row.status === "cancelled"
        ? "Metadata could not be fetched; start a new review"
        : "Metadata fetch has not completed";
  else if (
    current.revision !== stored.payload.expectedRevision ||
    current.releaseGroupMbid !== stored.payload.releaseGroupMbid
  )
    reason = "Album metadata or identity changed; fetch a new proposal";
  else if (
    Date.now() - Date.parse(stored.proposal.receivedAt) > 15 * 60_000 ||
    Date.parse(stored.proposal.receivedAt) > Date.now() + 30_000
  )
    reason = "Metadata proposal has expired; fetch again";
  const admission = await access(db, runtime, target, reason);
  return {
    albumId: target.albumId,
    jobId: target.jobId,
    revision: stored.revision,
    status: consumed
      ? ("applied" as const)
      : stored.suppression
        ? ("suppressed" as const)
        : stored.row.status,
    provider: "musicbrainz" as const,
    receivedAt: stored.proposal?.receivedAt ?? null,
    metadata: current.metadata,
    proposal: stored.proposal
      ? {
          title: stored.proposal.title,
          ...(stored.proposal.year !== undefined ? { year: stored.proposal.year } : {}),
          ...(stored.proposal.version === 2 && stored.proposal.firstReleaseDate !== undefined
            ? { firstReleaseDate: stored.proposal.firstReleaseDate }
            : {}),
          confidence: stored.proposal.confidence,
        }
      : null,
    access: { canApply: admission.canFetch, reason: admission.reason },
  };
}

export async function getMusicMetadataProposal(
  db: Db,
  runtime: RefreshRuntime,
  target: Target & { jobId: string }
) {
  return snapshot(db, (trx) => proposalView(trx, runtime, target));
}

export async function applyMusicMetadataProposal(
  db: Db,
  runtime: RefreshRuntime,
  input: Target & { jobId: string; expectedRevision: string; correlationId: string }
) {
  let event: DomainEvent | undefined;
  const result = await write(db, input.albumId, async (trx) => {
    await assertMusicAlbumMetadataAuthority(trx, runtime, input.actorUserId, true);
    const view = await proposalView(trx, runtime, input, true);
    if (!view.access.canApply || !view.proposal || view.revision !== input.expectedRevision)
      throw conflict(view.access.reason ?? undefined);
    const stored = await readJob(trx, input, true);
    const metadata = new MetadataRepository(trx);
    const applied: string[] = [],
      candidates: string[] = [];
    const source = {
      provider: "musicbrainz",
      sourceId: stored.payload.releaseGroupMbid,
      confidence: view.proposal.confidence,
      fetchedAt: stored.proposal!.receivedAt,
    };
    const temporal = await metadata.setAlbumDateFields(
      input.albumId,
      {
        ...(view.proposal.year !== undefined ? { year: view.proposal.year } : {}),
        ...(view.proposal.firstReleaseDate !== undefined
          ? { firstReleaseDate: view.proposal.firstReleaseDate }
          : {}),
      },
      source
    );
    for (const field of ["title", "year", "firstReleaseDate"] as const) {
      const value = view.proposal[field];
      if (value === undefined) continue;
      const outcome =
        field === "title"
          ? await metadata.setField(input.albumId, field, value, source)
          : temporal[field]!;
      (outcome.applied ? applied : candidates).push(field);
    }
    await assertMusicAlbumMetadataAuthority(trx, runtime, input.actorUserId, true);
    event = await new EventLog(trx).append("music.album-metadata.refreshed", {
      jobId: input.jobId,
      resourceRef: `album:${input.albumId}`,
      correlationId: input.correlationId,
      payload: {
        actorUserId: input.actorUserId,
        albumId: input.albumId,
        applied,
        candidates,
        reviewedRevision: input.expectedRevision,
      },
    });
    await assertMusicAlbumMetadataAuthority(trx, runtime, input.actorUserId, true);
    return {
      albumId: input.albumId,
      jobId: input.jobId,
      status: "applied" as const,
      applied,
      candidates,
      metadata: await getLibraryMetadata(trx, "album", input.albumId),
    };
  });
  if (event) {
    try {
      await runtime.events.publishCommitted(event);
    } catch {
      /* Durable audit is authoritative. */
    }
  }
  return result;
}

import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  AppError,
  ErrorCode,
  MusicRenditionDesiredAssignmentValuesSchema,
  musicRenditionAcquisitionTargetSchema,
  musicRenditionQualityViewSchema,
} from "@mediarr/contracts";
import { hasConsistentReadIsolation, isPostgresDb, sql, type Db } from "@mediarr/database";
import { hasMusicRepresentationWriteAdmission } from "@mediarr/domain";
import {
  captureMusicRenditionBinding,
  readMusicRenditionDesiredAssignment,
  readMusicRenditionDesiredPolicy,
  validateMusicRenditionRoot,
  validateMusicRenditionSetupProfile,
} from "@mediarr/soulseek";
import {
  containWritablePath,
  isWithin,
  realPathAllowingMissing,
  type ContainedPath,
} from "@mediarr/storage";
import type { Runtime } from "./runtime.js";
import { assertMusicRenditionDesiredCatalogBounded } from "./musicRenditionDesiredCatalog.js";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const conflict = () =>
  new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.music_candidate_configuration_requires_review_5cdd301b46"), 409);
const selectionSchema = MusicRenditionDesiredAssignmentValuesSchema.partial().strict();
const topologySchema = z
  .array(
    z.strictObject({
      id: z.string().min(1).max(256),
      kind: z.enum(["library", "downloads", "unpack-staging", "recycle", "import"]),
      domain: z.string().min(1).max(256).optional(),
      path: z.string().min(1).max(8192),
      writable: z.boolean(),
      excludedPaths: z.array(z.string().min(1).max(8192)).max(64).optional(),
    })
  )
  .max(64);

function bounded(db: Db, column: string, max: number) {
  const ref = sql.ref(column);
  const storage = isPostgresDb(db) ? sql`true` : sql`typeof(${ref}) = 'text'`;
  const bytes = isPostgresDb(db) ? sql`octet_length(${ref})` : sql`length(cast(${ref} as blob))`;
  return sql<string | null>`case when ${storage} and ${bytes} <= ${max} then ${ref} else null end`;
}

/** Candidate wishes only; no save/readiness/effect authority and no mutation of prepared material. */
export async function reviewMusicRenditionDesiredCandidate(
  db: Db,
  runtime: Pick<Runtime, "workbench">,
  rawTarget: unknown,
  rawSelection: unknown = {}
) {
  const target = musicRenditionAcquisitionTargetSchema.safeParse(rawTarget);
  const selection = selectionSchema.safeParse(rawSelection);
  if (
    !target.success ||
    !selection.success ||
    Object.values(selection.data).some((v) => v === undefined)
  )
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_music_desired_candidate_4b69a5620f"), 400);
  const read = async (connection: Db) => {
    if (
      !hasMusicRepresentationWriteAdmission(connection, target.data.representationId) &&
      !(await hasConsistentReadIsolation(connection))
    )
      throw conflict();
    const snapshot = await readMusicRenditionDesiredAssignment(connection, target.data);
    const assignment = MusicRenditionDesiredAssignmentValuesSchema.parse({
      ...snapshot.assignment,
      ...selection.data,
    });
    const rawProfile = await connection
      .selectFrom("representation_profiles")
      .select([
        bounded(connection, "id", 36).as("id"),
        bounded(connection, "domain", 32).as("domain"),
        bounded(connection, "name", 320).as("name"),
        bounded(connection, "slots", 65536).as("slots"),
        bounded(connection, "updated_at", 64).as("updated_at"),
        sql<
          0 | 1 | null
        >`case when ${isPostgresDb(connection) ? sql`true` : sql`typeof(is_default) = 'integer'`} and is_default in (0, 1) then is_default else null end`.as(
          "is_default"
        ),
      ])
      .where("id", "=", assignment.profileId)
      .executeTakeFirst();
    const { profile, slots } = validateMusicRenditionSetupProfile(rawProfile);
    const root = validateMusicRenditionRoot(
      await connection
        .selectFrom("root_folders")
        .select([
          bounded(connection, "id", 36).as("id"),
          bounded(connection, "domain", 32).as("domain"),
          bounded(connection, "path", 8192).as("path"),
          bounded(connection, "label", 256).as("label"),
        ])
        .where("id", "=", assignment.rootFolderId)
        .executeTakeFirst()
    );
    await assertMusicRenditionDesiredCatalogBounded(connection, target.data);
    const material = await captureMusicRenditionBinding(connection, target.data);
    if (!slots.some((slot) => slot.key === material.slotKey)) throw conflict();
    const policy = await readMusicRenditionDesiredPolicy(
      connection,
      material,
      target.data.representationId,
      root.id
    );
    const goal = assignment.audioTarget;
    const policyTarget = policy.policy.renditionTarget;
    const compatible =
      !(goal.tier === "lossy" && policy.policy.minFormatTier === "lossless") &&
      (!policyTarget ||
        (policyTarget.tier === goal.tier &&
          (policyTarget.codec === undefined || policyTarget.codec === goal.codec)));
    const parsedTopology = topologySchema.safeParse(runtime.workbench.roots());
    if (!parsedTopology.success) throw conflict();
    const topology = parsedTopology.data.map(({ domain, excludedPaths, ...entry }) => ({
      ...entry,
      ...(domain === undefined ? {} : { domain }),
      ...(excludedPaths === undefined ? {} : { excludedPaths }),
    }));
    let contained: ContainedPath | null = null;
    let resolvedTopology: { id: string; realPath: string }[] | null = null;
    try {
      const music = topology.filter(
        (entry) =>
          entry.id === "library:music" && entry.kind === "library" && entry.domain === "music"
      );
      if (music.length === 1) {
        const candidate = await containWritablePath(root.path, topology);
        resolvedTopology = await Promise.all(
          topology.map(async (entry) => ({
            id: entry.id,
            realPath: await realPathAllowingMissing(entry.path),
          }))
        );
        const foreignDomain = topology.some(
          (entry, index) =>
            entry.domain !== undefined &&
            entry.domain !== "music" &&
            isWithin(resolvedTopology![index]!.realPath, candidate.realPath)
        );
        if (
          !foreignDomain &&
          candidate.root.id === music[0]!.id &&
          candidate.root.kind === "library" &&
          candidate.root.domain === "music"
        )
          contained = candidate;
      }
    } catch {
      /* Physical containment failure is a readable denial, never a raw path error. */
    }
    const writable = contained !== null;
    const reason = !compatible
      ? "The selected audio target conflicts with the effective Music policy."
      : !writable
        ? "The selected root is not available inside the writable Music library."
        : null;
    const quality = musicRenditionQualityViewSchema.parse({
      requireComplete: {
        value: policy.policy.requireComplete,
        source: policy.provenance.requireComplete.scopeType,
      },
      minFormatTier: {
        value: policy.policy.minFormatTier,
        source: policy.provenance.minFormatTier.scopeType,
      },
      ...(policyTarget && policy.provenance.renditionTarget
        ? {
            renditionTarget: {
              value: policyTarget,
              source: policy.provenance.renditionTarget.scopeType,
            },
          }
        : {}),
    });
    const profileRevision = digest(profile);
    const rootRevision = digest({ root, topology, resolvedTopology, contained });
    const policyRevision = policy.revision;
    return {
      version: 1 as const,
      target: target.data,
      snapshot,
      assignment,
      profile: { id: profile.id, name: profile.name },
      root: { id: root.id, label: root.label },
      quality,
      compatible,
      writable,
      reason,
      profileRevision,
      rootRevision,
      policyRevision,
      revision: digest({
        target: target.data,
        snapshot,
        assignment,
        material,
        profile,
        root,
        policy,
        topology,
        resolvedTopology,
        contained,
        compatible,
        writable,
      }),
    };
  };
  try {
    if (db.isTransaction) return await read(db);
    const transaction = db.transaction();
    return await (
      isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute(read);
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (error && typeof error === "object" && "statusCode" in error && error.statusCode === 404)
      throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.music_rendition_not_found_8685870854"), 404);
    throw conflict();
  }
}

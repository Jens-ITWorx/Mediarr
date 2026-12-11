import { createHash } from "node:crypto";
import { AudioRenditionTargetSchema } from "@mediarr/contracts";
import { hasConsistentReadIsolation, isPostgresDb, sql, type Db } from "@mediarr/database";
import {
  buildPolicyScopeChain,
  hasMusicRepresentationWriteAdmission,
  resolveEffectivePolicy,
  type PolicyCondition,
  type PolicyDescriptor,
  type ResolvedAssignment,
} from "@mediarr/domain";
import type { MusicImportBinding } from "./binding.js";
import type { SoulseekPolicy } from "./matching.js";

const legacyFields = [
  "requireComplete",
  "minFormatTier",
  "ignoredPeers",
  "preferredPeers",
] as const;
const fields = [...legacyFields, "renditionTarget"] as const;
type Field = (typeof fields)[number];
export type MusicQualityTarget = Pick<
  MusicImportBinding,
  "albumIdentityId" | "editionId" | "releaseYear"
>;
type Provenance = {
  scopeType: string;
  scopeId: string | null;
  assignmentId?: string;
  version?: number;
};
export interface MusicQualityEvidence {
  version: 1;
  descriptor: PolicyDescriptor;
  context: { year: number | null };
  policy: Required<Omit<SoulseekPolicy, "renditionTarget" | "releaseRestrictions">> &
    Pick<SoulseekPolicy, "renditionTarget">;
  overrides: Partial<SoulseekPolicy>;
  provenance: Record<(typeof legacyFields)[number], Provenance> &
    Partial<Record<"renditionTarget", Provenance>>;
  revision: string;
}
export class MusicQualityPolicyError extends Error {
  readonly statusCode = 409;
  constructor(message = "Music quality policy is invalid; review the stored settings") {
    super(message);
    this.name = "MusicQualityPolicyError";
  }
}
const object = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

function peers(v: unknown): string[] {
  if (
    !Array.isArray(v) ||
    v.length > 128 ||
    v.some(
      (p) => typeof p !== "string" || !p.trim() || p.length > 256 || /[\u0000-\u001f\u007f]/.test(p)
    )
  )
    throw new MusicQualityPolicyError();
  return [...new Set(v as string[])];
}
function typed(v: Record<string, unknown>, overrides = false): Partial<SoulseekPolicy> {
  if (overrides && Object.keys(v).some((key) => !fields.includes(key as Field)))
    throw new MusicQualityPolicyError();
  const result: Partial<SoulseekPolicy> = {};
  if ("requireComplete" in v) {
    if (typeof v.requireComplete !== "boolean") throw new MusicQualityPolicyError();
    result.requireComplete = v.requireComplete;
  }
  if ("minFormatTier" in v) {
    if (v.minFormatTier !== "lossless" && v.minFormatTier !== "lossy")
      throw new MusicQualityPolicyError();
    result.minFormatTier = v.minFormatTier;
  }
  if ("ignoredPeers" in v) result.ignoredPeers = peers(v.ignoredPeers);
  if ("preferredPeers" in v) result.preferredPeers = peers(v.preferredPeers);
  if ("renditionTarget" in v) {
    const target = AudioRenditionTargetSchema.safeParse(v.renditionTarget);
    if (!target.success)
      throw new MusicQualityPolicyError(
        "Music rendition target is invalid; review the quality policy"
      );
    result.renditionTarget = target.data;
  }
  return result;
}

function conditions(raw: string | null): PolicyCondition[] | null {
  if (raw === null) return null;
  const value: unknown = JSON.parse(raw);
  const ops = ["eq", "ne", "gt", "gte", "lt", "lte", "in", "nin", "contains", "exists"];
  if (
    !Array.isArray(value) ||
    value.length > 32 ||
    value.some(
      (c) =>
        !object(c) ||
        typeof c.path !== "string" ||
        !c.path ||
        c.path.length > 256 ||
        !ops.includes(String(c.op)) ||
        Object.keys(c).some((key) => !["path", "op", "value"].includes(key))
    )
  )
    throw new MusicQualityPolicyError();
  return value as PolicyCondition[];
}

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function artistSource(artistId: string): string {
  if (!uuid.test(artistId)) throw new MusicQualityPolicyError();
  return `artist:${artistId}`;
}

async function albumDescriptor(db: Db, target: MusicQualityTarget): Promise<PolicyDescriptor> {
  if (!uuid.test(target.albumIdentityId) || !uuid.test(target.editionId))
    throw new MusicQualityPolicyError();
  const row = await db
    .selectFrom("album_groups as album")
    .innerJoin("artists as artist", "artist.identity_id", "album.artist_identity_id")
    .innerJoin("album_editions as edition", "edition.album_group_identity_id", "album.identity_id")
    .select([
      "album.identity_id as albumId",
      "artist.identity_id as artistId",
      "edition.id as editionId",
    ])
    .where("album.identity_id", "=", target.albumIdentityId)
    .where("edition.id", "=", target.editionId)
    .where(sql<number>`length(artist.identity_id)`, "=", 36)
    .executeTakeFirst();
  if (!row)
    throw new MusicQualityPolicyError(
      "Music quality target is unavailable; review the album and artist"
    );
  return {
    domain: "music",
    sourceId: artistSource(row.artistId),
    entityId: row.albumId,
    editionId: row.editionId,
  };
}

async function read(
  db: Db,
  descriptor: PolicyDescriptor,
  context: MusicQualityEvidence["context"],
  request: Partial<SoulseekPolicy>
) {
  const chain = buildPolicyScopeChain(descriptor);
  const assignments: ResolvedAssignment[] = [];
  const evidence: unknown[] = [];
  const bytes = (column: string) =>
    isPostgresDb(db)
      ? sql<number>`octet_length(coalesce(${sql.ref(column)}, ''))`
      : sql<number>`length(cast(coalesce(${sql.ref(column)}, '') as blob))`;
  for (const node of chain) {
    // Preserve an oversized assignment as invalid evidence; never silently inherit past it.
    const rows = await db
      .selectFrom("policy_assignments")
      .select(["id", "scope_type", "scope_id", "priority", "version", "enabled"])
      .select(
        sql<string | null>`case when ${bytes("fields")} <= 65536 then fields else null end`.as(
          "fields"
        )
      )
      .select(
        sql<
          string | null
        >`case when ${bytes("conditions")} <= 8192 then conditions else null end`.as("conditions")
      )
      .select(
        sql<number>`case when ${bytes("fields")} <= 65536 and ${bytes("conditions")} <= 8192 then 1 else 0 end`.as(
          "bounded"
        )
      )
      .where("scope_type", "=", node.scopeType)
      .where("scope_id", node.scopeId === null ? "is" : "=", node.scopeId)
      .limit(2)
      .execute();
    if (rows.length > 1) throw new MusicQualityPolicyError();
    const row = rows[0];
    evidence.push({ node, row: row ?? null });
    if (!row) continue;
    if (
      row.bounded !== 1 ||
      row.fields === null ||
      !Number.isSafeInteger(row.version) ||
      row.version < 1 ||
      !Number.isSafeInteger(row.priority) ||
      (row.enabled !== 0 && row.enabled !== 1)
    )
      throw new MusicQualityPolicyError();
    const document: unknown = JSON.parse(row.fields);
    if (
      !object(document) ||
      ["__proto__", "prototype", "constructor"].some((key) => Object.hasOwn(document, key))
    )
      throw new MusicQualityPolicyError();
    assignments.push({
      id: row.id,
      scopeType: row.scope_type,
      scopeId: row.scope_id,
      fields: document,
      conditions: conditions(row.conditions),
      priority: row.priority,
      version: row.version,
      enabled: row.enabled === 1,
    });
  }
  // Use the shared canonical resolver, with SQL-bounded inputs instead of unbounded JSON hydration.
  const resolved = resolveEffectivePolicy(assignments, context);
  if (resolved.conflicts.some((conflict) => fields.includes(conflict.field as Field)))
    throw new MusicQualityPolicyError();
  const stored = typed(resolved.fields);
  const overrides = typed(request as Record<string, unknown>, true);
  const policy: MusicQualityEvidence["policy"] = {
    requireComplete: true,
    minFormatTier: "lossless",
    ignoredPeers: [],
    preferredPeers: [],
    ...stored,
    ...overrides,
  };
  if (policy.minFormatTier === "lossless" && policy.renditionTarget?.tier === "lossy")
    throw new MusicQualityPolicyError(
      "Music rendition target conflicts with the minimum quality policy"
    );
  const provenance = Object.fromEntries(
    fields
      .filter((field) => field !== "renditionTarget" || Object.hasOwn(policy, field))
      .map((field) => {
        const source = resolved.provenance[field];
        return [
          field,
          field in overrides
            ? { scopeType: "request", scopeId: null }
            : source
              ? {
                  scopeType: source.scopeType,
                  scopeId: source.scopeId,
                  assignmentId: source.assignmentId,
                  version: source.version,
                }
              : { scopeType: "default", scopeId: null },
        ];
      })
  ) as MusicQualityEvidence["provenance"];
  return {
    version: 1 as const,
    descriptor,
    context,
    policy,
    overrides,
    provenance,
    revision: hash({ descriptor, context, evidence, policy, overrides }),
  };
}

async function snapshotRead<T>(db: Db, readSnapshot: (db: Db) => Promise<T>): Promise<T> {
  try {
    if (db.isTransaction) return await readSnapshot(db);
    const trx = db.transaction();
    return await (isPostgresDb(db) ? trx.setIsolationLevel("repeatable read") : trx).execute(
      readSnapshot
    );
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError || error instanceof RangeError)
      throw new MusicQualityPolicyError();
    throw error;
  }
}

export async function readMusicQualityPolicy(
  db: Db,
  binding: MusicQualityTarget,
  overrides: Partial<SoulseekPolicy> = {}
): Promise<MusicQualityEvidence> {
  return snapshotRead(db, async (trx) => {
    if (!object(overrides)) throw new MusicQualityPolicyError();
    const descriptor = await albumDescriptor(trx, binding);
    return read(trx, descriptor, { year: binding.releaseYear }, overrides);
  });
}

/** Initial review adds a validated Music root; no representation or execution authority is inferred. */
export async function readMusicRenditionPreparationPolicy(
  db: Db,
  binding: MusicQualityTarget,
  rootFolderId: string
): Promise<MusicQualityEvidence> {
  return snapshotRead(db, async (trx) => {
    if (!uuid.test(rootFolderId)) throw new MusicQualityPolicyError();
    const root = await trx
      .selectFrom("root_folders")
      .select("id")
      .where("id", "=", rootFolderId)
      .where("domain", "=", "music")
      .executeTakeFirst();
    if (!root) throw new MusicQualityPolicyError();
    const descriptor = await albumDescriptor(trx, binding);
    return read(trx, { ...descriptor, libraryId: rootFolderId }, { year: binding.releaseYear }, {});
  });
}

/** Prepared rendition evidence adds the exact root and representation scopes, never request overrides. */
export async function readMusicRenditionQualityPolicy(
  db: Db,
  binding: MusicQualityTarget,
  representationId: string,
  rootFolderId: string
): Promise<MusicQualityEvidence> {
  return snapshotRead(db, async (trx) => {
    if (
      !uuid.test(representationId) ||
      !uuid.test(rootFolderId) ||
      (!hasMusicRepresentationWriteAdmission(trx, representationId) &&
        !(await hasConsistentReadIsolation(trx)))
    )
      throw new MusicQualityPolicyError();
    const descriptor = await albumDescriptor(trx, binding);
    const row = await trx
      .selectFrom("music_representations as representation")
      .innerJoin("root_folders as root", "root.id", "representation.root_folder_id")
      .select("representation.id")
      .where("representation.id", "=", representationId)
      .where("representation.edition_id", "=", binding.editionId)
      .where("representation.root_folder_id", "=", rootFolderId)
      .where("representation.status", "=", "prepared")
      .where("root.domain", "=", "music")
      .executeTakeFirst();
    if (!row) throw new MusicQualityPolicyError();
    return read(
      trx,
      { ...descriptor, libraryId: rootFolderId, representationId },
      { year: binding.releaseYear },
      {}
    );
  });
}

/** Future-root review only; never rewrites a prepared binding or authorizes acquisition. */
export async function readMusicRenditionDesiredPolicy(
  db: Db,
  binding: MusicQualityTarget,
  representationId: string,
  rootFolderId: string
): Promise<MusicQualityEvidence> {
  return snapshotRead(db, async (trx) => {
    if (
      !uuid.test(representationId) ||
      !uuid.test(rootFolderId) ||
      (!hasMusicRepresentationWriteAdmission(trx, representationId) &&
        !(await hasConsistentReadIsolation(trx)))
    )
      throw new MusicQualityPolicyError();
    const descriptor = await albumDescriptor(trx, binding);
    const representation = await trx
      .selectFrom("music_representations")
      .select("id")
      .where("id", "=", representationId)
      .where("edition_id", "=", binding.editionId)
      .where("status", "=", "prepared")
      .executeTakeFirst();
    const root = await trx
      .selectFrom("root_folders")
      .select("id")
      .where("id", "=", rootFolderId)
      .where("domain", "=", "music")
      .executeTakeFirst();
    if (!representation || !root) throw new MusicQualityPolicyError();
    return read(
      trx,
      { ...descriptor, libraryId: rootFolderId, representationId },
      { year: binding.releaseYear },
      {}
    );
  });
}

/** Artist defaults do not require an album or select an edition on its behalf. */
export async function readMusicArtistQualityPolicy(
  db: Db,
  artistId: string
): Promise<MusicQualityEvidence> {
  return snapshotRead(db, async (trx) => {
    artistSource(artistId);
    const artist = await trx
      .selectFrom("artists")
      .select("identity_id")
      .where("identity_id", "=", artistId)
      .executeTakeFirst();
    if (!artist)
      throw new MusicQualityPolicyError("Music quality artist is unavailable; review the target");
    return read(
      trx,
      { domain: "music", sourceId: artistSource(artist.identity_id) },
      { year: null },
      {}
    );
  });
}

export async function assertMusicQualityPolicy(
  db: Db,
  binding: MusicQualityTarget,
  saved: unknown
): Promise<void> {
  if (
    !object(saved) ||
    saved.version !== 1 ||
    !object(saved.overrides) ||
    typeof saved.revision !== "string" ||
    !/^[a-f0-9]{64}$/.test(saved.revision)
  )
    throw new MusicQualityPolicyError(
      "Music quality policy evidence is missing; review the transfer"
    );
  const current = await readMusicQualityPolicy(db, binding, saved.overrides);
  if (JSON.stringify(current) !== JSON.stringify(saved))
    throw new MusicQualityPolicyError(
      "Music quality policy changed; review before downloading or importing"
    );
}

import { customFormatSemanticKey } from "./mapping.js";
import { createHash } from "node:crypto";
import type { Db } from "@mediarr/database";
import {
  QUALITIES,
  lockCustomFormats,
  validateSizeLimit,
  validateQualityGroups,
  validateCustomFormatSpec,
  validateDesiredFormats,
} from "@mediarr/release-engine";

export interface ArrProfileReference {
  key: string;
  app: string;
  location: string;
  sourceId: number;
  fingerprint: string;
}
export interface ProfilePayload {
  name: string;
  allowed: string[];
  cutoff: string | null;
  minFormatScore: number;
  cutoffFormatScore: number | null;
  upgradesAllowed: boolean;
  formatScores: Record<string, number>;
  formatEvidence?: Record<string, unknown>;
  qualityGroups?: unknown;
  sizeLimits?: Record<string, unknown>;
  sourceProfile?: ArrProfileReference;
  targetProfile?: ArrProfileTarget;
  qualityBasis?: ArrProfileTarget;
  legacyScoreRepair?: { id: string; previousScores: string };
}
export interface ArrProfileTarget {
  id: string;
  name: string;
  revision: string;
  fingerprint: string;
  updatedAt: string;
}
export interface ArrProfileAssignment {
  source: ArrProfileReference;
  target: { id: string; revision: string };
}
export class ArrProfileAssignmentError extends Error {}

/** Convert only synchronous policy validation errors; database failures must propagate. */
function targetPolicyData<T>(read: () => T): T {
  try {
    return read();
  } catch {
    throw new ArrProfileAssignmentError("Selected target profile has invalid policy data");
  }
}

/** Caller holds lockCustomFormats in its transaction, as do Studio edit/archive writers. */
export async function readArrProfilePolicy(db: Db, id: string) {
  // New domain-specific fields must not invalidate an unchanged legacy video-policy witness.
  const row = await db
    .selectFrom("quality_profiles")
    .select([
      "id",
      "name",
      "items",
      "quality_groups",
      "cutoff",
      "upgrades_allowed",
      "min_format_score",
      "cutoff_format_score",
      "format_scores",
      "size_limits",
      "created_at",
      "updated_at",
    ])
    .where("id", "=", id)
    .executeTakeFirst();
  const archived = await db
    .selectFrom("app_settings")
    .selectAll()
    .where("key", "=", `policy.profile.archived:${id}`)
    .executeTakeFirst();
  if (!row || archived)
    throw new ArrProfileAssignmentError(
      "Selected target profile is missing or archived; review again"
    );
  const allowed: string[] = targetPolicyData(() => JSON.parse(row.items));
  if (
    !Array.isArray(allowed) ||
    !allowed.length ||
    new Set(allowed).size !== allowed.length ||
    allowed.some((q) => !(QUALITIES as readonly string[]).includes(q)) ||
    !row.cutoff ||
    !allowed.includes(row.cutoff) ||
    !Number.isFinite(Date.parse(row.updated_at)) ||
    !Number.isSafeInteger(row.min_format_score) ||
    (row.cutoff_format_score !== null && !Number.isSafeInteger(row.cutoff_format_score)) ||
    ![0, 1].includes(row.upgrades_allowed)
  )
    throw new ArrProfileAssignmentError("Selected target is not a valid native video profile");
  const scores: Record<string, number> = {};
  const formats: Record<string, unknown> = {};
  const storedScores: unknown = targetPolicyData(() => JSON.parse(row.format_scores));
  if (!storedScores || typeof storedScores !== "object" || Array.isArray(storedScores))
    throw new ArrProfileAssignmentError("Invalid target format scores");
  for (const [formatId, score] of Object.entries(storedScores)) {
    if (!Number.isSafeInteger(score))
      throw new ArrProfileAssignmentError("Invalid target format score");
    if (score === 0) continue;
    const format = await db
      .selectFrom("custom_formats")
      .selectAll()
      .where("id", "=", formatId)
      .executeTakeFirst();
    if (!format || Object.hasOwn(scores, format.name))
      throw new ArrProfileAssignmentError("Missing or ambiguous target format reference");
    const spec = targetPolicyData(() => validateCustomFormatSpec(JSON.parse(format.spec)));
    const domains = targetPolicyData(() =>
      format.media_domains ? JSON.parse(format.media_domains) : null
    );
    targetPolicyData(() =>
      validateDesiredFormats([{ name: format.name, spec, mediaDomains: domains }])
    );
    scores[format.name] = score as number;
    formats[format.name] = { semantic: customFormatSemanticKey(spec), domains };
  }
  const sizes: unknown = targetPolicyData(() => JSON.parse(row.size_limits));
  if (!sizes || typeof sizes !== "object" || Array.isArray(sizes))
    throw new ArrProfileAssignmentError("Invalid target size limits");
  const quality = {
    allowed,
    qualityGroups: targetPolicyData(() =>
      validateQualityGroups(row.quality_groups ? JSON.parse(row.quality_groups) : null)
    ),
    cutoff: row.cutoff,
    sizeLimits: sizes as Record<string, unknown>,
  };
  const fingerprint = targetPolicyData(() =>
    profileFingerprint({
      name: row.name,
      ...quality,
      minFormatScore: row.min_format_score,
      cutoffFormatScore: row.cutoff_format_score,
      upgradesAllowed: row.upgrades_allowed === 1,
      formatScores: scores,
      formatEvidence: formats,
    })
  );
  const revision = createHash("sha256")
    .update(JSON.stringify(canonical({ row, formats, archived: null })))
    .digest("hex");
  return {
    target: { id: row.id, name: row.name, updatedAt: row.updated_at, fingerprint, revision },
    quality,
  };
}
export async function readArrProfileTarget(db: Db, id: string): Promise<ArrProfileTarget> {
  return (await readArrProfilePolicy(db, id)).target;
}
export async function listArrProfileTargets(db: Db): Promise<ArrProfileTarget[]> {
  return db.transaction().execute(async (tx) => {
    await lockCustomFormats(tx);
    const rows = await tx
      .selectFrom("quality_profiles")
      .select("id")
      .orderBy("name")
      .orderBy("id")
      .execute();
    const targets: ArrProfileTarget[] = [];
    for (const row of rows) {
      try {
        targets.push(await readArrProfileTarget(tx, row.id));
      } catch (error) {
        if (!(error instanceof ArrProfileAssignmentError)) throw error;
      }
    }
    return targets;
  });
}
/** Mapped assignment never resolves by donor name or changes target policy. */
export async function resolveProfile(db: Db, p: ProfilePayload): Promise<string | null> {
  if (p.qualityBasis) {
    const { target, quality } = await readArrProfilePolicy(db, p.qualityBasis.id);
    if (
      p.targetProfile ||
      !p.sourceProfile ||
      JSON.stringify(canonical(target)) !== JSON.stringify(canonical(p.qualityBasis)) ||
      JSON.stringify(canonical(quality)) !==
        JSON.stringify(
          canonical({
            allowed: p.allowed,
            cutoff: p.cutoff,
            qualityGroups: p.qualityGroups,
            sizeLimits: p.sizeLimits,
          })
        )
    )
      throw new ArrProfileAssignmentError("Selected quality basis changed; review again");
    const id = await matchingProfile(db, p);
    if (id) await readArrProfileTarget(db, id);
    return id;
  }
  if (!p.targetProfile) return matchingProfile(db, p);
  const current = await readArrProfileTarget(db, p.targetProfile.id);
  if (JSON.stringify(current) !== JSON.stringify(p.targetProfile))
    throw new ArrProfileAssignmentError("Selected target profile changed; review again");
  return current.id;
}
export function heldArrProfileFingerprint(evidence: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonical({ heldQualityPolicy: evidence })))
    .digest("hex");
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, canonical(entry)])
    );
  return value;
}
export function profileFingerprint(p: ProfilePayload): string {
  const sizes = Object.fromEntries(
    Object.entries(p.sizeLimits ?? {}).map(([key, value]) => [key, validateSizeLimit(value)])
  );
  return createHash("sha256")
    .update(
      JSON.stringify(
        canonical({
          allowed: p.allowed,
          groups: validateQualityGroups(p.qualityGroups),
          cutoff: p.cutoff,
          min: p.minFormatScore,
          cutoffScore: p.cutoffFormatScore,
          upgrades: p.upgradesAllowed,
          scores: p.formatScores,
          formats: p.formatEvidence,
          sizes,
        })
      )
    )
    .digest("hex");
}
export async function matchingProfile(db: Db, p: ProfilePayload): Promise<string | null> {
  const rows = await db
    .selectFrom("quality_profiles")
    .selectAll()
    .where("name", "=", p.name)
    .execute();
  if (!rows.length) return null;
  if (rows.length !== 1) throw new Error(`Ambiguous quality profile ${p.name}`);
  const row = rows[0]!;
  const scores: Record<string, number> = {};
  const formats: Record<string, unknown> = {};
  for (const [id, score] of Object.entries(
    JSON.parse(row.format_scores) as Record<string, number>
  )) {
    if (score === 0) continue;
    const format = await db
      .selectFrom("custom_formats")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (!format) throw new Error(`Existing profile ${p.name} has missing format references`);
    scores[format.name] = score;
    formats[format.name] = {
      semantic: customFormatSemanticKey(JSON.parse(format.spec)),
      domains: format.media_domains ? JSON.parse(format.media_domains) : null,
    };
  }
  const existing: ProfilePayload = {
    name: row.name,
    allowed: JSON.parse(row.items),
    qualityGroups: row.quality_groups ? JSON.parse(row.quality_groups) : null,
    cutoff: row.cutoff,
    minFormatScore: row.min_format_score,
    cutoffFormatScore: row.cutoff_format_score,
    upgradesAllowed: row.upgrades_allowed === 1,
    formatScores: scores,
    ...(p.formatEvidence ? { formatEvidence: formats } : {}),
    sizeLimits: JSON.parse(row.size_limits),
  };
  if (profileFingerprint(existing) !== profileFingerprint(p))
    throw new Error(
      `Existing same-name quality profile ${p.name} differs from the reviewed policy; reconcile it before importing dependent media`
    );
  return row.id;
}

import { createHash } from "node:crypto";
import { z } from "zod";
import type { Db } from "@mediarr/database";
import { isAdultRef, isAdultClientCategory, isPrivateCorrelation } from "./adultScope.js";

const text = z.string().min(1).max(8192);
const bytes = z.number().int().nonnegative().safe();
const seedSchema = z.object({
  id: text, grab_id: text, min_ratio: z.number().finite().nonnegative().nullable(),
  min_seed_time_seconds: bytes.nullable(), pack_min_seed_time_seconds: bytes.nullable(),
  source: text, created_at: text, satisfied_at: text,
}).strict();
const sourceSchema = z.object({
  version: z.literal(1), privateScope: z.literal("adult").nullable(), torrentId: text, clientId: text,
  externalId: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i),
  grab: z.object({ id: text, status: z.literal("imported"), resourceRef: text, importPlanId: text }).strict(),
  importPlan: z.object({ id: text, status: z.literal("completed") }).strict(),
  seedContract: seedSchema,
  claims: z.array(z.object({ claimId: text, physicalFileId: text, path: text, claimedAt: text,
    deviceId: text, inode: text, sizeBytes: bytes }).strict()).min(1).max(10_000),
  content: z.array(z.object({ id: text, torrent_id: text, rel_path: text, abs_path: text,
    size_bytes: bytes, physical_file_id: text, missing: z.literal(0) }).strict()).min(1).max(10_000),
}).strict();

/** Private bounded dispatch proof. Invalid/missing historical evidence never grants authority. */
export function parseRetirementSourceEvidence(raw: string | null | undefined) {
  if (!raw || Buffer.byteLength(raw) > 2 * 1024 * 1024) return null;
  try {
    const parsed = sourceSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    const proof = parsed.data;
    if (proof.grab.importPlanId !== proof.importPlan.id || proof.seedContract.grab_id !== proof.grab.id ||
        ["migration-adoption", "migration-adoption-released"].includes(proof.seedContract.source) ||
        (proof.seedContract.min_ratio === null && proof.seedContract.min_seed_time_seconds === null &&
          proof.seedContract.pack_min_seed_time_seconds === null) ||
        proof.claims.length !== proof.content.length ||
        new Set(proof.claims.map(c => c.claimId)).size !== proof.claims.length ||
        new Set(proof.claims.map(c => `${c.physicalFileId}\u0000${c.path}`)).size !== proof.claims.length ||
        new Set(proof.content.map(c => c.id)).size !== proof.content.length) return null;
    for (const claim of proof.claims) {
      const matches = proof.content.filter(c => c.torrent_id === proof.torrentId &&
        c.abs_path === claim.path && c.physical_file_id === claim.physicalFileId && c.size_bytes === claim.sizeBytes);
      if (matches.length !== 1) return null;
    }
    return proof;
  } catch { return null; }
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Admission for one exact historical torrent claim; never an enum-based ownership inference. */
export async function retiredTorrentSource(db: Db, claimId: string) {
  const claim = await db.selectFrom("ownership_claims").selectAll().where("id", "=", claimId)
    .where("owner_kind", "=", "torrent").where("active", "=", 0).executeTakeFirst();
  if (!claim?.removed_at) return null;
  const [retirement, torrent, physical] = await Promise.all([
    db.selectFrom("torrent_retirements").selectAll().where("torrent_id", "=", claim.owner_ref)
      .where("status", "=", "retired").where("is_current", "=", 1).executeTakeFirst(),
    db.selectFrom("owned_torrents").selectAll().where("id", "=", claim.owner_ref).executeTakeFirst(),
    db.selectFrom("physical_files").selectAll().where("id", "=", claim.physical_file_id).executeTakeFirst(),
  ]);
  if (!retirement || !torrent || !physical || torrent.state !== "removed") return null;
  const proof = parseRetirementSourceEvidence(retirement.evidence_json);
  if (!proof || proof.torrentId !== torrent.id || proof.clientId !== torrent.client_id ||
      proof.externalId !== torrent.hash || retirement.client_id !== torrent.client_id ||
      retirement.external_id !== torrent.hash || retirement.grab_id !== proof.grab.id) return null;
  const historical = proof.claims.find(c => c.claimId === claim.id);
  if (!historical || historical.path !== claim.path || historical.physicalFileId !== physical.id ||
      historical.claimedAt !== claim.created_at || historical.deviceId !== physical.device_id ||
      historical.inode !== physical.inode || historical.sizeBytes !== Number(physical.size_bytes)) return null;
  const [grab, plan, seed] = await Promise.all([
    db.selectFrom("grabs").selectAll().where("id", "=", proof.grab.id).executeTakeFirst(),
    db.selectFrom("import_plans").select(["id", "status"]).where("id", "=", proof.importPlan.id).executeTakeFirst(),
    db.selectFrom("seed_contracts").selectAll().where("id", "=", proof.seedContract.id).executeTakeFirst(),
  ]);
  if (!grab || grab.status !== "imported" || grab.resource_ref !== proof.grab.resourceRef ||
      grab.import_plan_id !== proof.importPlan.id || grab.download_client_id !== torrent.client_id ||
      grab.external_client_job_id !== torrent.hash || plan?.status !== "completed" || !seed) return null;
  const parsedSeed = seedSchema.safeParse(seed);
  if (!parsedSeed.success || hash(parsedSeed.data) !== hash(proof.seedContract)) return null;
  const content = await db.selectFrom("torrent_content").selectAll().where("torrent_id", "=", torrent.id)
    .where("physical_file_id", "=", physical.id).where("abs_path", "=", claim.path).execute();
  const historicalContent = proof.content.find(c => c.abs_path === claim.path && c.physical_file_id === physical.id)!;
  const parsedContent = sourceSchema.shape.content.element.safeParse(content[0]);
  if (content.length !== 1 || !parsedContent.success || hash(parsedContent.data) !== hash(historicalContent)) return null;
  const adult = proof.privateScope === "adult" || isAdultRef(grab.resource_ref) || isAdultRef(torrent.mediarr_ref) ||
    isAdultClientCategory(torrent.category) || await isPrivateCorrelation(db, grab.correlation_id);
  return { torrentId: torrent.id, domain: adult ? "adult" : null,
    authorityHash: hash({ retirementId: retirement.id, evidence: proof, claim, seed: parsedSeed.data,
      plan, grab: proof.grab, currentContent: content[0], adult }) };
}

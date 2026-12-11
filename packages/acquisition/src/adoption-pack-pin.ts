import { createHash } from "node:crypto";
import type { Db } from "@mediarr/database";

/**
 * Ledger #219 — the reviewed episode pin of an adopted season or multi-season pack.
 *
 * Adoption registers ownership of a donor pack only after the operator (or the batch proposal)
 * reviewed exactly which monitored episodes the pack covers. That list is written once, in the
 * same transaction as the grab, as a `migration_reports` row (`mode = adoption-pack-pin`,
 * `source_location = grab:<grabId>`). Import of an adopted pack is refused unless this pin is
 * present and self-consistent; every parsed episode must be inside it.
 */
export const ADOPTION_PACK_PIN_MODE = "adoption-pack-pin";
const sha256 = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export interface AdoptionPackPinPlan {
  grabId: string;
  resourceRef: string;
  slotKey: string;
  episodeRefs: string[];
  digest: string;
}

export function adoptionPackPinDigest(
  resourceRef: string,
  slotKey: string,
  episodeRefs: readonly string[]
): string {
  return sha256({
    scope: "download-adoption-pack-pin",
    resourceRef,
    slotKey,
    episodeRefs: [...episodeRefs].sort(),
  });
}

export function adoptionPackPinPlan(
  grabId: string,
  resourceRef: string,
  slotKey: string,
  episodeRefs: readonly string[]
): { plan: AdoptionPackPinPlan; planHash: string } {
  const sorted = [...episodeRefs].sort();
  const plan = {
    grabId,
    resourceRef,
    slotKey,
    episodeRefs: sorted,
    digest: adoptionPackPinDigest(resourceRef, slotKey, sorted),
  };
  return { plan, planHash: sha256(plan) };
}

/** The verified reviewed episode refs of an adopted pack grab, or null when absent/inconsistent. */
export async function readAdoptionPackPin(
  db: Db,
  grab: { id: string; resource_ref: string | null; representation_slot_key: string | null }
): Promise<string[] | null> {
  const rows = await db
    .selectFrom("migration_reports")
    .select(["plan", "plan_hash"])
    .where("mode", "=", ADOPTION_PACK_PIN_MODE)
    .where("source_location", "=", `grab:${grab.id}`)
    .limit(2)
    .execute();
  if (rows.length !== 1) return null;
  try {
    const plan = JSON.parse(rows[0]!.plan) as AdoptionPackPinPlan;
    if (
      !plan ||
      plan.grabId !== grab.id ||
      plan.resourceRef !== grab.resource_ref ||
      plan.slotKey !== grab.representation_slot_key ||
      !Array.isArray(plan.episodeRefs) ||
      plan.episodeRefs.length === 0 ||
      plan.episodeRefs.some((ref) => typeof ref !== "string" || !ref.startsWith("episode:")) ||
      rows[0]!.plan_hash !== sha256(plan) ||
      plan.digest !== adoptionPackPinDigest(plan.resourceRef, plan.slotKey, plan.episodeRefs)
    )
      return null;
    return [...plan.episodeRefs];
  } catch {
    return null;
  }
}

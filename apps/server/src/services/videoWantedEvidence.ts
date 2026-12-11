import path from "node:path";
import { seriesSlotFallback, type AcquisitionExclusionRepository, type RepresentationProfileRepository, type readEpisodeSlotMonitoring, type readEpisodeSlotSeasonGates } from "@mediarr/domain";
import type { Db } from "@mediarr/database";
import { classifyQuality, parseRelease, qualityRank, scoreFormats, type DecisionPolicy } from "@mediarr/release-engine";
import { loadPolicyById } from "./policy.js";

export interface VideoFileEvidence { item_id: string; representation_id: string | null; path: string; import_quality: string | null; size_bytes: number }
export interface VideoRepresentationEvidence { item_id: string; id: string; slot_key: string; monitored: number; quality_profile_id: string | null }
export interface VideoEvidenceContext {
  profiles: RepresentationProfileRepository;
  profileCache: Map<string, Awaited<ReturnType<RepresentationProfileRepository["resolveForItem"]>>>;
  policyCache: Map<string, DecisionPolicy>;
  reps: VideoRepresentationEvidence[];
  files: VideoFileEvidence[];
  seasonGates: Awaited<ReturnType<typeof readEpisodeSlotSeasonGates>>;
  monitorIntents: Awaited<ReturnType<typeof readEpisodeSlotMonitoring>>;
  acquisitionBlocks: Awaited<ReturnType<AcquisitionExclusionRepository["matcher"]>>;
  limitations: Set<string>;
  upgradeProtectedItems?: ReadonlySet<string>;
}
/** Shared Wanted evaluation. Only registered file evidence is considered; no storage scan. */
export async function evaluateVideoWantedEvidence(db: Db, row: {id:string; domain:"movie"|"series"; profile_id:string|null}, resourceRef:string, state:"missing"|"cutoff", context:VideoEvidenceContext) {
  const { profiles, profileCache, policyCache, reps, files, seasonGates, monitorIntents, acquisitionBlocks, limitations } = context;
  const result = { reasons: [] as string[], upgrades: [] as {slot:string;current:string;target:string;currentScore?:number;targetScore?:number|null}[], unknown:false, excludedCount:0, positiveEvidence: [] as {slot:string;currentQuality:string;targetQuality:string;reason:"quality_cutoff"|"format_score";currentScore:number|null;targetScore:number|null}[] };
  const { reasons, upgrades } = result;
  const unknown = () => { result.unknown = true; };
  const profileKey = `${row.domain}:${row.profile_id ?? "default"}`;
  if (!profileCache.has(profileKey)) {
    const profile = row.profile_id
      ? await profiles.get(row.profile_id)
      : await profiles.defaultFor(row.domain);
    profileCache.set(profileKey, profile ?? null);
  }
  const profile = profileCache.get(profileKey);
  if (row.profile_id && !profile) {
    unknown();
    limitations.add(
      "An assigned representation profile is missing; affected items could not be evaluated."
    );
    return result;
  }
  const itemReps = reps.filter((r) => r.item_id === row.id);
  const itemFiles = files.filter((f) => f.item_id === row.id);
  const slots = profile?.slots.length
    ? profile.slots
    : [{ key: "default", required: true, qualityProfileId: null }];
  for (const slot of slots) {
    const slotBlock = acquisitionBlocks.match({
      domain: row.domain,
      resourceRef,
      representationSlot: slot.key,
    });
    if (slotBlock?.scopeType === "representation") {
      result.excludedCount++;
      continue;
    }
    const matching = itemReps.filter((r) => r.slot_key === slot.key);
    if (!seriesSlotFallback(seasonGates, row.id, slot.key, true)) continue;
    const active = matching.filter((r) => r.monitored === 1);
    if (
      matching.length
        ? active.length === 0
        : !seriesSlotFallback(monitorIntents, row.id, slot.key, slot.required)
    )
      continue;
    const ids = new Set(active.map((r) => r.id));
    const current = itemFiles.filter((f) =>
      f.representation_id !== null
        ? ids.has(f.representation_id)
        : itemReps.length === 0 && slot.key === "default"
    );
    if (!current.length) {
      if (state === "missing") reasons.push(`${slot.key}: no present file`);
      continue;
    }
    if (state !== "cutoff") continue;
    if (context.upgradeProtectedItems?.has(`${row.domain}:${row.id}`)) continue;
    const assignments = new Set(
      active.map((r) => r.quality_profile_id ?? slot.qualityProfileId ?? "default")
    );
    if (!assignments.size) assignments.add(slot.qualityProfileId ?? "default");
    for (const assignment of assignments) {
      try {
        if (!policyCache.has(assignment))
          policyCache.set(
            assignment,
            await loadPolicyById(db, assignment === "default" ? null : assignment)
          );
        const policy = policyCache.get(assignment)!;
        if (!policy.upgradesAllowed) continue;
        // An unknown target is not a met quality cutoff or a custom-format upgrade goal.
        const targetRank = qualityRank(policy.cutoff, policy.qualityGroups);
        if (targetRank < 0) {
          unknown();
          limitations.add("Some assigned quality policies have an unknown cutoff goal; those evaluations are omitted.");
          continue;
        }
        const assignedReps = new Set(
          active
            .filter(
              (r) => (r.quality_profile_id ?? slot.qualityProfileId ?? "default") === assignment
            )
            .map((r) => r.id)
        );
        const assignedFiles = current.filter(
          (f) => f.representation_id === null || assignedReps.has(f.representation_id)
        );
        const evidence = assignedFiles.map((f) => {
          const title = path.basename(f.path.replace(/\\/g, "/"));
          const parsed = parseRelease(title);
          const quality =
            (f.import_quality as Parameters<typeof qualityRank>[0] | null) ??
            classifyQuality(parsed.quality);
          const rank = qualityRank(quality, policy.qualityGroups);
          const score = scoreFormats(
            policy.formats,
            policy.formatScores,
            parsed,
            title,
            f.size_bytes,
            row.domain
          );
          return { rank, score, quality };
        });
        if (evidence.some((e) => e.rank < 0 || e.score.invalidFormats.length)) {
          unknown();
          limitations.add(
            "Some current files have unknown quality or invalid custom-format policy; those cutoff evaluations are omitted."
          );
          continue;
        }
        const best = [...evidence].sort(
          (a, b) => b.rank - a.rank || b.score.totalScore - a.score.totalScore
        )[0];
        if (!best) continue;
        if (best.rank < targetRank) {
          reasons.push(`${slot.key}: below ${policy.cutoff}`);
          // FS122: the current file's custom-format score beside the profile's score cutoff
          upgrades.push({ slot: slot.key, current: String(best.quality), target: policy.cutoff, currentScore: best.score.totalScore, targetScore: policy.cutoffFormatScore });
          result.positiveEvidence.push({slot:slot.key,currentQuality:String(best.quality),targetQuality:policy.cutoff,reason:"quality_cutoff",currentScore:null,targetScore:null});
        }
        else if (
          policy.cutoffFormatScore !== null &&
          best.score.totalScore < policy.cutoffFormatScore
        ) {
          reasons.push(
            `${slot.key}: custom-format score ${best.score.totalScore} / ${policy.cutoffFormatScore}`
          );
          result.positiveEvidence.push({slot:slot.key,currentQuality:String(best.quality),targetQuality:policy.cutoff,reason:"format_score",currentScore:best.score.totalScore,targetScore:policy.cutoffFormatScore});
        }
      } catch {
        unknown();
        limitations.add(
          "Some assigned quality policies could not be evaluated. Check quality profile settings."
        );
      }
    }
  }

  return result;
}

import {
  AudiobookQualityPolicySchema,
  audioRenditionCodecClaim,
  AUDIO_CODEC_NAMES,
  audioCodecQualityTier,
  RELEASE_RESTRICTION_TITLE_LIMIT,
} from "@mediarr/contracts";
import type { DomainMatcher, DomainPolicyEvaluation } from "./decision.js";

const knownCodecs = new Set(AUDIO_CODEC_NAMES);

/** Identity comes from the domain consumer; title tokens are claims, never stream observations. */
export function createAudiobookDomainMatcher(
  matchIdentity: DomainMatcher["matchIdentity"]
): DomainMatcher {
  return {
    nonVideo: true,
    matchIdentity: (...args) =>
      typeof matchIdentity === "function"
        ? matchIdentity(...args)
        : { ok: false, reason: "Audiobook identity matcher is unavailable" },
    evaluateDomainPolicy(group, target, policy): DomainPolicyEvaluation {
      const rejections: string[] = [];
      const result: DomainPolicyEvaluation = {
        domain: "audiobook",
        rejections,
        qualityRank: 0,
        revisionRank: 0,
        sizeEvaluation: { rejections: [], preference: 0 },
      };
      if (target.domain !== "audiobook") {
        rejections.push("Audiobook policy requires an Audiobook target");
        return result;
      }
      const parsed = AudiobookQualityPolicySchema.safeParse(policy.audioPolicy);
      if (!parsed.success) {
        rejections.push("Audiobook audio policy is missing or invalid");
        return result;
      }
      const goal = parsed.data;
      if (
        typeof group.title !== "string" ||
        Buffer.byteLength(group.title, "utf8") > RELEASE_RESTRICTION_TITLE_LIMIT
      ) {
        rejections.push("Audiobook release title exceeds the claim evidence bound");
        return result;
      }
      const tokens = group.title.toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u);
      if (goal.container === "m4b" && (!tokens.includes("m4b") || tokens.includes("m4a")))
        rejections.push(
          tokens.includes("m4a")
            ? "Audiobook container claim does not match the M4B convention"
            : "Audiobook M4B container claim is unknown; review is required"
        );
      const pcmClaims = [
        ...group.title
          .toLowerCase()
          .matchAll(/(?<![\p{L}\p{M}\p{N}])pcm_[a-z0-9_]+(?![\p{L}\p{M}\p{N}_])/gu),
      ].map((match) => match[0].replace(/_+$/, ""));
      const codecs = [
        ...new Set([...tokens, ...pcmClaims].filter((token) => knownCodecs.has(token))),
      ].sort();
      const unknownClaims = [
        ...new Set([
          ...tokens.filter((token) => token === "wv" || token === "wavpack"),
          ...pcmClaims.filter((codec) => audioCodecQualityTier(codec) === "unknown"),
        ]),
      ].sort();
      const claimed = [...codecs, ...unknownClaims.map(() => null)];
      const claim = audioRenditionCodecClaim(goal.target, claimed.length ? claimed : [null]);
      result.evidence = {
        audioRendition: {
          ...claim,
          codecs,
          ...(unknownClaims.length ? { unknownClaims } : {}),
          target: goal.target,
        },
      };
      if (claim.status !== "matches")
        rejections.push(
          claim.status === "unknown"
            ? "Audiobook codec claim is unknown; review is required"
            : "Audiobook codec claim does not match the exact audio target"
        );
      else result.qualityRank = 1;
      // OM050: "abridged" and "unabridged" are distinct word tokens, so an unabridged claim never
      // matches here. Abridgement words in other languages are deliberately not guessed.
      const abridgedClaim = tokens.includes("abridged");
      if (goal.unabridgedOnly === true && abridgedClaim && !tokens.includes("unabridged"))
        rejections.push(
          "Release is marked abridged; the profile accepts only unabridged audiobooks"
        );
      if (abridgedClaim || tokens.includes("unabridged"))
        result.evidence = {
          ...result.evidence,
          abridgement: tokens.includes("unabridged") ? "unabridged" : "abridged",
        };
      if (goal.sizeBytes) {
        const size = group.sizeBytes;
        result.sizeEvaluation.evidence = { unit: "bytes", limits: goal.sizeBytes, sizeBytes: size };
        if (size == null || !Number.isSafeInteger(size) || size < 0)
          result.sizeEvaluation.rejections.push(
            "Audiobook release size is unknown or invalid for byte bounds"
          );
        else {
          if (goal.sizeBytes.min !== undefined && size < goal.sizeBytes.min)
            result.sizeEvaluation.rejections.push(
              `Audiobook size ${size} bytes below minimum ${goal.sizeBytes.min}`
            );
          if (goal.sizeBytes.max !== undefined && size > goal.sizeBytes.max)
            result.sizeEvaluation.rejections.push(
              `Audiobook size ${size} bytes above maximum ${goal.sizeBytes.max}`
            );
        }
      }
      return result;
    },
  };
}

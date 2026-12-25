import { createHash, randomUUID } from "node:crypto";
import { evaluateSizeLimit, type SizeLimit, type DurationFacts } from "./size-policy.js";
import type { Db } from "@mediarr/database";
import type { ComicArchivePolicy } from "./comic-archive-policy.js";
import type {
  AudiobookQualityPolicy,
  ReleaseRestrictionContext,
  ReleaseRestrictionEvidence,
} from "@mediarr/contracts";
import {
  evaluateReleaseRestrictions,
  type ReleaseRestrictionSnapshot,
} from "./release-restrictions.js";
import { ReleaseRestrictionRepository } from "./release-restriction-repository.js";
import {
  delayScopeDomains,
  isScopedDelayProfile,
  parseDelayScopeColumn,
  parseTagProfileRules,
  tagsFromProfileRules,
  TAG_PROFILE_RULES_SETTING,
  resolveDelayProfile,
  type DelayScopeMatch,
} from "./delay-scope.js";
import { releaseProtocol, type ReleaseGroup, type ReleaseProtocol } from "@mediarr/indexers";
import { parseRelease, type ParsedRelease } from "./parser.js";
import {
  isRevisionNonRegression,
  isStrictRevisionUpgrade,
  releaseRevision,
  type ReleaseRevision,
} from "./revision.js";
import {
  classifyQuality,
  qualityRank,
  validateQualityGroups,
  type QualityName,
  type QualityGroups,
} from "./qualities.js";
import { scoreFormats, type CustomFormatSpec } from "./formats.js";
import { familyAudioPreference, familyAudioSpec, FAMILY_AUDIO_FORMAT_ID, FAMILY_AUDIO_FORMAT_NAME } from "./family-audio.js";
import { executableTitleExtension } from "./executable-title.js";

export interface DecisionExplanationContext {
  /** Durable realised representation UUID when the decision is scoped to one. */
  representationId: string | null;
  /** Canonical slot identity (e.g. 1080p, 2160p, flac), independent of mutable client tags. */
  representationSlotKey: string | null;
}

export interface DecisionTarget {
  /** what the candidates must satisfy */
  resourceRef: string;
  domain: "movie" | "series" | "anime" | "music" | "book" | "audiobook" | "comic" | "adult" | "other";
  title: string;
  aliases?: string[];
  durationFacts?: DurationFacts;
  year?: number;
  season?: number;
  episode?: number;
  /** anime: the episode's absolute number (releases may use absolute-only numbering) */
  absoluteEpisode?: number;
  /** Reviewed provider numbering; an alternate order cannot borrow aired/date/scene bypasses. */
  episodeOrderMode?: "aired" | "dvd" | "absolute";
  episodeOrderRevision?: string;
  /** scene numbering (TheXEM) when it differs from TVDB: a release may be numbered either way */
  sceneSeason?: number;
  sceneEpisode?: number;
  sceneAbsolute?: number;
  /**
   * Another episode of the series carries this episode's TVDB number as its scene number: a release
   * matching only by TVDB numbering may mean that other episode, so it is not accepted automatically.
   */
  sceneNumberingConflict?: boolean;
  /** daily shows: the episode's air date (YYYY-MM-DD) */
  airDate?: string;
  /** current state for upgrade decisions */
  currentQuality?: QualityName;
  /** Current exact occupied-target intent; independent of recorded quality knowledge. */
  upgradeProtected?: boolean;
  /** One entry per current file at the best installed quality; null means unknown provenance. */
  currentRevisions?: (ReleaseRevision | null)[];
  /** Unknown scores are not assumed to be zero for destructive upgrade decisions. */
  currentFormatScore?: number;
  /** Operator-facing context only; never participates in candidate scoring. */
  explanationContext?: DecisionExplanationContext;
}

/**
 * Domain-agnostic identity matching hook. Non-video domains (comics, books, music) supply their
 * OWN identity semantics (e.g. comic series + raw issue identifier, or pack coverage) instead of
 * the built-in title/season/episode logic, and mark themselves as document/non-video so the video
 * quality ladder (Unknown/allowed/upgrade/cutoff) is bypassed. When no matcher is given the engine
 * behaves EXACTLY as before — this keeps the Release Intelligence shared across every domain rather
 * than forking a parallel engine per domain (see ADR 0007).
 */
export interface DomainMatcher {
  /** replaces the built-in identity check; `evidence` is surfaced on the candidate (e.g. pack coverage) */
  matchIdentity(
    parsed: ParsedRelease,
    rawTitle: string,
    target: DecisionTarget
  ): { ok: boolean; reason?: string; evidence?: Record<string, unknown> };
  /** documents/audio have no video quality ladder — skip quality gating (format score/size/seeders still apply) */
  nonVideo?: boolean;
  /**
   * Domain reading of a release's video quality (adult: a bare resolution is WEB-DL). Only the
   * quality name changes; the allowed/cutoff/upgrade/revision/size ladder stays the shared one.
   */
  qualityOf?(parsed: ParsedRelease, rawTitle: string): QualityName;
  /** Replaces video rank, revision and size semantics, not the shared admission checks. */
  evaluateDomainPolicy?(
    group: ReleaseGroup,
    target: DecisionTarget,
    policy: DecisionPolicy
  ): DomainPolicyEvaluation;
}

export interface DomainPolicyEvaluation {
  domain: DecisionTarget["domain"];
  rejections: string[];
  qualityRank: number;
  revisionRank: number;
  sizeEvaluation: ReturnType<typeof evaluateSizeLimit>;
  evidence?: Record<string, unknown>;
}

/**
 * Radarr/Sonarr "Propers and Repacks": prefer them and upgrade to them (the default), prefer them
 * but never replace a file only for a newer revision, or ignore the revision entirely (left to
 * custom format scores).
 */
export type RevisionPreference = "preferAndUpgrade" | "doNotUpgrade" | "doNotPrefer";
export const REVISION_PREFERENCES: readonly RevisionPreference[] = ["preferAndUpgrade", "doNotUpgrade", "doNotPrefer"];

export interface DecisionPolicy {
  /**
   * Per domain, from the operator setting; absent (and absent domains) mean "preferAndUpgrade", so
   * policies without the setting keep the legacy serialization.
   */
  revisionPreference?: Partial<Record<DecisionTarget["domain"], RevisionPreference>>;
  /** Only Audiobook loaders supply this property; legacy policy serialization stays unchanged. */
  audioPolicy?: AudiobookQualityPolicy | null;
  comicPolicy?: ComicArchivePolicy | null;
  /** Prepared current indexed-release rules; persisted decisions always hydrate this afresh. */
  releaseRestrictions?: { rules: ReleaseRestrictionSnapshot[]; context: ReleaseRestrictionContext };
  profileId: string;
  allowedQualities: QualityName[];
  qualityGroups?: QualityGroups | null;
  cutoff: QualityName;
  upgradesAllowed: boolean;
  minFormatScore: number;
  cutoffFormatScore: number | null;
  formatScores: Record<string, number>;
  sizeLimits: Record<string, SizeLimit>;
  minimumSeeders: number;
  /** Per-indexer minimum seeders (indexer id → minimum); replaces minimumSeeders for that indexer's sources. */
  indexerMinimumSeeders?: Record<string, number>;
  delay: {
    preferredProtocol: "torrent" | "usenet" | "either";
    torrentDelayMinutes: number;
    usenetDelayMinutes: number;
    bypassAboveFormatScore: number | null;
    /** Radarr/Sonarr "Bypass if Highest Quality"; absent = off (legacy serialization unchanged). */
    bypassIfHighestQuality?: true;
  };
  /**
   * ST040: which delay profile supplied `delay` and why. Present only when at least one delay
   * profile is scoped to domains or tags; unscoped installs keep the legacy serialization.
   */
  delayScope?: {
    profileId: string;
    profileName: string;
    matchedBy: DelayScopeMatch;
    domains: string[];
    tagIds: number[];
    /** true when the item's tags could not be read; tag-scoped profiles were then not matched */
    tagsUnavailable?: boolean;
  };
  formats: { id: string; name: string; spec: CustomFormatSpec; mediaDomains?: string[] | null }[];
  /**
   * ST041: an operator ended this item's delay hold ("Grab now"). Only the durable delayed-intent
   * resume sets it, for one search; it is recorded in the decision snapshot as evidence. Absent on
   * every other path, so legacy policy serialization is unchanged.
   */
  delayHoldEndedByOperator?: true;
}

function domainPolicyEvaluation(
  matcher: DomainMatcher,
  group: ReleaseGroup,
  target: DecisionTarget,
  policy: DecisionPolicy
): DomainPolicyEvaluation {
  try {
    if (matcher.nonVideo !== true || typeof matcher.evaluateDomainPolicy !== "function")
      throw new Error("invalid hook");
    const result = matcher.evaluateDomainPolicy(group, target, policy);
    const reasons = (value: unknown): value is string[] =>
      Array.isArray(value) &&
      value.length <= 64 &&
      value.every(
        (reason) => typeof reason === "string" && reason.length > 0 && reason.length <= 2048
      );
    const record = (value: unknown) =>
      value === undefined || (value !== null && typeof value === "object" && !Array.isArray(value));
    if (
      !result ||
      result.domain !== target.domain ||
      !reasons(result.rejections) ||
      !Number.isSafeInteger(result.qualityRank) ||
      !Number.isSafeInteger(result.revisionRank) ||
      !result.sizeEvaluation ||
      !reasons(result.sizeEvaluation.rejections) ||
      !Number.isFinite(result.sizeEvaluation.preference) ||
      !record(result.evidence) ||
      !record(result.sizeEvaluation.evidence)
    )
      throw new Error("invalid hook result");
    return result;
  } catch {
    return {
      domain: target.domain,
      rejections: ["Domain policy configuration is invalid"],
      qualityRank: 0,
      revisionRank: 0,
      sizeEvaluation: { rejections: [], preference: 0 },
    };
  }
}

export interface CandidateEvaluation {
  restrictionEvidence?: ReleaseRestrictionEvidence[];
  restrictionPreferenceScore?: number;
  /** Stable server-issued identity for this deduplicated release group. */
  groupKey: string;
  title: string;
  indexers: string[];
  sizeBytes: number | null;
  seeders: number | null;
  protocol: ReleaseProtocol;
  parsed: ParsedRelease;
  quality: QualityName;
  formatScore: number;
  matchedFormats: { id: string; name: string; score: number }[];
  rejections: string[];
  /** pending = acceptable but the delay-profile window has not elapsed */
  pending: boolean;
  /** Exact release-age deadline, using the same selected source as pending evaluation. */
  pendingUntil?: string;
  accepted: boolean;
  /** lexicographic score tuple, larger wins */
  scoreTuple: number[];
  /**
   * Desired representation this evaluation explains. Present only for representation-scoped
   * decisions so legacy unscoped snapshot JSON remains shape-compatible.
   */
  explanationContext?: DecisionExplanationContext;
  /** Safe source evidence; deliberately excludes fetch/download URLs, GUIDs and hashes. */
  provenance: {
    indexerId: string;
    indexerName: string;
    publishDate: string | null;
    seeders: number | null;
    leechers: number | null;
    categories: number[];
    flags: string[];
    protocol: ReleaseProtocol;
  }[];
  /** domain-matcher evidence for the Decision Inspector (e.g. pack coverage) */
  evidence?: Record<string, unknown>;
}

export interface Decision {
  snapshotId: string;
  winner: CandidateEvaluation | null;
  candidates: CandidateEvaluation[];
  configFingerprint: string;
  explanationContext: DecisionExplanationContext;
  policyVersion: string;
  ranking: DecisionRanking;
}

/** Score-tuple positions in comparison order; optional positions appear only when evaluated. */
export type DecisionScoreLabel =
  | "quality"
  | "formatScore"
  | "restrictionPreference"
  | "revision"
  | "protocolPreference"
  | "sizePreference"
  | "seeders";

/** Why the winner beat the next accepted candidate, persisted with the snapshot. */
export interface DecisionRanking {
  version: 1;
  selection: "automatic" | "manual" | "none";
  winnerGroupKey: string | null;
  acceptedCount: number;
  rejectedCount: number;
  pendingCount: number;
  secondChoice: {
    groupKey: string;
    title: string;
    /** First score position where the winner was strictly better; null on an exact tie. */
    decidedBy: DecisionScoreLabel | null;
    winnerScore: number | null;
    secondScore: number | null;
  } | null;
  representation: DecisionExplanationContext;
}

/**
 * Replay keeps only what evaluation reads. Download/magnet URLs and GUIDs often embed indexer API
 * keys and are never needed to re-score a decision, so they are not retained.
 */
export function replaySafeGroups(groups: ReleaseGroup[]): ReleaseGroup[] {
  return groups.map((group) => ({
    key: group.key,
    title: group.title,
    sizeBytes: group.sizeBytes,
    bestSeeders: group.bestSeeders,
    infohash: null,
    sources: group.sources.map((source) => ({
      ...(source.protocol ? { protocol: source.protocol } : {}),
      indexerId: source.indexerId,
      indexerName: source.indexerName,
      title: source.title,
      guid: "",
      downloadUrl: null,
      magnetUrl: null,
      infohash: null,
      sizeBytes: source.sizeBytes,
      publishDate: source.publishDate,
      seeders: source.seeders,
      leechers: source.leechers,
      categories: [...source.categories],
      flags: [...source.flags],
      ...(source.attributes ? { attributes: source.attributes } : {}),
    })),
  }));
}

/** Bounded serialized replay input; larger inputs are not retained rather than truncated. */
export const DECISION_REPLAY_INPUT_LIMIT_BYTES = 1_048_576;

export function decisionScoreLabels(candidate: CandidateEvaluation): DecisionScoreLabel[] {
  const length = candidate.scoreTuple.length;
  const restrictions = candidate.restrictionPreferenceScore !== undefined;
  const size = length === 7 || (length === 6 && !restrictions);
  return [
    "quality",
    "formatScore",
    ...(restrictions ? (["restrictionPreference"] as const) : []),
    "revision",
    "protocolPreference",
    ...(size ? (["sizePreference"] as const) : []),
    "seeders",
  ];
}

export function decisionRanking(
  candidates: CandidateEvaluation[],
  winner: CandidateEvaluation | null,
  manual: boolean,
  representation: DecisionExplanationContext
): DecisionRanking {
  const accepted = candidates.filter((candidate) => candidate.accepted);
  const second = winner ? (accepted.find((candidate) => candidate !== winner) ?? null) : null;
  let secondChoice: DecisionRanking["secondChoice"] = null;
  if (winner && second) {
    const labels = decisionScoreLabels(winner);
    const index = winner.scoreTuple.findIndex(
      (value, position) => value !== (second.scoreTuple[position] ?? 0)
    );
    const winnerScore = index >= 0 ? (winner.scoreTuple[index] ?? 0) : null;
    const secondScore = index >= 0 ? (second.scoreTuple[index] ?? 0) : null;
    secondChoice = {
      groupKey: second.groupKey,
      title: second.title,
      // A manual pick can rank below the runner-up; only a strict win names a deciding position.
      decidedBy:
        winnerScore !== null && secondScore !== null && winnerScore > secondScore
          ? (labels[index] ?? null)
          : null,
      winnerScore,
      secondScore,
    };
  }
  return {
    version: 1,
    selection: winner ? (manual ? "manual" : "automatic") : "none",
    winnerGroupKey: winner?.groupKey ?? null,
    acceptedCount: accepted.length,
    rejectedCount: candidates.filter((candidate) => candidate.rejections.length > 0).length,
    pendingCount: candidates.filter((candidate) => candidate.pending).length,
    secondChoice,
    representation,
  };
}

function titlesMatch(candidateTitle: string, target: DecisionTarget): boolean {
  // Scene names drop accents and apostrophes and spell "&" as "and": "Amelie", "Oceans Eleven",
  // "Fast and Furious" are the same titles as "Amélie", "Ocean's Eleven", "Fast & Furious".
  const normalize = (s: string): string =>
    s
      .normalize("NFKD")
      .replace(/\p{M}+/gu, "")
      .toLowerCase()
      .replace(/['’‘`]/g, "")
      .replace(/&/g, " and ")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  // A longer name is the same title only when the rest is a year or a country tag
  // ("House" is not "House of the Dragon"; "The Office US" is "The Office").
  const sameWithSuffix = (longer: string, shorter: string): boolean =>
    longer.startsWith(shorter + " ") && /^(?:(?:19|20)\d{2}|us|uk|au|nz|ca|nl|be|de|fr)$/.test(longer.slice(shorter.length + 1));
  const parsed = normalize(candidateTitle);
  if (!parsed) return false;
  return [target.title, ...(target.aliases ?? [])].some((t) => {
    const wanted = normalize(t);
    if (!wanted) return false;
    return parsed === wanted || sameWithSuffix(parsed, wanted) || sameWithSuffix(wanted, parsed);
  });
}

/**
 * The release decision pipeline: parse → identity validation → quality classification →
 * custom-format scoring → policy checks → rank → persisted DecisionSnapshot. Every rejection is
 * a stable, human-readable reason string; the snapshot reproduces the decision after configs
 * change (config fingerprint captures profile+formats+delay at decision time).
 */
export class DecisionEngine {
  constructor(private readonly db: Db) {}

  evaluate(
    groups: ReleaseGroup[],
    target: DecisionTarget,
    policy: DecisionPolicy,
    matcher?: DomainMatcher,
    /** Delay/pending evaluation instant; historical replay passes the original decision time. */
    asOfMs: number = Date.now()
  ): CandidateEvaluation[] {
    const explanationContext = target.explanationContext;
    const hasDomainPolicy = matcher?.evaluateDomainPolicy !== undefined;
    const configuredRevision = policy.revisionPreference?.[target.domain];
    const revisionPreference: RevisionPreference =
      configuredRevision && REVISION_PREFERENCES.includes(configuredRevision) ? configuredRevision : "preferAndUpgrade";
    const qualityGroups =
      matcher?.nonVideo || hasDomainPolicy
        ? null
        : validateQualityGroups(policy.qualityGroups ?? null);
    const hasRatePolicy =
      !hasDomainPolicy &&
      Object.values(policy.sizeLimits).some((limit) => limit?.unit === "MiB/min");
    return groups.map((group) => {
      const source = group.sources[0]!;
      const parsed = parseRelease(group.title);
      const quality = matcher?.qualityOf?.(parsed, group.title) ?? classifyQuality(parsed.quality);
      const protocol = group.sources.every(
        (release) => releaseProtocol(release) === releaseProtocol(source)
      )
        ? releaseProtocol(source)
        : "unknown";
      const { totalScore, matches, invalidFormats } = scoreFormats(
        policy.formats,
        policy.formatScores,
        parsed,
        group.title,
        group.sizeBytes,
        target.domain
      );

      const restrictions = policy.releaseRestrictions?.rules.length
        ? evaluateReleaseRestrictions(group.title, policy.releaseRestrictions.rules)
        : undefined;
      const rejections: string[] = [...invalidFormats, ...(restrictions?.rejections ?? [])];
      if (protocol === "unknown") rejections.push("release protocol is unknown");
      const executable = target.domain === "other" ? null : executableTitleExtension(group.title);
      if (executable) rejections.push(`release title ends in an executable file type (.${executable})`);
      let pending = false;
      let pendingUntil: string | undefined;
      let evidence: Record<string, unknown> | undefined;
      const domainPolicy = hasDomainPolicy
        ? domainPolicyEvaluation(matcher!, group, target, policy)
        : undefined;
      if (domainPolicy) rejections.push(...domainPolicy.rejections);
      if (target.domain === "audiobook" && !hasDomainPolicy)
        rejections.push("Audiobook decisions require an explicit domain policy");

      // identity validation — a domain matcher (comics/books/...) supplies its own semantics;
      // otherwise the built-in movie/series/anime title+season+episode logic runs.
      if (matcher) {
        const m = matcher.matchIdentity(parsed, group.title, target);
        if (m.evidence) evidence = m.evidence;
        if (!m.ok) rejections.push(m.reason ?? "does not match the target");
      } else {
        if (!titlesMatch(parsed.title, target)) {
          rejections.push(
            `title "${parsed.title}" does not match "${target.title}"${target.aliases?.length ? " or its aliases" : ""}`
          );
        }
        if (
          target.domain === "movie" &&
          (parsed.seasons.length > 0 || parsed.episodes.length > 0 || parsed.isCompleteSeries || parsed.airDate)
        )
          rejections.push("release is a series season or episode, not a film");
        if (
          target.domain === "movie" &&
          target.year != null &&
          parsed.year != null &&
          Math.abs(parsed.year - target.year) > 1
        ) {
          rejections.push(`year ${parsed.year} does not match ${target.year}`);
        }
        const airedOrder = target.episodeOrderMode === undefined || target.episodeOrderMode === "aired";
        const matchesByDate = airedOrder && target.airDate != null && parsed.airDate === target.airDate;
        const matchesByAbsolute =
          (target.episodeOrderMode !== "dvd" && target.absoluteEpisode != null &&
            parsed.absoluteEpisodes.includes(target.absoluteEpisode)) ||
          (airedOrder && target.sceneAbsolute != null && parsed.absoluteEpisodes.includes(target.sceneAbsolute));
        if (target.episodeOrderMode === "absolute" && !matchesByAbsolute)
          rejections.push("release does not cover the selected provider absolute episode");
        // Scene-numbered release (e.g. scene S02E01 for TVDB S01E13): the exact scene episode counts.
        const matchesByScene =
          airedOrder && target.sceneSeason != null &&
          target.sceneEpisode != null &&
          parsed.seasons.includes(target.sceneSeason) &&
          parsed.episodes.includes(target.sceneEpisode);
        if (
          airedOrder && target.sceneNumberingConflict &&
          !matchesByDate &&
          !matchesByScene &&
          !(target.sceneAbsolute != null && parsed.absoluteEpisodes.includes(target.sceneAbsolute))
        ) {
          // numbered like this episode in TVDB order, but scene numbering gives that number to
          // another episode: which one the release holds is ambiguous
          rejections.push(
            "numbering is ambiguous: scene numbering assigns this number to another episode (review manually)"
          );
        } else if (airedOrder && target.airDate != null && parsed.airDate != null && !matchesByDate) {
          rejections.push(`air date ${parsed.airDate} does not match ${target.airDate}`);
        } else if (target.season != null && !matchesByDate && !matchesByAbsolute && !matchesByScene) {
          if (parsed.seasons.length > 0 && !parsed.seasons.includes(target.season)) {
            rejections.push(`season ${parsed.seasons.join("/")} does not cover S${target.season}`);
          }
          if (target.episode != null) {
            const coversEpisode =
              parsed.episodes.includes(target.episode) ||
              (parsed.episodes.length === 0 &&
                (parsed.isFullSeason || parsed.isCompleteSeries) &&
                (parsed.seasons.includes(target.season) || parsed.isCompleteSeries));
            if (!coversEpisode)
              rejections.push(
                `release does not cover S${pad(target.season)}E${pad(target.episode)}`
              );
          }
        }
      }
      if (domainPolicy?.evidence) evidence = { ...evidence, ...domainPolicy.evidence };

      // quality policy — video only. Document/audio domains (matcher.nonVideo) have no video
      // quality ladder; format score / size / seeders below still apply.
      if (!hasDomainPolicy && !matcher?.nonVideo) {
        if (quality === "Unknown") {
          rejections.push("quality could not be determined");
        } else if (!policy.allowedQualities.includes(quality)) {
          rejections.push(`quality ${quality} is not allowed by profile`);
        }
      }

      if (target.upgradeProtected === true && ["movie", "series", "anime"].includes(target.domain)) rejections.push("upgrade_protected");

      // upgrade policy — cutoff is an upgrade STOP, never a grab ceiling (decision log)
      if (
        !hasDomainPolicy &&
        !matcher?.nonVideo &&
        target.currentQuality &&
        quality !== "Unknown"
      ) {
        const currentRank = qualityRank(target.currentQuality, qualityGroups);
        const candidateRank = qualityRank(quality, qualityGroups);
        const cutoffRank = qualityRank(policy.cutoff, qualityGroups);
        const candidateRevision = releaseRevision(parsed);
        const upgradeToRevision = revisionPreference === "preferAndUpgrade";
        const revisionSafe =
          target.currentRevisions != null &&
          target.currentRevisions.length > 0 &&
          target.currentRevisions.every(
            (installed) =>
              installed != null && isRevisionNonRegression(candidateRevision, installed)
          );
        if (!policy.upgradesAllowed && currentRank >= 0) {
          rejections.push("upgrades are disabled by profile");
        } else if (candidateRank < currentRank) {
          // A format-score improvement never authorizes replacing a better quality file.
          rejections.push(`quality ${quality} is not an upgrade over ${target.currentQuality}`);
        } else if (currentRank >= cutoffRank) {
          const formatUpgradeAvailable =
            policy.cutoffFormatScore != null &&
            target.currentFormatScore != null &&
            target.currentFormatScore < policy.cutoffFormatScore &&
            totalScore > target.currentFormatScore &&
            (candidateRank !== currentRank || revisionSafe);
          if (!formatUpgradeAvailable) {
            rejections.push(`cutoff ${policy.cutoff} already met`);
          }
        } else if (candidateRank === currentRank) {
          const revisionBump =
            upgradeToRevision &&
            revisionSafe &&
            target.currentRevisions!.every((installed) =>
              isStrictRevisionUpgrade(candidateRevision, installed!)
            );
          const formatBump =
            revisionSafe &&
            target.currentFormatScore != null &&
            totalScore > target.currentFormatScore;
          if (!formatBump && !revisionBump) {
            rejections.push("same quality without format-score or revision improvement");
          }
        }
      }

      // format score policy
      if (totalScore < policy.minFormatScore) {
        rejections.push(
          `format score ${totalScore} below profile minimum ${policy.minFormatScore}`
        );
      }

      // size policy
      const limits = hasDomainPolicy ? undefined : policy.sizeLimits[quality];
      const sizeEvaluation =
        domainPolicy?.sizeEvaluation ??
        evaluateSizeLimit(limits, group.sizeBytes, parsed, target.domain, target.durationFacts);
      if (
        hasDomainPolicy ||
        limits?.unit === "MiB/min" ||
        sizeEvaluation.rejections.some((reason) => reason.startsWith("Invalid size policy:"))
      )
        rejections.push(...sizeEvaluation.rejections);
      if (limits && limits.unit !== "MiB/min" && group.sizeBytes != null) {
        const gb = group.sizeBytes / 1024 ** 3;
        if (limits.minGb != null && gb < limits.minGb)
          rejections.push(`size ${gb.toFixed(1)}GB below minimum ${limits.minGb}GB for ${quality}`);
        if (limits.maxGb != null && gb > limits.maxGb)
          rejections.push(`size ${gb.toFixed(1)}GB above maximum ${limits.maxGb}GB for ${quality}`);
      }

      // seeders policy (torrents)
      if (protocol === "torrent") {
        const perIndexer = policy.indexerMinimumSeeders ?? {};
        const minimumFor = (indexerId: string) => perIndexer[indexerId] ?? policy.minimumSeeders;
        if (group.sources.some((source) => minimumFor(source.indexerId) > 0)) {
          // A release passes when at least one of its sources meets its own indexer's minimum.
          const passes = Object.keys(perIndexer).length === 0
            ? group.bestSeeders != null && group.bestSeeders >= policy.minimumSeeders
            : group.sources.some((source) => (source.seeders ?? 0) >= minimumFor(source.indexerId));
          if (!passes) {
            const minimum = Math.min(...group.sources.map((source) => minimumFor(source.indexerId)));
            rejections.push(`seeders ${group.bestSeeders ?? 0} below minimum ${minimum}`);
          }
        }
      }

      // delay profile: acceptable but held until the window elapses
      if (rejections.length === 0) {
        const delayMinutes =
          protocol === "torrent"
            ? policy.delay.torrentDelayMinutes
            : policy.delay.usenetDelayMinutes;
        const highestAllowed =
          policy.delay.bypassIfHighestQuality === true &&
          (policy.delay.preferredProtocol === "either" || policy.delay.preferredProtocol === protocol) &&
          !domainPolicy &&
          policy.allowedQualities.length > 0 &&
          qualityRank(quality, qualityGroups) >=
            Math.max(...policy.allowedQualities.map((allowed) => qualityRank(allowed, qualityGroups)));
        const bypass =
          highestAllowed ||
          (policy.delay.bypassAboveFormatScore != null &&
            totalScore >= policy.delay.bypassAboveFormatScore);
        const publishDate = source.publishDate ? new Date(source.publishDate).getTime() : null;
        if (
          delayMinutes > 0 &&
          !bypass &&
          policy.delayHoldEndedByOperator !== true &&
          publishDate != null
        ) {
          if (Number.isFinite(publishDate) && asOfMs - publishDate < delayMinutes * 60_000) {
            pending = true;
            pendingUntil = new Date(publishDate + delayMinutes * 60_000).toISOString();
          }
        }
      }

      const protocolPref =
        policy.delay.preferredProtocol === "either"
          ? 0
          : policy.delay.preferredProtocol === protocol
            ? 1
            : 0;
      const revisionScore = revisionPreference === "doNotPrefer" ? 0 :
        (parsed.proper ? 2 : 0) +
        (parsed.repack ? 2 : 0) +
        (parsed.real ? 1 : 0) +
        (parsed.version ?? 1) -
        1;

      const accepted = rejections.length === 0 && !pending;
      return {
        groupKey: group.key,
        title: group.title,
        indexers: group.sources.map((s) => s.indexerName),
        sizeBytes: group.sizeBytes,
        seeders: group.bestSeeders,
        protocol,
        parsed,
        quality,
        formatScore: totalScore,
        matchedFormats: matches,
        rejections,
        pending,
        ...(pendingUntil ? { pendingUntil } : {}),
        accepted,
        scoreTuple: [
          domainPolicy?.qualityRank ?? qualityRank(quality, qualityGroups),
          totalScore,
          ...(restrictions ? [restrictions.preferenceScore] : []),
          domainPolicy?.revisionRank ?? revisionScore,
          protocolPref,
          ...(hasDomainPolicy || hasRatePolicy ? [sizeEvaluation.preference] : []),
          protocol === "torrent" ? (group.bestSeeders ?? 0) : 0,
        ],
        ...(restrictions
          ? {
              restrictionEvidence: restrictions.evidence,
              restrictionPreferenceScore: restrictions.preferenceScore,
            }
          : {}),
        ...(explanationContext ? { explanationContext } : {}),
        provenance: group.sources.map((release) => ({
          indexerId: release.indexerId,
          indexerName: release.indexerName,
          publishDate: release.publishDate,
          seeders: release.seeders,
          leechers: release.leechers,
          categories: [...release.categories],
          flags: [...release.flags],
          protocol: releaseProtocol(release),
        })),
        ...(evidence || sizeEvaluation.evidence
          ? {
              evidence: {
                ...evidence,
                ...(sizeEvaluation.evidence ? { sizePolicy: sizeEvaluation.evidence } : {}),
              },
            }
          : {}),
      };
    });
  }

  async evaluateCurrent(
    groups: ReleaseGroup[],
    target: DecisionTarget,
    policy: DecisionPolicy,
    matcher?: DomainMatcher,
    asOfMs?: number
  ): Promise<{
    candidates: CandidateEvaluation[];
    effectivePolicy: DecisionPolicy;
  }> {
    const current = await new ReleaseRestrictionRepository(this.db).effective(
      target,
      policy.profileId
    );
    const effectivePolicy = { ...policy };
    // Caller-prepared state can be stale; a persisted decision always uses the current DB read set.
    delete effectivePolicy.releaseRestrictions;
    if (current.rules.length) effectivePolicy.releaseRestrictions = current;
    delete effectivePolicy.delayScope;
    await this.applyScopedDelay(target, effectivePolicy);
    await this.applyIndexerMinimumSeeders(groups, effectivePolicy);
    // FE022 (opt-in): one extra virtual format for family titles; absent setting = unchanged policy.
    const family = await familyAudioPreference(this.db, target);
    if (family && !effectivePolicy.formats.some((format) => format.id === FAMILY_AUDIO_FORMAT_ID)) {
      effectivePolicy.formats = [...effectivePolicy.formats, { id: FAMILY_AUDIO_FORMAT_ID, name: FAMILY_AUDIO_FORMAT_NAME, spec: familyAudioSpec }];
      effectivePolicy.formatScores = { ...effectivePolicy.formatScores, [FAMILY_AUDIO_FORMAT_ID]: family.score };
    }
    return {
      candidates: this.evaluate(groups, target, effectivePolicy, matcher, asOfMs),
      effectivePolicy,
    };
  }

  /** Each indexer's own minimum seeders, read fresh; indexers without one keep the policy minimum. */
  private async applyIndexerMinimumSeeders(groups: ReleaseGroup[], policy: DecisionPolicy): Promise<void> {
    delete policy.indexerMinimumSeeders;
    const ids = [...new Set(groups.flatMap((group) => group.sources.map((source) => source.indexerId)))];
    if (ids.length === 0) return;
    const rows = await this.db
      .selectFrom("indexers")
      .select(["id", "minimum_seeders"])
      .where("id", "in", ids)
      .where("minimum_seeders", "is not", null)
      .execute();
    if (rows.length === 0) return;
    policy.indexerMinimumSeeders = Object.fromEntries(rows.map((row) => [row.id, row.minimum_seeders!]));
  }

  /**
   * ST040: when any delay profile is scoped, the profile for this item is resolved from the current
   * DB state (most specific wins: tag+domain > tag > domain > default; see delay-scope.ts) and
   * replaces `delay`. Without scoped profiles the caller's (active) delay is used unchanged.
   */
  private async applyScopedDelay(target: DecisionTarget, policy: DecisionPolicy): Promise<void> {
    const rows = await this.db
      .selectFrom("delay_profiles")
      .selectAll()
      .orderBy("created_at")
      .orderBy("id")
      .execute();
    type Candidate = {
      row: (typeof rows)[number] | null;
      id: string;
      mediaDomains: string[] | null;
      tagIds: number[] | null;
    };
    const profiles: Candidate[] = rows.map((row) => ({
      row,
      id: row.id,
      mediaDomains: parseDelayScopeColumn(row.media_domains, "domains"),
      tagIds: parseDelayScopeColumn(row.tag_ids, "tags"),
    }));
    if (!profiles.some(isScopedDelayProfile)) return;
    const active = await this.db
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", "delay.activeProfileId")
      .executeTakeFirst();
    // A missing explicit default keeps the caller's delay (acquisition already refuses that case).
    const fallback: Candidate = (active
      ? profiles.find((p) => p.id === active.value)
      : profiles[0]) ?? { row: null, id: "", mediaDomains: null, tagIds: null };
    let domains = delayScopeDomains(target.domain);
    let tagIds: number[] = [];
    let tagsUnavailable = false;
    try {
      const context = await new ReleaseRestrictionRepository(this.db).currentScopeContext(
        target.resourceRef
      );
      // Only trust the resolved domain when it agrees with the decision's own domain.
      if (context.domains.includes(target.domain)) domains = context.domains;
      tagIds = context.tagIds;
    } catch {
      tagsUnavailable = true;
    }
    // Automatic tag rules: an item using a rule's quality profile counts as carrying its tag.
    const ruleRow = await this.db
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", TAG_PROFILE_RULES_SETTING)
      .executeTakeFirst();
    const ruleTags = tagsFromProfileRules(parseTagProfileRules(ruleRow?.value), policy.profileId);
    if (ruleTags.length) tagIds = [...new Set([...tagIds, ...ruleTags])].sort((a, b) => a - b);
    const resolved = resolveDelayProfile(profiles, fallback, { domains, tagIds });
    const row = resolved.profile.row;
    if (!row) return;
    // The default keeps the caller's delay (it already is the active profile, or a what-if draft).
    if (resolved.matchedBy !== "default")
      policy.delay = {
        preferredProtocol: row.preferred_protocol,
        torrentDelayMinutes: row.torrent_delay_minutes,
        usenetDelayMinutes: row.usenet_delay_minutes,
        bypassAboveFormatScore: row.bypass_above_format_score,
        ...(row.bypass_if_highest_quality === 1 ? { bypassIfHighestQuality: true as const } : {}),
      };
    policy.delayScope = {
      profileId: row.id,
      profileName: row.name,
      matchedBy: resolved.matchedBy,
      domains,
      tagIds,
      ...(tagsUnavailable ? { tagsUnavailable: true } : {}),
    };
  }

  /** Evaluates, ranks and persists a DecisionSnapshot. */
  async decide(
    groups: ReleaseGroup[],
    target: DecisionTarget,
    policy: DecisionPolicy,
    context: {
      searchAttemptId?: string;
      correlationId?: string;
      matcher?: DomainMatcher;
      selectedGroupKey?: string;
    } = {}
  ): Promise<Decision> {
    const explanationContext: DecisionExplanationContext = target.explanationContext ?? {
      representationId: null,
      representationSlotKey: null,
    };
    // One instant drives delay/pending evaluation and the recorded decision time.
    const decidedAtMs = Date.now();
    const { candidates, effectivePolicy } = await this.evaluateCurrent(
      groups,
      target,
      policy,
      context.matcher,
      decidedAtMs
    );
    candidates.sort((a, b) => compareTuples(b.scoreTuple, a.scoreTuple));
    const winner = context.selectedGroupKey
      ? (candidates.find(
          (candidate) => candidate.groupKey === context.selectedGroupKey && candidate.accepted
        ) ?? null)
      : (candidates.find((candidate) => candidate.accepted) ?? null);
    const policyDigest = createHash("sha256")
      .update(JSON.stringify({ policy: effectivePolicy }))
      .digest("hex");
    const configFingerprint = policyDigest.slice(0, 16);
    const ranking = decisionRanking(
      candidates,
      winner,
      context.selectedGroupKey !== undefined,
      explanationContext
    );
    const decidedAt = new Date(decidedAtMs).toISOString();
    // Replay needs the original input; a domain matcher is code and cannot be serialized. The
    // flags lead the JSON so the inspector can classify replayability from a fixed prefix.
    const replayInput = JSON.stringify({
      version: 1,
      matcher: context.matcher !== undefined,
      selectedGroupKey: context.selectedGroupKey ?? null,
      target,
      groups: replaySafeGroups(groups),
    });

    const snapshotId = randomUUID();
    await this.db
      .insertInto("decision_snapshots")
      .values({
        id: snapshotId,
        resource_ref: target.resourceRef,
        search_attempt_id: context.searchAttemptId ?? null,
        profile_id: policy.profileId,
        config_fingerprint: configFingerprint,
        candidates: JSON.stringify(candidates),
        winner_title: winner?.title ?? null,
        decided_at: decidedAt,
        correlation_id: context.correlationId ?? randomUUID(),
        policy: JSON.stringify(effectivePolicy),
        policy_version: policyDigest,
        ranking: JSON.stringify(ranking),
        inputs:
          Buffer.byteLength(replayInput) <= DECISION_REPLAY_INPUT_LIMIT_BYTES ? replayInput : null,
      })
      .execute();

    return {
      snapshotId,
      winner,
      candidates,
      configFingerprint,
      explanationContext,
      policyVersion: policyDigest,
      ranking,
    };
  }
}

function compareTuples(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

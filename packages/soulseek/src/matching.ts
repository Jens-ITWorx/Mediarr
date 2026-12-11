import type { CompletenessEvidence, PeerCandidate } from "./types.js";
import type { ReleaseRestrictionEvidence } from "@mediarr/contracts";
import {
  evaluateReleaseRestrictions,
  type ReleaseRestrictionSnapshot,
} from "@mediarr/release-engine";
import {
  musicAudioFilenameStem,
  musicFilenameEvidence,
  musicPhraseHit,
} from "./music-filename-evidence.js";
import {
  MUSIC_AUDIO_EXTENSIONS,
  musicAudioFormatClaimTier,
  type AudioQualityTier,
  type AudioRenditionTarget,
  audioRenditionClaim,
} from "@mediarr/contracts";

/**
 * Soulseek media matching + candidate ranking. Soulseek is peer/file-based, so it is NOT forced
 * through the title-based video DecisionEngine — instead it applies the SAME Mediarr PRINCIPLES
 * (media identity + completeness > quality policy > peer reliability > speed convenience). The
 * ordering is strict: a fast WRONG album must lose to a slower CORRECT one. Peer reliability only
 * ever breaks ties among media-correct, policy-satisfying candidates.
 */

export interface WantedTrack {
  id: string;
  trackNumber: number;
  discNumber: number;
  title: string;
  durationSeconds: number | null;
}

const AUDIO_EXT = new Set(MUSIC_AUDIO_EXTENSIONS);

/** Minimum audio format tier across the offered set; one FLAC cannot certify lossy siblings. */
export function candidateFormatTier(candidate: PeerCandidate): AudioQualityTier | "none" {
  const audio = candidate.files.filter((f) => f.extension && AUDIO_EXT.has(f.extension));
  if (audio.length === 0) return "none";
  return audio.every((f) => musicAudioFormatClaimTier(f.extension) === "lossless")
    ? "lossless"
    : "lossy";
}

/**
 * Album completeness: how many WANTED tracks the peer folder represents. Matching is by track
 * count + title/number heuristics on filenames (Soulseek filenames are the only per-file evidence
 * at search time; actual metadata is verified post-download by Media Truth — never trusted here).
 */
export function evaluateAlbumCompleteness(
  candidate: PeerCandidate,
  wanted: WantedTrack[],
  editionTracks: WantedTrack[] = wanted
): CompletenessEvidence {
  const unreviewable = (reviewReason: string, extraAudioFiles = 0): CompletenessEvidence => ({
    expectedTracks: wanted.length,
    matchedTracks: 0,
    extraAudioFiles,
    missingTracks: wanted.map((track) => track.title),
    complete: false,
    reviewReason,
  });
  const limitReason =
    "Candidate track evidence exceeds safe matching limits; review the album before acquisition";
  // Bound raw input before allocating normalized copies, including duplicates and companions.
  if (
    wanted.length > 1000 ||
    editionTracks.length > 10_000 ||
    candidate.files.length > 5000 ||
    candidate.files.some((file) => file.filename.length > 4096) ||
    wanted.some((track) => track.title.length > 4096) ||
    editionTracks.some((track) => track.title.length > 4096) ||
    editionTracks.reduce((sum, track) => sum + track.title.length, 0) > 4_096_000
  )
    return unreviewable(limitReason);
  const audio = [
    ...new Map(
      candidate.files
        .filter((f) => f.extension && AUDIO_EXT.has(f.extension))
        .map((file) => [file.filename.replace(/\\/g, "/"), file])
    ).values(),
  ];
  if (
    new Set(wanted.map((track) => track.id)).size !== wanted.length ||
    new Set(editionTracks.map((track) => track.id)).size !== editionTracks.length
  )
    return unreviewable(
      "Wanted track identities are ambiguous; review the album before acquisition",
      audio.length
    );
  if (
    editionTracks.some(
      (track) =>
        !Number.isSafeInteger(track.discNumber) ||
        track.discNumber < 1 ||
        !Number.isSafeInteger(track.trackNumber) ||
        track.trackNumber < 1
    ) ||
    new Set(editionTracks.map((track) => `${track.discNumber}:${track.trackNumber}`)).size !==
      editionTracks.length
  )
    return unreviewable(
      "Wanted track positions are ambiguous; review the album before acquisition",
      audio.length
    );
  const editionById = new Map(editionTracks.map((track) => [track.id, track]));
  if (
    wanted.some((track) => {
      const canonical = editionById.get(track.id);
      return (
        !canonical ||
        canonical.discNumber !== track.discNumber ||
        canonical.trackNumber !== track.trackNumber ||
        canonical.title !== track.title
      );
    })
  )
    return unreviewable(
      "Wanted tracks differ from the edition evidence; review before acquisition",
      audio.length
    );
  if (editionTracks.length * audio.length > 1_000_000)
    return unreviewable(limitReason, audio.length);
  const evidence = audio.map((file) => {
    const name = musicFilenameEvidence(file.filename);
    const lower = musicAudioFilenameStem(name.basename).toLowerCase();
    const titleMatches = new Set(
      editionTracks.flatMap((track) => (musicPhraseHit(lower, track.title) ? [track.id] : []))
    );
    const titleDiscs = new Set(
      editionTracks.flatMap((track) => (titleMatches.has(track.id) ? [track.discNumber] : []))
    );
    return { lower, ...name, titleMatches, titleDiscs };
  });
  const numberDiscs = new Map<number, Set<number>>();
  for (const track of editionTracks) {
    const discs = numberDiscs.get(track.trackNumber) ?? new Set<number>();
    discs.add(track.discNumber);
    numberDiscs.set(track.trackNumber, discs);
  }
  const edges = wanted.map((track) =>
    evidence.flatMap((file, index) => {
      if (file.conflict || (file.discNumber !== null && file.discNumber !== track.discNumber))
        return [];
      const numberHit = new RegExp(`(^|[^0-9])0*${track.trackNumber}([^0-9]|$)`).test(file.lower);
      // Explicit disc claims constrain both title and number evidence. Without them, repeated
      // positions/titles across discs cannot certify independent tracks, including partial searches.
      const titleHit =
        file.titleMatches.has(track.id) && (file.discNumber !== null || file.titleDiscs.size === 1);
      const numberAllowed =
        file.discNumber !== null ||
        (track.discNumber === 1 && numberDiscs.get(track.trackNumber)!.size === 1);
      return titleHit || (numberHit && numberAllowed) ? [index] : [];
    })
  );
  const fileOwners = new Map<number, number>();
  const trackFiles = new Map<number, number>();
  let visits = 0;
  // An iterative augmenting path makes assignments injective without a greedy order bias
  // or recursion proportional to an untrusted peer's file count.
  for (let track = 0; track < wanted.length; track++) {
    const queue = [track];
    const seenTracks = new Set(queue);
    const parents = new Map<number, number>();
    let freeFile: number | undefined;
    search: for (let cursor = 0; cursor < queue.length; cursor++) {
      const current = queue[cursor]!;
      for (const file of edges[current]!) {
        if (++visits > 1_000_000) return unreviewable(limitReason, audio.length);
        if (parents.has(file)) continue;
        parents.set(file, current);
        const owner = fileOwners.get(file);
        if (owner === undefined) {
          freeFile = file;
          break search;
        }
        if (!seenTracks.has(owner)) {
          seenTracks.add(owner);
          queue.push(owner);
        }
      }
    }
    while (freeFile !== undefined) {
      const owner = parents.get(freeFile)!;
      const previous = trackFiles.get(owner);
      fileOwners.set(freeFile, owner);
      trackFiles.set(owner, freeFile);
      freeFile = previous;
    }
  }
  const matched = new Set([...trackFiles.keys()].map((index) => wanted[index]!.id));
  const missing = wanted.filter((w) => !matched.has(w.id));
  return {
    expectedTracks: wanted.length,
    matchedTracks: matched.size,
    extraAudioFiles: Math.max(0, audio.length - matched.size),
    missingTracks: missing.map((m) => m.title),
    complete: wanted.length > 0 && matched.size === wanted.length,
  };
}

export interface MusicAlbumIdentity {
  artist: string;
  title: string;
}
export interface MusicIdentityEvidence {
  verified: boolean;
  basis: "artist_album_path" | "artist_track_path" | "canonical_title_majority" | "unverified";
  canonicalTitleHits: number;
  offeredAudioFiles: number;
}

/** Search format/duration/track positions are claims, never standalone album identity. */
function albumIdentityEvidence(
  candidate: PeerCandidate,
  tracks: WantedTrack[],
  identity?: MusicAlbumIdentity
): MusicIdentityEvidence {
  const audio = [
    ...new Map(
      candidate.files
        .filter((file) => file.extension && AUDIO_EXT.has(file.extension))
        .map((file) => [file.filename.replace(/\\/g, "/"), file])
    ).values(),
  ];
  const hitTracks = new Set<string>();
  let artistTrack = false;
  let artistAlbum = false;
  const usable =
    identity &&
    identity.artist.length <= 8192 &&
    identity.title.length <= 8192 &&
    candidate.folder.length <= 8192;
  if (
    usable &&
    musicPhraseHit(candidate.folder, identity.artist) &&
    musicPhraseHit(candidate.folder, identity.title)
  )
    artistAlbum = true;
  for (const file of audio) {
    const filename = musicAudioFilenameStem(musicFilenameEvidence(file.filename).basename);
    const hits = tracks.filter((track) => musicPhraseHit(filename, track.title));
    if (hits.length === 1) hitTracks.add(hits[0]!.id);
    if (usable) {
      const path = `${candidate.folder}/${file.filename}`;
      const artist = musicPhraseHit(path, identity.artist);
      artistAlbum ||= artist && musicPhraseHit(path, identity.title);
      artistTrack ||= artist && hits.length === 1;
    }
  }
  // The denominator is the offered audio, while title uniqueness uses the full canonical
  // edition. This preserves an independently named single-track or disc fallback.
  const majority = hitTracks.size > 0 && hitTracks.size > audio.length / 2;
  return {
    verified: artistAlbum || artistTrack || majority,
    basis: artistAlbum
      ? "artist_album_path"
      : artistTrack
        ? "artist_track_path"
        : majority
          ? "canonical_title_majority"
          : "unverified",
    canonicalTitleHits: hitTracks.size,
    offeredAudioFiles: audio.length,
  };
}

export interface PeerScoreInput {
  candidate: PeerCandidate;
  /** prior success/failure counts + explicit preferences from acquisition history */
  history?: { successes: number; failures: number };
  preferredPeers?: string[];
  ignoredPeers?: string[];
}

/** Peer reliability/convenience score (0..100). NEVER a correctness override — a tie-break only. */
export function scorePeer(input: PeerScoreInput): number {
  const c = input.candidate;
  if (input.ignoredPeers?.includes(c.username)) return -1000;
  let score = 0;
  if (c.hasFreeUploadSlot) score += 30; // immediately downloadable
  const speed = c.uploadSpeed ?? 0;
  score += Math.min(25, speed / (1024 * 1024)); // up to +25 for ~25 MB/s
  score -= Math.min(20, c.queueLength ?? 0); // queue depth penalty
  const h = input.history;
  if (h) score += Math.max(-30, Math.min(30, (h.successes - h.failures) * 5));
  if (input.preferredPeers?.includes(c.username)) score += 40;
  if (!c.online || !c.hasFreeUploadSlot) score -= 10;
  return Math.round(score);
}

export interface SoulseekEvaluation {
  candidate: PeerCandidate;
  completeness: CompletenessEvidence;
  formatTier: "lossless" | "lossy" | "none";
  peerScore: number;
  rejections: string[];
  accepted: boolean;
  /**
   * correctness-first ranking tuple: [complete, formatRank, matched, peerScore], with the
   * release-restriction preference inserted before peerScore when Music rules apply
   */
  scoreTuple: number[];
  restrictionEvidence?: ReleaseRestrictionEvidence[];
  identityEvidence: MusicIdentityEvidence;
}

export interface SoulseekPolicy {
  /** require a fully complete album for automation (album grabs) */
  requireComplete: boolean;
  /** minimum acceptable format tier */
  minFormatTier: AudioQualityTier;
  /** Exact optional goal; absence retains the historical lower-bound semantics. */
  renditionTarget?: AudioRenditionTarget;
  ignoredPeers?: string[];
  preferredPeers?: string[];
  /** Current Music-scoped release restrictions, matched against the peer folder path. */
  releaseRestrictions?: ReleaseRestrictionSnapshot[];
}

/**
 * Ranks candidates by the strict principle order (identity/completeness > quality > peer). Returns
 * evaluations sorted best-first and the winner (first accepted). Media correctness gates
 * acceptance; peer reliability only orders among accepted candidates.
 */
export function rankSoulseekCandidates(
  candidates: PeerCandidate[],
  wanted: WantedTrack[],
  policy: SoulseekPolicy,
  history?: Map<string, { successes: number; failures: number }>,
  editionTracks: WantedTrack[] = wanted,
  identity?: MusicAlbumIdentity
): { evaluations: SoulseekEvaluation[]; winner: SoulseekEvaluation | null } {
  const formatRank = (t: "lossless" | "lossy" | "none"): number =>
    t === "lossless" ? 2 : t === "lossy" ? 1 : 0;
  const minRank = formatRank(policy.minFormatTier);

  const evaluations = candidates.map((candidate): SoulseekEvaluation => {
    const completeness = evaluateAlbumCompleteness(candidate, wanted, editionTracks);
    const formatTier = completeness.reviewReason ? "none" : candidateFormatTier(candidate);
    const peerScore = scorePeer({
      candidate,
      ...(history?.get(candidate.username) ? { history: history.get(candidate.username)! } : {}),
      ...(policy.preferredPeers ? { preferredPeers: policy.preferredPeers } : {}),
      ...(policy.ignoredPeers ? { ignoredPeers: policy.ignoredPeers } : {}),
    });
    const identityEvidence = completeness.reviewReason
      ? {
          verified: false,
          basis: "unverified" as const,
          canonicalTitleHits: 0,
          offeredAudioFiles: 0,
        }
      : albumIdentityEvidence(candidate, editionTracks, identity);
    const rejections: string[] = [];
    if (!identityEvidence.verified)
      rejections.push(
        "album identity unverified: require canonical artist/path or independent title evidence"
      );
    if (completeness.reviewReason) rejections.push(completeness.reviewReason);
    if (completeness.matchedTracks === 0)
      rejections.push("no wanted tracks matched (album identity confidence too low)");
    if (policy.requireComplete && !completeness.complete)
      rejections.push(`missing expected track(s): ${completeness.missingTracks.join(", ")}`);
    if (formatRank(formatTier) < minRank)
      rejections.push(`format ${formatTier} below required ${policy.minFormatTier}`);
    if (
      Object.hasOwn(policy, "renditionTarget") &&
      audioRenditionClaim(
        policy.renditionTarget,
        candidate.files
          .filter((file) => file.extension && AUDIO_EXT.has(file.extension))
          .map((file) => file.extension)
      ).status !== "matches"
    )
      rejections.push("audio claims do not prove the explicit rendition target");
    if (policy.ignoredPeers?.includes(candidate.username))
      rejections.push("peer is on the ignore list");
    const restrictions = policy.releaseRestrictions?.length
      ? evaluateReleaseRestrictions(candidate.folder, policy.releaseRestrictions)
      : null;
    if (restrictions) rejections.push(...restrictions.rejections);
    const accepted = rejections.length === 0;
    return {
      candidate,
      completeness,
      formatTier,
      peerScore,
      identityEvidence,
      rejections,
      accepted,
      scoreTuple: [
        completeness.complete ? 1 : 0,
        formatRank(formatTier),
        completeness.matchedTracks,
        ...(restrictions ? [restrictions.preferenceScore] : []),
        peerScore,
      ],
      ...(restrictions ? { restrictionEvidence: restrictions.evidence } : {}),
    };
  });

  evaluations.sort((a, b) => compareTuples(b.scoreTuple, a.scoreTuple));
  const winner = evaluations.find((e) => e.accepted) ?? null;
  return { evaluations, winner };
}

function compareTuples(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

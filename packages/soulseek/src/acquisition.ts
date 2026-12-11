import { randomUUID } from "node:crypto";
import type { Db } from "@mediarr/database";
import { SlskdError } from "./client.js";
import {
  rankSoulseekCandidates,
  type SoulseekEvaluation,
  type SoulseekPolicy,
  type WantedTrack,
  type MusicAlbumIdentity,
} from "./matching.js";
import { CandidateSnapshotStore, PeerHistoryStore } from "./snapshot.js";
import type { PeerCandidate, PeerSearchSource } from "./types.js";
import type { MusicQualityEvidence } from "./quality-policy.js";
import { addDiscFolderCandidates } from "./disc-folder-candidates.js";
import type { AudioRenditionTarget } from "@mediarr/contracts";
import {
  ReleaseRestrictionRepository,
  type ReleaseRestrictionSnapshot,
} from "@mediarr/release-engine";

/** Music release restrictions changed between ranking and the evidence write. */
export class ReleaseRestrictionsChanged extends Error {
  constructor() {
    super("Music release restrictions changed during the Soulseek search");
    this.name = "ReleaseRestrictionsChanged";
  }
}

/**
 * Soulseek acquisition = search ESCALATION → rank (media correctness > quality > peer) → persist
 * immutable snapshots → decision. It composes the shared identity/quality principles; slskd owns
 * the network. A degraded slskd (unreachable/unconfigured) yields a clean degraded result — the
 * rest of Mediarr stays healthy.
 */

export interface SearchTerm {
  /** a human label for the Decision Inspector (e.g. "exact artist+album", "alias fallback") */
  strategy: string;
  query: string;
}

export interface SoulseekDecision {
  resourceRef: string;
  searchId: string | null;
  strategyUsed: string | null;
  winner: SoulseekEvaluation | null;
  evaluations: SoulseekEvaluation[];
  snapshotIds: string[];
  selectedSnapshotId: string | null;
  degraded: boolean;
  reason: string | null;
}

export class SoulseekAcquisition {
  readonly #snapshots: CandidateSnapshotStore;
  readonly #peers: PeerHistoryStore;
  constructor(
    private readonly db: Db,
    private readonly client: PeerSearchSource
  ) {
    this.#snapshots = new CandidateSnapshotStore(db);
    this.#peers = new PeerHistoryStore(db);
  }

  /**
   * Runs the escalation ladder, stopping at the FIRST strategy that yields an accepted winner.
   * The winner and a bounded set of alternatives are snapshotted immutably before returning.
   */
  async searchAndDecide(
    resourceRef: string,
    terms: SearchTerm[],
    wanted: WantedTrack[],
    policy: SoulseekPolicy,
    admission?: {
      qualityPolicy: MusicQualityEvidence;
      assertCurrent: () => Promise<void>;
      editionTracks?: WantedTrack[];
      albumIdentity?: MusicAlbumIdentity;
      renditionEvidence?: {
        representationId: string;
        bindingRevision: string;
        rootFolderId: string;
        audioGoal: AudioRenditionTarget;
      };
      persistEvidence?: <T>(edit: (db: Db) => Promise<T>) => Promise<T>;
      /** The album whose Music-scoped release restrictions apply (defaults to an album: ref). */
      restrictionResourceRef?: string;
    }
  ): Promise<SoulseekDecision> {
    const history = await this.#peers.all();
    // One id for every strategy of this run, so inspectors can show the whole run together.
    const runId = randomUUID();
    const restrictionRef =
      admission?.restrictionResourceRef ?? (resourceRef.startsWith("album:") ? resourceRef : null);
    // Current Music rules, re-read per strategy and again inside the evidence write.
    const currentRules = async (db: Db) =>
      restrictionRef
        ? (
            await new ReleaseRestrictionRepository(db).effective(
              { resourceRef: restrictionRef, domain: "music" },
              ""
            )
          ).rules
        : null;
    const ruleIdentity = (rules: ReleaseRestrictionSnapshot[] | null | undefined) =>
      JSON.stringify(
        (rules ?? []).map((rule) => [rule.id, rule.version, rule.configurationDigest])
      );
    let lastEvaluations: SoulseekEvaluation[] = [];
    let lastSearchId: string | null = null;
    let lastSnapshotIds: string[] = [];

    for (const term of terms) {
      await admission?.assertCurrent();
      let candidates: PeerCandidate[];
      try {
        candidates = await this.client.search(
          term.query,
          admission ? { beforeRequest: admission.assertCurrent } : {}
        );
      } catch (err) {
        if (err instanceof SlskdError) {
          return {
            resourceRef,
            searchId: null,
            strategyUsed: null,
            winner: null,
            evaluations: [],
            snapshotIds: [],
            selectedSnapshotId: null,
            degraded: true,
            reason: `slskd ${err.kind}: ${err.message}`,
          };
        }
        throw err;
      }
      await admission?.assertCurrent();
      candidates = addDiscFolderCandidates(candidates, admission?.editionTracks ?? wanted);
      const searchId = `${term.strategy}:${Date.now()}`;
      lastSearchId = searchId;
      for (let attempt = 0; ; attempt++) {
        const rules = await currentRules(this.db);
        if (rules) policy = { ...policy, releaseRestrictions: rules };
        const { evaluations, winner } = rankSoulseekCandidates(
          candidates,
          wanted,
          policy,
          history,
          admission?.editionTracks,
          admission?.albumIdentity
        );
        lastEvaluations = evaluations;

        // Policy-rejected complete candidates can rank above an accepted partial winner.
        const evidence = winner
          ? [winner, ...evaluations.filter((evaluation) => evaluation !== winner).slice(0, 4)]
          : evaluations.slice(0, 5);
        const snapshotIds: string[] = [];
        let selectedSnapshotId: string | null = null;
        const persist = async (connection: Db) => {
          // A rule edited while slskd was searching must not select a winner under stale rules.
          if (rules && ruleIdentity(await currentRules(connection)) !== ruleIdentity(rules))
            throw new ReleaseRestrictionsChanged();
          const snapshots =
            connection === this.db ? this.#snapshots : new CandidateSnapshotStore(connection);
          for (const e of evidence) {
            const id = await snapshots.save({
              searchId,
              resourceRef,
              candidate: e.candidate,
              completeness: e.completeness,
              matchEvidence: {
                runId,
                identityEvidence: e.identityEvidence,
                ...(admission?.albumIdentity ? { albumIdentity: admission.albumIdentity } : {}),
                formatTier: e.formatTier,
                matchedTracks: e.completeness.matchedTracks,
                expectedTracks: e.completeness.expectedTracks,
                wantedTrackIds: wanted.map((track) => track.id),
                ...(admission?.editionTracks
                  ? {
                      editionTrackPositions: admission.editionTracks.map(
                        ({ id, discNumber, trackNumber, title }) => ({
                          id,
                          discNumber,
                          trackNumber,
                          title,
                        })
                      ),
                    }
                  : {}),
                ...(admission ? { qualityPolicy: admission.qualityPolicy } : {}),
                ...(admission?.renditionEvidence ? { rendition: admission.renditionEvidence } : {}),
                ...(e.restrictionEvidence ? { restrictions: e.restrictionEvidence } : {}),
              },
              peerScore: e.peerScore,
              decision: e === winner ? "selected" : "rejected",
              reason: e === winner ? null : (e.rejections[0] ?? null),
            });
            snapshotIds.push(id);
            if (e === winner) selectedSnapshotId = id;
          }
        };
        try {
          if (admission?.persistEvidence) await admission.persistEvidence(persist);
          else await persist(this.db);
        } catch (error) {
          if (!(error instanceof ReleaseRestrictionsChanged) || attempt >= 2) throw error;
          continue; // re-rank the same peer results under the current rules
        }
        lastSnapshotIds = snapshotIds;

        if (winner) {
          return {
            resourceRef,
            searchId,
            strategyUsed: term.strategy,
            winner,
            evaluations,
            snapshotIds,
            selectedSnapshotId,
            degraded: false,
            reason: null,
          };
        }
        break;
      }
    }

    return {
      resourceRef,
      searchId: lastSearchId,
      strategyUsed: null,
      winner: null,
      evaluations: lastEvaluations,
      snapshotIds: lastSnapshotIds,
      selectedSnapshotId: null,
      degraded: false,
      reason:
        lastEvaluations.length === 0
          ? "no candidates from any strategy"
          : "no candidate satisfied media/quality policy",
    };
  }

  /** Records the outcome of a transfer against peer reliability history (informs future scoring). */
  async recordPeerOutcome(
    username: string,
    result: "success" | "failure" | "offline"
  ): Promise<void> {
    await this.#peers.record(username, result);
  }
}

/**
 * Builds the default escalation ladder for an album. Policy Studio can supply a better configured
 * strategy; this is the sensible default (exact → broad → aliases → individual tracks handled
 * separately by the caller for the missing-track fallback).
 */
export function albumEscalation(
  artist: string,
  album: string,
  aliases: { artist?: string[]; album?: string[] } = {}
): SearchTerm[] {
  const terms: SearchTerm[] = [
    { strategy: "exact artist+album", query: `${artist} ${album}` },
    { strategy: "album only", query: album },
  ];
  for (const a of aliases.artist ?? [])
    terms.push({ strategy: "artist alias", query: `${a} ${album}` });
  for (const a of aliases.album ?? [])
    terms.push({ strategy: "album alias", query: `${artist} ${a}` });
  return terms;
}

/** Search narrowing only: the saved full-edition binding still governs import and recovery. */
export function missingTrackEscalation(artist: string, tracks: WantedTrack[]): SearchTerm[] {
  if (!artist.trim() || /\p{Cc}/u.test(artist)) return [];
  const terms: SearchTerm[] = [];
  const seen = new Set<string>();
  const ordered = [...tracks].sort(
    (a, b) =>
      a.discNumber - b.discNumber || a.trackNumber - b.trackNumber || a.id.localeCompare(b.id)
  );
  for (const track of ordered) {
    if (!track.title.trim() || /\p{Cc}/u.test(track.title)) continue;
    const query = `${artist.trim()} ${track.title.trim()}`;
    if (query.length > 512 || seen.has(query)) continue;
    seen.add(query);
    terms.push({ strategy: "missing track", query });
    if (terms.length === 10) break;
  }
  return terms;
}

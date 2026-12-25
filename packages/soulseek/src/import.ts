import path from "node:path";
import {
  musicAudioFilenameStem,
  musicFilenameEvidence,
  musicPhraseHit,
  musicRemoteDiscConstraints,
} from "./music-filename-evidence.js";
import {
  audioStreamQualityTier,
  audioRenditionObservation,
  isMusicAudioExtension,
} from "@mediarr/contracts";
import {
  assertMusicQualityPolicy,
  readMusicQualityPolicy,
  MusicQualityPolicyError,
  type MusicQualityEvidence,
} from "./quality-policy.js";
import { createHash, randomUUID } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import type { Db } from "@mediarr/database";
import { musicMediumForDisc, NamingEngine } from "@mediarr/naming";
import { readMusicImportEditionName } from "./edition-naming.js";
import {
  assertMusicImportTemplates,
  readMusicImportNaming,
  MusicImportNamingError,
  type MusicImportTemplates,
} from "./import-naming.js";
import { withRepresentationWrite } from "@mediarr/domain";
import {
  captureMusicImportBinding,
  assertMusicImportBinding,
  type MusicImportBinding,
} from "./binding.js";
import {
  assertMusicRenditionBinding,
  validateSavedMusicRenditionBinding,
  MusicRenditionBindingError,
  type MusicRenditionBinding,
} from "./rendition-binding.js";
import {
  admitMusicRenditionImport,
  fulfillMusicRenditionImport,
  verifyMusicRenditionImportTarget,
  withMusicRenditionImportWrite,
  readDesiredRenditionImportTransfer,
  type MusicDesiredRenditionFulfillmentPayload,
  type MusicRenditionFulfillmentPayload,
} from "./rendition-fulfillment.js";
import {
  assertFreshMusicDesiredRenditionBinding,
  type MusicDesiredRenditionBinding,
} from "./desired-rendition-binding.js";
import {
  admitMusicImport,
  fulfillMusicImport,
  readMusicImportIntent,
  requireMusicMetadata,
  verifyMusicImportTarget,
  type MusicFulfillmentPayload,
} from "./fulfillment.js";
import {
  assertMusicImportExecution,
  claimMusicImportExecution,
  releaseUntouchedMusicImportExecution,
  type MusicImportExecutionOwner,
} from "./execution-claim.js";
import {
  analyzeFile,
  ImportExecutor,
  planImport,
  captureTargetContainment,
  partialPathFor,
  sourceContentSnapshot,
  type FfprobeRunner,
  type ImportPolicy,
  type TechnicalMediaInfo,
} from "@mediarr/storage";

/**
 * Post-download music import for Soulseek — the truth-first, JOURNALED tail of the flow. NO
 * Soulseek-specific filesystem operations: Media Truth verifies the ACTUAL files (a file named
 * .flac is not trusted FLAC until analyzed), each file is matched to a MusicBrainz-backed track by
 * number/title + DURATION confidence, and only verified files are placed through the File Operation
 * Journal + Music domain repositories. Missing-track imports never touch existing files; duplicates
 * are skipped unless an upgrade is allowed.
 */

export interface SoulseekImportPolicy {
  requireLossless: boolean;
  allowUpgrade?: boolean;
  /** duration tolerance (seconds) when matching a file to a track */
  durationToleranceSeconds?: number;
  /** keep the downloaded source file after import. Default FALSE — Soulseek transfers are not
   *  seeding, so the download is released (moved) into the library rather than duplicated. */
  preserveSource?: boolean;
}

export interface TrackFulfillment {
  trackId: string;
  discNumber: number;
  trackNumber: number;
  title: string;
  file: string;
  codec: string;
  durationSeconds: number | null;
  durationConfidence: number; // 0..1
}
export interface RejectedFile {
  file: string;
  reason: string;
}
export interface SoulseekImportResult {
  status: "imported" | "partial" | "failed" | "nothing_to_import" | "needs_review";
  fulfilled: TrackFulfillment[];
  rejected: RejectedFile[];
  reason: string | null;
}

interface TrackTarget {
  id: string;
  discNumber: number;
  trackNumber: number;
  title: string;
  durationSeconds: number | null;
  hasFile: boolean;
}

export class SoulseekMusicImport {
  constructor(
    private readonly db: Db,
    private readonly opts: {
      importPolicy: ImportPolicy;
      musicLibraryRoot: string;
      ffprobeRunner?: FfprobeRunner;
      namingEngine?: NamingEngine;
      pathMapper: { toContainedRelative(p: string): Promise<string | null> };
      authorizeWrite?: () => Promise<EffectCapability | null>;
      authorizeMutate?: (transaction?: Db) => Promise<EffectCapability | null>;
      assertActive?: () => Promise<void>;
      assertTransactionActive?: (transaction: Db) => Promise<void>;
      executionOwnerId?: string;
      signal?: AbortSignal;
      /**
       * Partial takeover (ledger #218): every destination is checked before its journal is written
       * and again at each journal step; refused destinations place nothing.
       */
      verifyTarget?: (targetPath: string) => Promise<boolean>;
      /**
       * Partial takeover: the tracks (`track:<id>`) this payload maps to, plus `unmatched-file:<name>`
       * for audio that matches no track of the edition. Refusal refuses the whole import.
       */
      verifyImportResources?: (resourceRefs: string[]) => Promise<boolean>;
    }
  ) {}

  async importAlbumTransfer(input: {
    resourceRef: string;
    albumIdentityId: string;
    completedPath: string; // Mediarr-controlled relative batch destination
    policy: SoulseekImportPolicy;
    binding?: MusicImportBinding;
    transferId?: string;
    qualityPolicy?: MusicQualityEvidence;
  }): Promise<SoulseekImportResult> {
    return this.#importTransfer(input);
  }

  /** Desired input comes only from the durable, bounded transfer envelope. */
  async importDesiredRenditionTransfer(input: {
    transferId: string;
  }): Promise<SoulseekImportResult> {
    try {
      const { envelope } = await readDesiredRenditionImportTransfer(this.db, input.transferId);
      const scoped = new SoulseekMusicImport(this.db, {
        ...this.opts,
        musicLibraryRoot: envelope.desiredBinding.root.path,
      });
      return await scoped.#importTransfer(
        {
          resourceRef: `music-rendition-desired:${envelope.binding.representationId}`,
          albumIdentityId: envelope.binding.albumIdentityId,
          completedPath: envelope.destination,
          policy: envelope.policy,
          binding: envelope.binding,
          transferId: input.transferId,
        },
        envelope.binding,
        envelope.desiredBinding
      );
    } catch {
      return {
        status: "needs_review",
        fulfilled: [],
        rejected: [],
        reason: "Desired Music transfer evidence requires review",
      };
    }
  }

  async reconcileDesiredRenditionTransfer(input: {
    transferId: string;
  }): Promise<SoulseekImportResult> {
    try {
      const { envelope } = await readDesiredRenditionImportTransfer(this.db, input.transferId);
      const intents = await this.db
        .selectFrom("music_import_fulfillments")
        .select(["plan_id", "status"])
        .where("transfer_id", "=", input.transferId)
        .limit(2)
        .execute();
      if (intents.length !== 1 || intents[0]!.status !== "completed")
        throw new Error("Unproven desired receipt");
      const fulfilled = await fulfillMusicRenditionImport(
        this.db,
        intents[0]!.plan_id,
        input.transferId,
        envelope.binding.albumIdentityId,
        envelope.desiredBinding.root.path,
        {},
        envelope.binding,
        true,
        envelope.desiredBinding
      );
      return { status: "imported", fulfilled: [fulfilled], rejected: [], reason: null };
    } catch {
      return {
        status: "needs_review",
        fulfilled: [],
        rejected: [],
        reason: "Desired Music receipts require review; no new effects are authorized",
      };
    }
  }

  async importRenditionTransfer(input: {
    resourceRef: string;
    albumIdentityId: string;
    completedPath: string;
    policy: SoulseekImportPolicy;
    binding: MusicRenditionBinding;
    transferId: string;
  }): Promise<SoulseekImportResult> {
    if (
      input.resourceRef !== `music-rendition:${input.binding.representationId}` ||
      input.albumIdentityId !== input.binding.albumIdentityId
    )
      return {
        status: "needs_review",
        fulfilled: [],
        rejected: [],
        reason: "Music rendition scope changed; review the transfer",
      };
    const scoped = new SoulseekMusicImport(this.db, {
      ...this.opts,
      musicLibraryRoot: input.binding.root.path,
    });
    return scoped.#importTransfer(input, input.binding);
  }

  /** Proof-only restart path: never enters source discovery, probing, planning or a writer frame. */
  async reconcileRenditionTransfer(input: {
    resourceRef: string;
    albumIdentityId: string;
    completedPath: string;
    policy: SoulseekImportPolicy;
    binding: MusicRenditionBinding;
    transferId: string;
  }): Promise<SoulseekImportResult> {
    const fulfilled: TrackFulfillment[] = [];
    const held = (): SoulseekImportResult => ({
      status: "needs_review",
      fulfilled,
      rejected: [],
      reason: "Music rendition receipts require review; no new effects are authorized",
    });
    try {
      const binding = validateSavedMusicRenditionBinding(input.binding);
      if (
        input.resourceRef !== `music-rendition:${binding.representationId}` ||
        input.albumIdentityId !== binding.albumIdentityId
      )
        return held();
      const intents = await this.db
        .selectFrom("music_import_fulfillments")
        .select(["plan_id", "status"])
        .where("transfer_id", "=", input.transferId)
        .orderBy("plan_id")
        .limit(10_001)
        .execute();
      if (
        !intents.length ||
        intents.length > 10_000 ||
        intents.some((row) => row.status !== "completed")
      )
        return held();
      for (const intent of intents)
        fulfilled.push(
          await fulfillMusicRenditionImport(
            this.db,
            intent.plan_id,
            input.transferId,
            binding.albumIdentityId,
            binding.root.path,
            {},
            input.binding,
            true
          )
        );
      if (new Set(fulfilled.map((row) => row.trackId)).size !== fulfilled.length) return held();
      return {
        status: fulfilled.length === binding.tracks.length ? "imported" : "partial",
        fulfilled,
        rejected: [],
        reason: null,
      };
    } catch {
      return held();
    }
  }

  async #importTransfer(
    input: {
      resourceRef: string;
      albumIdentityId: string;
      completedPath: string;
      policy: SoulseekImportPolicy;
      binding?: MusicImportBinding | MusicRenditionBinding;
      transferId?: string;
      qualityPolicy?: MusicQualityEvidence;
    },
    rendition?: MusicRenditionBinding,
    desired?: MusicDesiredRenditionBinding
  ): Promise<SoulseekImportResult> {
    const transferId =
      input.transferId ??
      `direct:${createHash("sha256")
        .update(JSON.stringify([input.resourceRef, input.albumIdentityId, input.completedPath]))
        .digest("hex")}`;
    const fulfilled: TrackFulfillment[] = [];
    const rejected: RejectedFile[] = [];
    const recoveredSources = new Set<string>();
    const review = (reason: string): SoulseekImportResult => ({
      status: "needs_review",
      fulfilled,
      rejected,
      reason,
    });
    let binding: MusicImportBinding | MusicRenditionBinding;
    let retainedBinding = input.binding;
    const assertBinding = (connection: Db, evidence: MusicImportBinding | MusicRenditionBinding) =>
      desired
        ? assertFreshMusicDesiredRenditionBinding(connection, desired)
        : rendition
          ? assertMusicRenditionBinding(connection, evidence)
          : assertMusicImportBinding(connection, evidence as MusicImportBinding);
    const fulfill = (planId: string, evidence?: MusicImportBinding | MusicRenditionBinding) =>
      rendition
        ? fulfillMusicRenditionImport(
            this.db,
            planId,
            transferId,
            input.albumIdentityId,
            this.opts.musicLibraryRoot,
            this.opts,
            evidence as MusicRenditionBinding,
            false,
            desired
          )
        : fulfillMusicImport(
            this.db,
            planId,
            transferId,
            input.albumIdentityId,
            this.opts.musicLibraryRoot,
            this.opts,
            evidence as MusicImportBinding | undefined
          );
    const journalTransaction = <T>(trx: Db, edit: (locked: Db) => Promise<T>) =>
      rendition ? withMusicRenditionImportWrite(trx, rendition, edit) : edit(trx);
    try {
      await requireMusicMetadata(this.opts);
      // Recover before looking for downloaded files: a completed move has consumed its source.
      const intents = await this.db
        .selectFrom("music_import_fulfillments")
        .select("plan_id")
        .where("transfer_id", "=", transferId)
        .orderBy("created_at")
        .orderBy("plan_id")
        .limit(10_001)
        .execute();
      if (intents.length > 10_000)
        return review("Music import recovery exceeds its evidence limit");
      if (desired && intents.length > 1)
        return review("Desired Music import has conflicting receipts");
      for (const reference of intents) {
        const intent = await readMusicImportIntent(this.db, reference.plan_id, transferId);
        const payload = JSON.parse(intent.payload) as
          MusicFulfillmentPayload | MusicRenditionFulfillmentPayload;
        retainedBinding ??= payload.binding;
        fulfilled.push(await fulfill(intent.plan_id, retainedBinding));
        recoveredSources.add(path.resolve(payload.source));
      }
      if (desired && fulfilled.length === 1)
        return { status: "imported", fulfilled, rejected, reason: null };
      binding =
        retainedBinding ?? (await captureMusicImportBinding(this.db, input.albumIdentityId));
      if (binding.albumIdentityId !== input.albumIdentityId)
        return review("Music import target changed; review the transfer");
      await assertBinding(this.db, binding);
    } catch {
      const pending = await this.db
        .selectFrom("music_import_fulfillments")
        .select("plan_id")
        .where("transfer_id", "=", transferId)
        .executeTakeFirst();
      return {
        status: pending ? "needs_review" : "failed",
        fulfilled,
        rejected,
        reason: "Music import target or authority changed; review before retrying",
      };
    }
    const durable = input.transferId
      ? await this.db
          .selectFrom("soulseek_transfers")
          .select(["id", "candidate"])
          .where("id", "=", input.transferId)
          .executeTakeFirst()
      : undefined;
    const qualityPolicy =
      desired?.quality ??
      rendition?.quality ??
      input.qualityPolicy ??
      (durable ? undefined : await readMusicQualityPolicy(this.db, binding));
    const assertQuality = async (connection: Db = this.db) => {
      if (desired) await assertFreshMusicDesiredRenditionBinding(connection, desired);
      else if (rendition) await assertMusicRenditionBinding(connection, rendition);
      else await assertMusicQualityPolicy(connection, binding, qualityPolicy);
      if (qualityPolicy!.policy.minFormatTier === "lossless" && !input.policy.requireLossless)
        throw new MusicQualityPolicyError(
          "Music import format policy conflicts with its acquisition evidence"
        );
      if (qualityPolicy!.policy.renditionTarget?.tier === "lossy" && input.policy.requireLossless)
        throw new MusicQualityPolicyError(
          "Music import format policy conflicts with its rendition target"
        );
    };
    try {
      await assertQuality();
    } catch {
      return review("Music quality policy changed or its evidence is missing; review the transfer");
    }
    if (
      rendition &&
      binding.tracks.every((track) => fulfilled.some((row) => row.trackId === track.id))
    )
      return { status: "imported", fulfilled, rejected, reason: null };
    const localRoot = await this.opts.pathMapper.toContainedRelative(input.completedPath);
    if (!localRoot) {
      if (fulfilled.length)
        return { status: rendition ? "partial" : "imported", fulfilled, rejected, reason: null };
      return {
        status: "failed",
        fulfilled: [],
        rejected: [],
        reason: "completed path is not contained by a configured slskd path mapping",
      };
    }
    const files = (await collectAudio(localRoot)).filter(
      (file) => !recoveredSources.has(path.resolve(file))
    );
    if (desired && files.length !== 1)
      return review("Desired Music transfer must contain exactly one audio file");
    if (files.length === 0) {
      if (fulfilled.length)
        return { status: rendition ? "partial" : "imported", fulfilled, rejected, reason: null };
      // completed-path mismatch or nothing usable — actionable failure, NOT a silent success
      return {
        status: "failed",
        fulfilled: [],
        rejected: [],
        reason: `no audio files at completed path "${localRoot}" (path mapping or transfer mismatch)`,
      };
    }

    let remoteDiscs = new Map<string, number>();
    try {
      if (durable)
        remoteDiscs = musicRemoteDiscConstraints(
          durable.candidate,
          files.map((file) => path.basename(file)),
          desired ? 4 : rendition ? 3 : 2
        );
    } catch {
      return review("Saved Music file evidence is unavailable or ambiguous; review the transfer");
    }
    const mappings = rendition
      ? await this.db
          .selectFrom("music_representation_files")
          .select("track_id")
          .where("representation_id", "=", rendition.representationId)
          .where("edition_id", "=", rendition.editionId)
          .execute()
      : await this.db
          .selectFrom("track_file_mappings")
          .select("track_id")
          .where(
            "track_id",
            "in",
            binding.tracks.map((track) => track.id)
          )
          .execute();
    const fulfilledTrackIds = new Set(mappings.map((mapping) => mapping.track_id));
    const targets: TrackTarget[] = (desired ? [desired.track] : binding.tracks).map((track) => ({
      ...track,
      hasFile: fulfilledTrackIds.has(track.id),
    }));
    let naming = this.opts.namingEngine;
    let savedTemplates: MusicImportTemplates | undefined;
    let editionName: string | null;
    try {
      if (naming) {
        editionName = await readMusicImportEditionName(this.db, binding, (trx) =>
          assertBinding(trx, binding)
        );
      } else {
        const evidence = await readMusicImportNaming(this.db, binding, (trx) =>
          assertBinding(trx, binding)
        );
        editionName = evidence.editionName;
        savedTemplates = evidence.templates;
        naming = new NamingEngine({ templates: savedTemplates });
      }
    } catch {
      return review("Music edition naming evidence changed or is invalid; review the transfer");
    }
    // Albums with several discs may use the multi-disc template (disc folders such as "CD 02").
    const discCount = Math.max(1, ...binding.tracks.map((track) => track.discNumber));
    const mediaFormats =
      (
        await this.db
          .selectFrom("album_editions")
          .select("media_formats")
          .where("id", "=", binding.editionId)
          .executeTakeFirst()
      )?.media_formats ?? null;
    const claimed = new Set(fulfilled.map((track) => track.trackId));
    const probe = async (file: string) => {
      const source = await sourceContentSnapshot(file);
      const info = await analyzeFile(file, this.opts.ffprobeRunner);
      const after = await sourceContentSnapshot(file, source.identity);
      if (
        after.sha256 !== source.sha256 ||
        after.mtimeNs !== source.mtimeNs ||
        after.ctimeNs !== source.ctimeNs
      )
        throw new Error("source changed during probe");
      return { source, info };
    };
    // Partial scope: map the WHOLE payload before any journal write. A file that maps to a track
    // outside the reviewed rendition (or to no track of the edition) refuses the entire import.
    const probed = new Map<string, Awaited<ReturnType<typeof probe>>>();
    if (this.opts.verifyImportResources) {
      const scopeClaimed = new Set(claimed);
      const refs: string[] = [];
      for (const file of files) {
        let evidence: Awaited<ReturnType<typeof probe>>;
        try {
          evidence = await probe(file);
        } catch {
          continue; // unreadable files are rejected below and never placed
        }
        probed.set(file, evidence);
        if (evidence.info.audio.length === 0) continue;
        const scoped = matchTrack(
          path.relative(localRoot, file) || path.basename(file),
          evidence.info,
          targets,
          scopeClaimed,
          input.policy.durationToleranceSeconds ?? 8,
          remoteDiscs.get(path.basename(file)),
          binding.tracks
        );
        if (!scoped) {
          refs.push(`unmatched-file:${path.basename(file)}`);
          continue;
        }
        scopeClaimed.add(scoped.target.id);
        refs.push(`track:${scoped.target.id}`);
      }
      if (refs.length > 0 && !(await this.opts.verifyImportResources(refs)))
        return review(
          "Music payload maps files outside the reviewed rendition tracks; nothing was imported"
        );
    }

    for (const file of files) {
      // Media Truth — actual files are truth, filename claims are not
      let info: TechnicalMediaInfo;
      let source: Awaited<ReturnType<typeof sourceContentSnapshot>>;
      try {
        const evidence = probed.get(file) ?? (await probe(file));
        source = evidence.source;
        info = evidence.info;
      } catch (err) {
        rejected.push({ file, reason: `unreadable/corrupt audio: ${(err as Error).message}` });
        continue;
      }
      const codec = info.audio[0]?.codec ?? info.container ?? "unknown";
      if (info.audio.length === 0) {
        rejected.push({ file, reason: "no audio stream (corrupt or non-audio file)" });
        continue;
      }
      const actualTier = audioStreamQualityTier(info.audio.map((stream) => stream.codec));
      const actualGoal =
        desired?.audioGoal ?? rendition?.audioGoal ?? qualityPolicy?.policy.renditionTarget;
      if (
        actualGoal &&
        audioRenditionObservation(
          actualGoal,
          info.audio.map((stream) => stream.codec)
        ).status !== "matches"
      ) {
        rejected.push({
          file,
          reason: "actual audio streams do not prove the explicit rendition target",
        });
        continue;
      }
      if (input.policy.requireLossless && actualTier !== "lossless") {
        rejected.push({
          file,
          reason:
            "actual audio streams are not proven lossless - below required lossless (container and filename are not proof)",
        });
        continue;
      }
      if (actualTier === "unknown") {
        rejected.push({
          file,
          reason: "unclassified audio codec or mode; review actual quality before import",
        });
        continue;
      }

      const match = matchTrack(
        path.relative(localRoot, file) || path.basename(file),
        info,
        targets,
        claimed,
        input.policy.durationToleranceSeconds ?? 8,
        remoteDiscs.get(path.basename(file)),
        binding.tracks
      );
      if (!match) {
        rejected.push({ file, reason: "no matching wanted track (number/title/duration)" });
        continue;
      }
      if (match.target.hasFile) {
        rejected.push({
          file,
          reason: `track ${match.target.trackNumber} already present (duplicate; upgrades disabled)`,
        });
        continue;
      }

      const target = naming
        .track({
          artist: binding.artist,
          album: binding.title,
          ...(editionName !== null ? { edition: editionName } : {}),
          ...(binding.releaseYear != null ? { year: binding.releaseYear } : {}),
          disc: match.target.discNumber,
          discCount,
          medium: musicMediumForDisc(mediaFormats, match.target.discNumber),
          track: match.target.trackNumber,
          title: match.target.title,
          extension: path.extname(file) || `.${codec}`,
        })
        .fullPath(this.opts.musicLibraryRoot);

      const fulfillment: TrackFulfillment = {
        trackId: match.target.id,
        discNumber: match.target.discNumber,
        trackNumber: match.target.trackNumber,
        title: match.target.title,
        file: target,
        codec,
        durationSeconds: info.durationSeconds,
        durationConfidence: match.confidence,
      };
      if (
        (this.opts.verifyImportResources &&
          !(await this.opts.verifyImportResources([`track:${match.target.id}`]))) ||
        (this.opts.verifyTarget && !(await this.opts.verifyTarget(target)))
      )
        return review("Music import destination or track is outside the reviewed scope");
      let journaled = false;
      try {
        await requireMusicMetadata(this.opts);
        await assertQuality();
        await assertBinding(this.db, binding);
        if (savedTemplates) await assertMusicImportTemplates(this.db, savedTemplates);
        const containment = await captureTargetContainment(this.opts.musicLibraryRoot, target);
        const plan = await planImport({
          files: [
            {
              sourcePath: file,
              targetPath: target,
              role: "media",
              sourceContentSha256: source.sha256,
            },
          ],
          policy: this.opts.importPolicy,
          preserveSource: input.policy.preserveSource ?? false,
          probeCapabilities: false,
        });
        plan.captureTargetIdentity = true;
        const savedDesired = desired
          ? await readDesiredRenditionImportTransfer(this.db, transferId)
          : undefined;
        const payload:
          | MusicFulfillmentPayload
          | MusicRenditionFulfillmentPayload
          | MusicDesiredRenditionFulfillmentPayload = desired
          ? {
              version: 3,
              binding: desired.preparedBinding,
              desiredBinding: desired,
              transferIntegrity: savedDesired!.envelope.integrity,
              transferCorrelationId: savedDesired!.correlationId,
              libraryRoot: this.opts.musicLibraryRoot,
              containment,
              source: file,
              fulfillment,
            }
          : rendition
            ? {
                version: 2,
                binding: rendition,
                libraryRoot: this.opts.musicLibraryRoot,
                containment,
                source: file,
                fulfillment,
              }
            : {
                version: 1,
                binding: binding as MusicImportBinding,
                libraryRoot: this.opts.musicLibraryRoot,
                containment,
                source: file,
                fulfillment,
              };
        const owner: MusicImportExecutionOwner = {
          token: randomUUID(),
          ownerId: this.opts.executionOwnerId ?? "music-import",
          phase: "physical",
        };
        const executor = new ImportExecutor(this.db, {
          requireFreshArtifacts: true,
          ...(this.opts.signal ? { signal: this.opts.signal } : {}),
          guardJournalWrite: (trx, planId) =>
            journalTransaction(trx, async (locked) => {
              await assertMusicImportExecution(locked, planId, owner);
              await requireMusicMetadata(this.opts, locked);
              await assertQuality(locked);
            }),
          authorizeWrite: async () => {
            await requireMusicMetadata(this.opts);
            await assertMusicImportExecution(this.db, plan.id, owner);
            await assertQuality();
            return (await this.opts.authorizeWrite?.()) ?? null;
          },
          verifyTarget: async (destination) => {
            try {
              assertCapability(
                await this.opts.authorizeWrite?.(),
                "FILESYSTEM_WRITE",
                "music.import.execute"
              );
              await assertQuality();
              if (this.opts.verifyTarget && !(await this.opts.verifyTarget(destination)))
                return false;
              const allowed = [target, partialPathFor(target), path.dirname(target)].map((value) =>
                path.resolve(value)
              );
              return (
                allowed.includes(path.resolve(destination)) &&
                (await (rendition
                  ? verifyMusicRenditionImportTarget(
                      this.db,
                      plan.id,
                      payload as
                        MusicRenditionFulfillmentPayload | MusicDesiredRenditionFulfillmentPayload,
                      this.opts,
                      owner
                    )
                  : verifyMusicImportTarget(
                      this.db,
                      plan.id,
                      payload as MusicFulfillmentPayload,
                      this.opts,
                      owner
                    )))
              );
            } catch {
              return false;
            }
          },
        });
        const admitNewPlan = async (trx: Db) => {
          if (savedTemplates) await assertMusicImportTemplates(trx, savedTemplates);
          if (rendition)
            await admitMusicRenditionImport(
              trx,
              plan.id,
              transferId,
              payload as MusicRenditionFulfillmentPayload | MusicDesiredRenditionFulfillmentPayload,
              this.opts
            );
          else
            await admitMusicImport(
              trx,
              plan.id,
              transferId,
              payload as MusicFulfillmentPayload,
              this.opts
            );
          await assertQuality(trx);
          await claimMusicImportExecution(trx, plan.id, owner, (admitted) =>
            requireMusicMetadata(this.opts, admitted)
          );
          if (savedTemplates) await assertMusicImportTemplates(trx, savedTemplates);
        };
        await executor.createPlan(plan, (trx) =>
          rendition
            ? journalTransaction(trx, admitNewPlan)
            : savedTemplates
              ? withRepresentationWrite(trx, admitNewPlan)
              : admitNewPlan(trx)
        );
        journaled = true;
        let completed = false;
        try {
          const report = await executor.execute(plan.id);
          if (report.status !== "completed")
            return review("Music import journal requires review before retrying");
          fulfilled.push(await fulfill(plan.id, binding));
          completed = true;
        } finally {
          // Only the unwound current owner may release a proven untouched plan; ambiguity stays held.
          if (!completed)
            await releaseUntouchedMusicImportExecution(this.db, plan.id, owner, (trx) =>
              requireMusicMetadata(this.opts, trx)
            ).catch(() => undefined);
        }
        claimed.add(match.target.id);
        match.target.hasFile = true;
      } catch (error) {
        if (
          error instanceof MusicQualityPolicyError ||
          error instanceof MusicRenditionBindingError ||
          error instanceof MusicImportNamingError
        )
          return review(error.message);
        if (journaled)
          return review(
            "Music import is pending; review placed files or restore authority before recovery"
          );
        const pending = await this.db
          .selectFrom("music_import_fulfillments")
          .select("plan_id")
          .where("edition_id", "=", binding.editionId)
          .where("status", "=", "pending")
          .executeTakeFirst();
        if (pending)
          return review("Music import is already pending; recover the existing journal first");
        rejected.push({
          file,
          reason: "Music import target or authority changed; review before retrying",
        });
        break;
      }
    }

    if (fulfilled.length === 0) {
      return {
        status: "failed",
        fulfilled,
        rejected,
        reason: rejected[0]?.reason ?? "no tracks imported",
      };
    }
    const status =
      rejected.length === 0 &&
      (!rendition ||
        (desired ? [desired.track] : binding.tracks).every((track) =>
          fulfilled.some((row) => row.trackId === track.id)
        ))
        ? "imported"
        : "partial";
    return { status, fulfilled, rejected, reason: null };
  }
}

// -- helpers -----------------------------------------------------------------

function matchTrack(
  file: string,
  info: TechnicalMediaInfo,
  targets: TrackTarget[],
  claimed: Set<string>,
  tolerance: number,
  remoteDisc?: number,
  editionTracks: Pick<TrackTarget, "id" | "title">[] = targets
): { target: TrackTarget; confidence: number } | null {
  const evidence = musicFilenameEvidence(file);
  if (
    evidence.conflict ||
    (remoteDisc !== undefined && evidence.discNumber !== null && remoteDisc !== evidence.discNumber)
  )
    return null;
  const base = musicAudioFilenameStem(evidence.basename).toLowerCase();
  const titleIds = new Set(
    editionTracks.filter((track) => musicPhraseHit(base, track.title)).map((track) => track.id)
  );
  let best: { target: TrackTarget; confidence: number } | null = null;
  let tied = false;
  for (const t of targets) {
    if (claimed.has(t.id)) continue;
    if (evidence.discNumber !== null && evidence.discNumber !== t.discNumber) continue;
    if (remoteDisc !== undefined && remoteDisc !== t.discNumber) continue;
    const numHit = new RegExp(`(^|[^0-9])0*${t.trackNumber}([^0-9]|$)`).test(base);
    // A known title elsewhere in the full edition cannot be reassigned by a coincident number
    // and duration, even when that titled track is occupied or outside a desired-track slice.
    if (titleIds.size && !titleIds.has(t.id)) continue;
    const titleHit = titleIds.has(t.id);
    const knownDuration =
      typeof t.durationSeconds === "number" &&
      Number.isFinite(t.durationSeconds) &&
      t.durationSeconds > 0;
    const measuredDuration =
      typeof info.durationSeconds === "number" &&
      Number.isFinite(info.durationSeconds) &&
      info.durationSeconds > 0;
    let durationHit = false;
    if (knownDuration && measuredDuration) {
      durationHit =
        Number.isFinite(tolerance) &&
        tolerance >= 0 &&
        Math.abs(t.durationSeconds! - info.durationSeconds!) <= tolerance;
      if (!durationHit) continue;
    }
    // A number alone is positional evidence. Only a canonical title or an actual measured,
    // positive duration match can corroborate it; absent duration never earns confidence.
    if (!titleHit && !(numHit && durationHit)) continue;
    const confidence = (titleHit ? 0.6 : 0.4) + (durationHit ? 0.4 : 0);
    if (!best || confidence > best.confidence) {
      best = { target: t, confidence: Math.min(1, confidence) };
      tied = false;
    } else if (confidence === best.confidence) tied = true;
  }
  return tied ? null : best;
}

async function collectAudio(root: string): Promise<string[]> {
  const st = await stat(root).catch(() => null);
  if (!st) return [];
  const isAudio = (p: string): boolean => isMusicAudioExtension(path.extname(p).slice(1));
  if (st.isFile()) return isAudio(root) ? [root] : [];
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) await walk(full);
      else if (isAudio(full)) out.push(full);
    }
  };
  await walk(root);
  return out.sort();
}

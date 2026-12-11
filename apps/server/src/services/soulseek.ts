import type { Db } from "@mediarr/database";
import { isPostgresDb } from "@mediarr/database";
import { z } from "zod";
import type { SafeHttpClient } from "@mediarr/networking";
import type { SecretBox } from "@mediarr/config";
import type { NamingEngine } from "@mediarr/naming";
import {
  RemotePathMapper,
  type FfprobeRunner,
  type ImportPolicy,
  type PathMapping,
} from "@mediarr/storage";
import {
  SlskdClient,
  SoulseekAcquisition,
  SlskdDownloadExecutor,
  SoulseekMusicImport,
  SoulseekTransferManager,
  albumEscalation,
  missingTrackEscalation,
  captureMusicImportBinding,
  readMusicQualityPolicy,
  assertMusicQualityPolicy,
  MusicQualityPolicyError,
  type MusicQualityEvidence,
  type MusicImportBinding,
  type SoulseekPolicy,
  type SoulseekImportPolicy,
  type WantedTrack,
  captureMusicRenditionBinding,
  assertMusicRenditionBinding,
  type MusicRenditionTarget,
  type SoulseekRenditionTransferAuthority,
  readMusicRenditionTrackState,
  captureMusicDesiredRenditionBinding,
  assertFreshMusicDesiredRenditionBinding,
  readDesiredRenditionImportTransfer,
} from "@mediarr/soulseek";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import { withMusicRepresentationWrite } from "@mediarr/domain";
import { openSettings } from "./secret-fields.js";

/**
 * M-slskd — the PRODUCT runtime wiring for Soulseek/slskd. The `@mediarr/soulseek` package is
 * substantial but was never composed inside apps/server; this service is the missing link. It reads
 * the configured slskd integration, runs the EXISTING escalation → decision → transfer → journaled
 * music import pipeline (no second, parallel Soulseek flow), and degrades cleanly when slskd is
 * unconfigured/disabled.
 */
export interface SoulseekAcquireResult {
  status:
    "fulfilled" | "partial" | "no-winner" | "degraded" | "unconfigured" | "failed" | "blocked";
  reason: string | null;
  fulfilledTracks: number;
  winnerUsername: string | null;
}

export class SoulseekService {
  constructor(
    private readonly db: Db,
    private readonly http: SafeHttpClient,
    private readonly opts: {
      musicLibraryRoot: string;
      secretBox?: SecretBox;
      ffprobeRunner?: FfprobeRunner;
      namingEngine?: NamingEngine;
      /** poll cadence + ceiling for the transfer wait (tests inject a fast/immediate transfer) */
      pollMs?: number;
      maxPollMs?: number;
      authorizeWrite?: () => Promise<EffectCapability | null>;
      authorizeMutate?: (transaction?: Db) => Promise<EffectCapability | null>;
      /** Partial takeover (ledger #218): destination/pinned-track checks before journal writes. */
      verifyTarget?: (targetPath: string) => Promise<boolean>;
      verifyImportResources?: (resourceRefs: string[]) => Promise<boolean>;
    }
  ) {}

  get musicLibraryRoot(): string {
    return this.opts.musicLibraryRoot;
  }

  /** Original completed receipt proof only: no integration, provider, probe or mutation authority. */
  async verifyDesiredRenditionAcquisition(
    input: {
      target: MusicRenditionTarget;
      trackId: string;
      expectedPreparedRevision: string;
      expectedDesiredRevision: string;
      executionJobId: string;
      transferId: string;
    },
    connection: Db = this.db
  ): Promise<boolean> {
    try {
      const uuid = z.string().uuid(),
        hash = z.string().regex(/^[a-f0-9]{64}$/);
      const expected = z
        .object({
          target: z
            .object({ albumIdentityId: uuid, editionId: uuid, representationId: uuid })
            .strict(),
          trackId: uuid,
          expectedPreparedRevision: hash,
          expectedDesiredRevision: hash,
          executionJobId: uuid,
          transferId: uuid,
        })
        .parse(input);
      const read = async (db: Db) => {
        const rows = await db
          .selectFrom("soulseek_transfers")
          .select("id")
          .where("correlation_id", "=", `music-rendition-desired-job:${expected.executionJobId}`)
          .limit(2)
          .execute();
        if (rows.length !== 1 || rows[0]!.id !== expected.transferId) return false;
        const { envelope } = await readDesiredRenditionImportTransfer(db, expected.transferId);
        const b = envelope.binding;
        if (
          b.albumIdentityId !== expected.target.albumIdentityId ||
          b.editionId !== expected.target.editionId ||
          b.representationId !== expected.target.representationId ||
          b.revision !== expected.expectedPreparedRevision ||
          envelope.desiredBinding.revision !== expected.expectedDesiredRevision ||
          envelope.trackId !== expected.trackId
        )
          return false;
        const importer = new SoulseekMusicImport(db, {
          musicLibraryRoot: envelope.desiredBinding.root.path,
          pathMapper: new RemotePathMapper([]),
          importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
        });
        const proof = await importer.reconcileDesiredRenditionTransfer({
          transferId: expected.transferId,
        });
        return (
          proof.status === "imported" &&
          proof.fulfilled.length === 1 &&
          proof.fulfilled[0]!.trackId === expected.trackId
        );
      };
      if (connection.isTransaction) return await read(connection);
      const tx = connection.transaction();
      return await (
        isPostgresDb(connection) ? tx.setIsolationLevel("repeatable read") : tx
      ).execute(read);
    } catch {
      return false;
    }
  }

  /** Desired execution keeps the original prepared binding and resumes only its own saved batch. */
  async acquireDesiredRendition(input: {
    target: MusicRenditionTarget;
    trackId: string;
    expectedPreparedRevision: string;
    expectedDesiredRevision: string;
    executionJobId: string;
    executionOwnerId?: string;
    signal?: AbortSignal;
    assertActive: (transaction?: Db) => Promise<void>;
    authorizeDownload: (transaction?: Db) => Promise<EffectCapability | null>;
  }): Promise<SoulseekAcquireResult & { transferId: string | null }> {
    let transferId: string | null = null;
    const result = (
      status: SoulseekAcquireResult["status"],
      reason: string | null,
      fulfilledTracks = 0,
      winnerUsername: string | null = null
    ) => ({ status, reason, fulfilledTracks, winnerUsername, transferId });
    try {
      const uuid = z.string().uuid(),
        revision = z.string().regex(/^[a-f0-9]{64}$/);
      const expected = Object.freeze(
        z
          .object({
            albumIdentityId: uuid,
            editionId: uuid,
            representationId: uuid,
            trackId: uuid,
            preparedRevision: revision,
            desiredRevision: revision,
          })
          .strict()
          .parse({
            ...input.target,
            trackId: input.trackId,
            preparedRevision: input.expectedPreparedRevision,
            desiredRevision: input.expectedDesiredRevision,
          })
      );
      const jobId = uuid.parse(input.executionJobId);
      const target = Object.freeze({
        albumIdentityId: expected.albumIdentityId,
        editionId: expected.editionId,
        representationId: expected.representationId,
      });
      const active = input.assertActive,
        download = input.authorizeDownload,
        signal = input.signal;
      const executionOwnerId = input.executionOwnerId;
      const existing = await this.db
        .selectFrom("soulseek_transfers")
        .select(["id", "username"])
        .where("correlation_id", "=", `music-rendition-desired-job:${jobId}`)
        .limit(2)
        .execute();
      if (existing.length > 1) throw new Error("Ambiguous desired Music execution");
      if (
        existing[0] &&
        (await this.verifyDesiredRenditionAcquisition({
          target,
          trackId: expected.trackId,
          expectedPreparedRevision: expected.preparedRevision,
          expectedDesiredRevision: expected.desiredRevision,
          executionJobId: jobId,
          transferId: existing[0].id,
        }))
      ) {
        transferId = existing[0].id;
        return result("fulfilled", null, 1, existing[0].username);
      }
      const authorize = async (trx: Db = this.db) => {
        if (signal?.aborted) throw new Error("Desired Music acquisition cancelled");
        await active(trx);
        assertCapability(
          await this.opts.authorizeMutate?.(trx),
          "DB_MUTATE",
          "music.rendition.desired.acquire"
        );
        assertCapability(await download(trx), "ACQUISITION", "music.rendition.desired.acquire");
        await active(trx);
        if (signal?.aborted) throw new Error("Desired Music acquisition cancelled");
      };
      await authorize();
      const integration = await this.#integration();
      if (!integration)
        return result("unconfigured", "slskd requires an enabled integration with pathMappings");
      const { client, pathMapper } = integration;
      const executor = new SlskdDownloadExecutor(client);
      const manager = new SoulseekTransferManager(this.db, executor);
      const saved = await manager.forDesiredRenditionExecution(jobId, expected);
      transferId = saved?.id ?? null;
      const prepared = saved?.binding ?? (await captureMusicRenditionBinding(this.db, target));
      if (prepared.revision !== expected.preparedRevision)
        throw new Error("Prepared Music binding changed");
      const track = prepared.tracks.find((t) => t.id === expected.trackId);
      if (!track) throw new Error("Desired Music track changed");
      const desired =
        saved?.desiredBinding ??
        (await captureMusicDesiredRenditionBinding(this.db, {
          target,
          preparedBinding: prepared,
          track,
        }));
      if (desired.revision !== expected.desiredRevision)
        throw new Error("Desired Music binding changed");
      const scope = {
        albumId: target.albumIdentityId,
        editionId: target.editionId,
        representationId: target.representationId,
      };
      const resourceRef = `music-rendition-desired:${target.representationId}`;
      const assertTransferActive = async (trx: Db = this.db) => {
        const association = async () => {
          const current = await new SoulseekTransferManager(
            trx,
            executor
          ).forDesiredRenditionExecution(jobId, expected);
          if (transferId && current?.id !== transferId)
            throw new Error("Desired Music execution association changed");
          transferId ??= current?.id ?? null;
        };
        await active(trx);
        await association();
        await active(trx);
        await association();
        if (signal?.aborted) throw new Error("Desired Music acquisition cancelled");
      };
      const assertCurrent = async () =>
        withMusicRepresentationWrite(this.db, scope, async (trx) => {
          await authorize(trx);
          await assertMusicRenditionBinding(trx, prepared);
          await assertFreshMusicDesiredRenditionBinding(trx, desired);
        });
      const importer = new SoulseekMusicImport(this.db, {
        musicLibraryRoot: desired.root.path,
        pathMapper,
        importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
        authorizeWrite: this.opts.authorizeWrite ?? (async () => null),
        authorizeMutate: this.opts.authorizeMutate ?? (async () => null),
        ...(this.opts.verifyTarget ? { verifyTarget: this.opts.verifyTarget } : {}),
        ...(this.opts.verifyImportResources
          ? { verifyImportResources: this.opts.verifyImportResources }
          : {}),
        assertActive: () => assertTransferActive(),
        assertTransactionActive: assertTransferActive,
        ...(this.opts.ffprobeRunner ? { ffprobeRunner: this.opts.ffprobeRunner } : {}),
        ...(this.opts.namingEngine ? { namingEngine: this.opts.namingEngine } : {}),
        ...(executionOwnerId ? { executionOwnerId } : {}),
        ...(signal ? { signal } : {}),
      });
      const authority: SoulseekRenditionTransferAuthority = {
        assertActive: assertTransferActive,
        authorizeMutate: (trx) => this.opts.authorizeMutate?.(trx) ?? Promise.resolve(null),
      };
      let username = saved?.username ?? null;
      if (!saved) {
        await assertCurrent();
        const capabilities = await client.capabilities(assertCurrent);
        if (!capabilities.supportsDownloads)
          return result("unconfigured", "Desired Music requires isolated slskd batches");
        const decision = await new SoulseekAcquisition(this.db, client).searchAndDecide(
          resourceRef,
          missingTrackEscalation(prepared.artist, [desired.track]),
          [desired.track],
          { ...desired.quality.policy, renditionTarget: desired.audioGoal },
          {
            qualityPolicy: desired.quality,
            editionTracks: prepared.tracks,
            albumIdentity: { artist: prepared.artist, title: prepared.title },
            assertCurrent,
            restrictionResourceRef: `album:${target.albumIdentityId}`,
            renditionEvidence: {
              representationId: target.representationId,
              bindingRevision: desired.revision,
              rootFolderId: desired.root.id,
              audioGoal: desired.audioGoal,
            },
            persistEvidence: (edit) =>
              withMusicRepresentationWrite(this.db, scope, async (trx) => {
                await authorize(trx);
                await assertMusicRenditionBinding(trx, prepared);
                await assertFreshMusicDesiredRenditionBinding(trx, desired);
                const evidence = await edit(trx);
                await authorize(trx);
                await assertMusicRenditionBinding(trx, prepared);
                await assertFreshMusicDesiredRenditionBinding(trx, desired);
                return evidence;
              }),
          }
        );
        if (decision.degraded) return result("degraded", decision.reason);
        if (!decision.winner) return result("no-winner", decision.reason);
        if (!decision.selectedSnapshotId)
          return result("failed", "Selected desired candidate lacks decision evidence");
        transferId = await manager.startDesiredRendition({
          resourceRef,
          albumIdentityId: target.albumIdentityId,
          binding: prepared,
          desiredBinding: desired,
          candidate: decision.winner.candidate,
          snapshotId: decision.selectedSnapshotId,
          correlationId: `music-rendition-desired-job:${jobId}`,
          ...(signal ? { signal } : {}),
          ...authority,
          authorizeDownload: download,
        });
        username = decision.winner.candidate.username;
      }
      const deadline = Date.now() + (this.opts.maxPollMs ?? 10 * 60_000);
      while (Date.now() < deadline) {
        await assertTransferActive();
        const step = await manager.pollDesiredRenditionOnce(transferId!, importer, authority);
        if (
          step.state === "imported" &&
          step.import?.status === "imported" &&
          step.import.fulfilled.length === 1
        ) {
          if (
            !(await this.verifyDesiredRenditionAcquisition({
              target,
              trackId: expected.trackId,
              expectedPreparedRevision: expected.preparedRevision,
              expectedDesiredRevision: expected.desiredRevision,
              executionJobId: jobId,
              transferId: transferId!,
            }))
          )
            return result("blocked", "Desired Music completion proof changed", 0, username);
          return result("fulfilled", step.import.reason, 1, username);
        }
        if (step.state === "needs_review" || step.state === "imported")
          return result(
            "blocked",
            step.import?.reason ?? "Saved desired Music transfer requires review",
            0,
            username
          );
        if (["failed", "missing"].includes(step.state))
          return result(
            "failed",
            step.import?.reason ?? "Desired Music transfer failed",
            0,
            username
          );
        await new Promise((resolve) => setTimeout(resolve, this.opts.pollMs ?? 2000));
      }
      return result(
        "blocked",
        "Desired Music transfer remains pending; resume its saved batch",
        0,
        username
      );
    } catch {
      return result(
        "blocked",
        "Desired Music evidence or current authority changed; review required"
      );
    }
  }

  /** Internal exact-slot consumer. Prepared configuration alone cannot authorize any effects. */
  async acquireRendition(input: {
    target: MusicRenditionTarget;
    assertActive: (transaction?: Db) => Promise<void>;
    authorizeDownload: (transaction?: Db) => Promise<EffectCapability | null>;
    expectedBindingRevision?: string;
    executionJobId?: string;
    executionOwnerId?: string;
    signal?: AbortSignal;
  }): Promise<SoulseekAcquireResult> {
    const result = (
      status: SoulseekAcquireResult["status"],
      reason: string | null,
      fulfilledTracks = 0,
      winnerUsername: string | null = null
    ): SoulseekAcquireResult => ({ status, reason, fulfilledTracks, winnerUsername });
    const authorize = async (transaction: Db = this.db) => {
      await input.assertActive(transaction);
      assertCapability(
        await this.opts.authorizeMutate?.(transaction),
        "DB_MUTATE",
        "music.rendition.acquire"
      );
      assertCapability(
        await input.authorizeDownload(transaction),
        "ACQUISITION",
        "music.rendition.acquire"
      );
      await input.assertActive(transaction);
    };
    try {
      await authorize();
      const binding = await captureMusicRenditionBinding(this.db, input.target);
      if (
        input.expectedBindingRevision !== undefined &&
        binding.revision !== input.expectedBindingRevision
      )
        return result("blocked", "Queued Music rendition evidence changed; review required");
      const resourceRef = `music-rendition:${binding.representationId}`;
      const integration = await this.#integration();
      if (!integration)
        return result("unconfigured", "slskd requires an enabled integration with pathMappings");
      const { client, pathMapper } = integration;
      const executor = new SlskdDownloadExecutor(client);
      const manager = new SoulseekTransferManager(this.db, executor);
      let executionTransferId: string | undefined;
      const assertTransferActive = async (trx: Db = this.db) => {
        const assertAssociation = async () => {
          if (!input.executionJobId) return;
          const saved = await new SoulseekTransferManager(trx, executor).forRenditionExecution(
            input.executionJobId,
            binding
          );
          if (executionTransferId && saved?.id !== executionTransferId)
            throw new Error("Music rendition execution association changed");
          executionTransferId ??= saved?.id;
        };
        await input.assertActive(trx);
        await assertAssociation();
        await input.assertActive(trx);
        await assertAssociation();
      };
      const importer = new SoulseekMusicImport(this.db, {
        musicLibraryRoot: binding.root.path,
        pathMapper,
        importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
        authorizeWrite: this.opts.authorizeWrite ?? (async () => null),
        authorizeMutate: this.opts.authorizeMutate ?? (async () => null),
        ...(this.opts.verifyTarget ? { verifyTarget: this.opts.verifyTarget } : {}),
        ...(this.opts.verifyImportResources
          ? { verifyImportResources: this.opts.verifyImportResources }
          : {}),
        assertActive: () => assertTransferActive(),
        assertTransactionActive: assertTransferActive,
        ...(this.opts.ffprobeRunner ? { ffprobeRunner: this.opts.ffprobeRunner } : {}),
        ...(this.opts.namingEngine ? { namingEngine: this.opts.namingEngine } : {}),
        ...(input.executionOwnerId ? { executionOwnerId: input.executionOwnerId } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      });
      const authority: SoulseekRenditionTransferAuthority = {
        assertActive: assertTransferActive,
        authorizeMutate: (trx) => this.opts.authorizeMutate?.(trx) ?? Promise.resolve(null),
      };
      const assertCurrent = async () => {
        await authorize();
        await assertMusicRenditionBinding(this.db, binding);
        await authorize();
      };
      let transfer = input.executionJobId
        ? await manager.forRenditionExecution(input.executionJobId, binding)
        : await manager.activeFor(resourceRef);
      executionTransferId = transfer?.id;
      if (input.executionJobId && !transfer && (await manager.activeFor(resourceRef)))
        return result("blocked", "Another rendition transfer requires review");
      if (!transfer) {
        await assertCurrent();
        const { unmappedTracks: wanted } = await readMusicRenditionTrackState(this.db, binding);
        if (!wanted.length)
          return result(
            "blocked",
            "All rendition tracks have mappings; replacement requires explicit review"
          );
        const capabilities = await client.capabilities(assertCurrent);
        if (!capabilities.supportsDownloads)
          return result("unconfigured", "Music renditions require isolated slskd batches");
        const acquisition = new SoulseekAcquisition(this.db, client);
        const policy = { ...binding.quality.policy, renditionTarget: binding.audioGoal };
        const decision = await acquisition.searchAndDecide(
          resourceRef,
          [
            ...albumEscalation(binding.artist, binding.title),
            ...missingTrackEscalation(binding.artist, wanted),
          ],
          wanted,
          policy,
          {
            qualityPolicy: binding.quality,
            editionTracks: binding.tracks,
            albumIdentity: { artist: binding.artist, title: binding.title },
            assertCurrent,
            restrictionResourceRef: `album:${binding.albumIdentityId}`,
            renditionEvidence: {
              representationId: binding.representationId,
              bindingRevision: binding.revision,
              rootFolderId: binding.root.id,
              audioGoal: binding.audioGoal,
            },
            persistEvidence: (edit) =>
              withMusicRepresentationWrite(
                this.db,
                {
                  albumId: binding.albumIdentityId,
                  editionId: binding.editionId,
                  representationId: binding.representationId,
                },
                async (trx) => {
                  await authorize(trx);
                  await assertMusicRenditionBinding(trx, binding);
                  const saved = await edit(trx);
                  await authorize(trx);
                  await assertMusicRenditionBinding(trx, binding);
                  return saved;
                }
              ),
          }
        );
        if (decision.degraded) return result("degraded", decision.reason);
        if (!decision.winner) return result("no-winner", decision.reason);
        if (!decision.selectedSnapshotId)
          return result("failed", "Selected rendition candidate lacks decision evidence");
        const id = await manager.startRendition({
          resourceRef,
          albumIdentityId: binding.albumIdentityId,
          binding,
          candidate: decision.winner.candidate,
          snapshotId: decision.selectedSnapshotId,
          ...(input.executionJobId
            ? { correlationId: `music-rendition-job:${input.executionJobId}` }
            : {}),
          ...authority,
          authorizeDownload: input.authorizeDownload,
        });
        transfer = { id, username: decision.winner.candidate.username };
        executionTransferId = id;
      }
      const deadline = Date.now() + (this.opts.maxPollMs ?? 10 * 60_000);
      while (Date.now() < deadline) {
        await assertTransferActive();
        const step = await manager.pollRenditionOnce(transfer.id, importer, authority);
        if (step.state === "needs_review")
          return result(
            "blocked",
            step.import?.reason ?? "Saved rendition requires review",
            step.import?.fulfilled.length ?? 0,
            transfer.username
          );
        if (step.state === "imported" && step.import)
          return result(
            step.import.status === "imported" ? "fulfilled" : "partial",
            step.import.reason,
            step.import.fulfilled.length,
            transfer.username
          );
        if (["failed", "missing"].includes(step.state))
          return result(
            "failed",
            step.import?.reason ?? "Rendition transfer failed",
            0,
            transfer.username
          );
        await new Promise((resolve) => setTimeout(resolve, this.opts.pollMs ?? 2000));
      }
      return result(
        "failed",
        "Rendition transfer did not complete within the window",
        0,
        transfer.username
      );
    } catch {
      return result(
        "blocked",
        "Music rendition evidence or current authority changed; review required"
      );
    }
  }

  /** Local mapping only: continuation must not contact slskd or initiate another download. */
  async importPathMapper(): Promise<RemotePathMapper | null> {
    return (await this.#integration())?.pathMapper ?? null;
  }

  /** Load the enabled slskd integration → an SlskdClient, or null when unconfigured. */
  async #integration(): Promise<{ client: SlskdClient; pathMapper: RemotePathMapper } | null> {
    const row = await this.db
      .selectFrom("integrations")
      .select(["settings"])
      .where("kind", "=", "slskd")
      .where("enabled", "=", 1)
      .executeTakeFirst();
    if (!row) return null;
    const settings = openSettings(row.settings, this.opts.secretBox) as {
      url?: string;
      apiKey?: string;
      pathMappings?: PathMapping[];
    };
    if (
      !settings.url ||
      !Array.isArray(settings.pathMappings) ||
      settings.pathMappings.length !== 1 ||
      !isPathMapping(settings.pathMappings[0])
    )
      return null;
    return {
      client: new SlskdClient(this.http, {
        baseUrl: settings.url,
        getApiKey: async () => settings.apiKey ?? null,
      }),
      pathMapper: new RemotePathMapper(settings.pathMappings),
    };
  }

  /** True when a slskd integration is configured + enabled (search-source discovery). */
  async isConfigured(): Promise<boolean> {
    const integration = await this.#integration();
    return integration !== null && (await integration.client.capabilities()).supportsDownloads;
  }

  /**
   * Full runtime path for one album: configured integration → search orchestration (escalation) →
   * candidate → decision → download executor → transfer → journaled music import → fulfillment.
   */
  async acquireAlbum(input: {
    albumIdentityId: string;
    resourceRef: string;
    policy?: Partial<SoulseekPolicy>;
    importPolicy?: Partial<SoulseekImportPolicy>;
    assertActive?: () => Promise<void>;
    assertTransactionActive?: (transaction: Db) => Promise<void>;
    executionOwnerId?: string;
    signal?: AbortSignal;
  }): Promise<SoulseekAcquireResult> {
    const integration = await this.#integration();
    if (!integration)
      return {
        status: "unconfigured",
        reason: "slskd requires an enabled integration with pathMappings",
        fulfilledTracks: 0,
        winnerUsername: null,
      };
    const { client, pathMapper } = integration;

    let binding: MusicImportBinding;
    try {
      binding = await captureMusicImportBinding(this.db, input.albumIdentityId);
    } catch (error) {
      return {
        status: "blocked",
        reason: (error as Error).message,
        fulfilledTracks: 0,
        winnerUsername: null,
      };
    }

    const executor = new SlskdDownloadExecutor(client);
    const importer = new SoulseekMusicImport(this.db, {
      authorizeWrite: this.opts.authorizeWrite ?? (async () => null),
      authorizeMutate: this.opts.authorizeMutate ?? (async () => null),
      ...(this.opts.verifyTarget ? { verifyTarget: this.opts.verifyTarget } : {}),
      ...(this.opts.verifyImportResources
        ? { verifyImportResources: this.opts.verifyImportResources }
        : {}),
      ...(input.assertActive ? { assertActive: input.assertActive } : {}),
      ...(input.assertTransactionActive
        ? { assertTransactionActive: input.assertTransactionActive }
        : {}),
      ...(input.executionOwnerId ? { executionOwnerId: input.executionOwnerId } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true } as ImportPolicy,
      musicLibraryRoot: this.opts.musicLibraryRoot,
      pathMapper,
      ...(this.opts.ffprobeRunner ? { ffprobeRunner: this.opts.ffprobeRunner } : {}),
      ...(this.opts.namingEngine ? { namingEngine: this.opts.namingEngine } : {}),
    });
    const manager = new SoulseekTransferManager(this.db, executor);
    let transfer = await manager.activeFor(input.resourceRef);
    if (!transfer) {
      // Any mapping occupies a track, even if its asset is marked missing. Upgrades need review.
      // Resume saved transfers above before applying this new-search admission rule.
      const occupied = await this.db
        .selectFrom("tracks")
        .select("tracks.id")
        .where("album_edition_id", "=", binding.editionId)
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom("track_file_mappings")
              .select("track_id")
              .whereRef("track_file_mappings.track_id", "=", "tracks.id")
          )
        )
        .limit(10_001)
        .execute();
      const occupiedIds = new Set(occupied.map((track) => track.id));
      const wanted: WantedTrack[] = binding.tracks.filter((track) => !occupiedIds.has(track.id));
      if (wanted.length === 0)
        return {
          status: "blocked",
          reason:
            "All edition tracks already have files; replacement requires explicit upgrade review",
          fulfilledTracks: 0,
          winnerUsername: null,
        };
      let qualityPolicy: MusicQualityEvidence;
      try {
        qualityPolicy = await readMusicQualityPolicy(this.db, binding, input.policy);
      } catch (error) {
        if (!(error instanceof MusicQualityPolicyError)) throw error;
        return {
          status: "blocked",
          reason: error.message,
          fulfilledTracks: 0,
          winnerUsername: null,
        };
      }
      const capabilities = await client.capabilities();
      if (!capabilities.supportsDownloads) {
        return {
          status: "unconfigured",
          reason: `isolated batches require slskd 0.26.0 or newer (detected ${capabilities.version ?? "unknown"})`,
          fulfilledTracks: 0,
          winnerUsername: null,
        };
      }
      const policy = qualityPolicy.policy;
      const importPolicy: SoulseekImportPolicy = {
        preserveSource: false,
        ...input.importPolicy,
        requireLossless:
          policy.minFormatTier === "lossless" || input.importPolicy?.requireLossless === true,
        allowUpgrade: false,
      };
      const acquisition = new SoulseekAcquisition(this.db, client);
      await input.assertActive?.();
      let decision;
      try {
        const terms = [
          ...albumEscalation(binding.artist, binding.title),
          ...missingTrackEscalation(binding.artist, wanted),
        ];
        decision = await acquisition.searchAndDecide(input.resourceRef, terms, wanted, policy, {
          qualityPolicy,
          editionTracks: binding.tracks,
          albumIdentity: { artist: binding.artist, title: binding.title },
          assertCurrent: async () => {
            await input.assertActive?.();
            await assertMusicQualityPolicy(this.db, binding, qualityPolicy);
          },
        });
      } catch (error) {
        if (!(error instanceof MusicQualityPolicyError)) throw error;
        return {
          status: "blocked",
          reason: error.message,
          fulfilledTracks: 0,
          winnerUsername: null,
        };
      }
      if (decision.degraded)
        return {
          status: "degraded",
          reason: decision.reason,
          fulfilledTracks: 0,
          winnerUsername: null,
        };
      if (!decision.winner)
        return {
          status: "no-winner",
          reason: decision.reason,
          fulfilledTracks: 0,
          winnerUsername: null,
        };
      if (!decision.selectedSnapshotId)
        return {
          status: "failed",
          reason: "selected Soulseek candidate has no persisted decision evidence",
          fulfilledTracks: 0,
          winnerUsername: null,
        };
      let id: string;
      try {
        id = await manager.start({
          resourceRef: input.resourceRef,
          albumIdentityId: input.albumIdentityId,
          candidate: decision.winner.candidate,
          snapshotId: decision.selectedSnapshotId,
          binding,
          policy: importPolicy,
          qualityPolicy,
          ...(input.assertActive ? { assertActive: input.assertActive } : {}),
        });
      } catch (error) {
        if (!(error instanceof MusicQualityPolicyError)) throw error;
        return {
          status: "blocked",
          reason: error.message,
          fulfilledTracks: 0,
          winnerUsername: null,
        };
      }
      transfer = { id, username: decision.winner.candidate.username };
    }

    const deadline = Date.now() + (this.opts.maxPollMs ?? 10 * 60_000);
    while (Date.now() < deadline) {
      await input.assertActive?.();
      const step = await manager.pollOnce(transfer.id, importer);
      if (step.state === "needs_review") {
        return {
          status: "blocked",
          reason:
            step.import?.reason ??
            "Saved Music transfer requires review; its edition or import evidence changed",
          fulfilledTracks: step.import?.fulfilled.length ?? 0,
          winnerUsername: transfer.username,
        };
      }
      if (step.state === "imported" && step.import) {
        return {
          status: step.import.status === "imported" ? "fulfilled" : "partial",
          reason: step.import.reason ?? null,
          fulfilledTracks: step.import.fulfilled.length,
          winnerUsername: transfer.username,
        };
      }
      if (step.state === "failed" || step.state === "missing") {
        return {
          status: "failed",
          reason: step.import?.reason ?? "Soulseek transfer failed",
          fulfilledTracks: 0,
          winnerUsername: transfer.username,
        };
      }
      await new Promise((r) => setTimeout(r, this.opts.pollMs ?? 2000));
    }
    return {
      status: "failed",
      reason: "transfer did not complete within the window",
      fulfilledTracks: 0,
      winnerUsername: transfer.username,
    };
  }
}

function isPathMapping(value: unknown): value is PathMapping {
  if (!value || typeof value !== "object") return false;
  const mapping = value as Partial<PathMapping>;
  return (
    typeof mapping.remotePrefix === "string" &&
    mapping.remotePrefix.length > 0 &&
    typeof mapping.localPrefix === "string" &&
    mapping.localPrefix.length > 0
  );
}

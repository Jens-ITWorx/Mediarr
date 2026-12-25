import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import fsp from "node:fs/promises";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import os from "node:os";
import path from "node:path";
import type { Db, SubtitleArtifactsTable } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import { ImportExecutor, planImport, type Recycler } from "@mediarr/storage";
import { normalizeToUtf8 } from "./charset.js";
import { ProviderChallengeError, ProviderHealthRegistry } from "./access.js";
import { captionsToSrt, captionToPgm, isPgsCodec, streamPgs, tesseractLanguage } from "./pgs.js";

/** A whole PGS track is a few MiB; anything far larger is not a subtitle stream. */
const MAX_PGS_BYTES = 256 * 1024 * 1024;
/** OCR output ranks below provider and original text subtitles (default cutoff is 70). */
export const OCR_SUBTITLE_SCORE = 40;
import {
  isUpgrade,
  scoreCandidate,
  type MediaContext,
  type ScoredCandidate,
  type SubtitleCandidate,
} from "./scoring.js";
import {
  isPreferredSubtitleVariant,
  type LanguageProfile,
  type SubtitleRequirement,
} from "./languages.js";
import {
  MAX_SUBTITLE_BYTES,
  previewSubtitleBytes,
  synchronizeSubtitleText,
  synchronizedSubtitlePath,
  type SubtitleSyncPreview,
} from "./sync.js";

export interface SubtitleProviderAdapter {
  readonly key: string;
  search(query: {
    mediaTitle: string;
    season?: number;
    episode?: number;
    languages: string[];
    fileHash?: string;
  }): Promise<Omit<SubtitleCandidate, "provider" | "providerPriority">[]>;
  download(downloadRef: string): Promise<Uint8Array>;
}

interface ProviderState {
  adapter: SubtitleProviderAdapter;
  priority: number;
}

interface GeneratedSubtitleBackup {
  path: string;
  restore(): Promise<void>;
}

interface GeneratedSubtitlePlacement {
  backedUp: string | null;
  rollback(): Promise<void>;
}

interface FileIdentity {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

interface FileFingerprint extends FileIdentity {
  sha256: string;
}

export interface SearchReport {
  candidates: ScoredCandidate[];
  providerErrors: {
    provider: string;
    error: string;
    throttledUntil: string | null;
    /** "challenge" = the provider answered with a browser check/CAPTCHA (never auto-solved) */
    kind?: "error" | "throttled" | "challenge";
  }[];
}

export interface PlaceResult {
  artifactId: string;
  path: string;
  backedUp: string | null;
  detectedCharset: string;
}

export interface SyncResult extends SubtitleSyncPreview {
  artifactId: string;
  sourceArtifactId: string;
  path: string;
  backedUp: string | null;
  detectedCharset: string;
}

const SAFE_SUBTITLE_LANGUAGE = /^[a-z0-9]{2,8}(?:-[a-z0-9]{2,8})?$/i;
const SAFE_SUBTITLE_FORMAT = /^[a-z0-9]{1,8}$/i;

function safeSubtitleLanguage(value: string): string {
  const language = value.trim().toLowerCase();
  if (!SAFE_SUBTITLE_LANGUAGE.test(language))
    throw new Error("subtitle language is not safe for a library filename");
  return language;
}

function safeSubtitleFormat(value: string | null | undefined): string {
  const format = (value ?? "srt").trim().toLowerCase();
  if (!SAFE_SUBTITLE_FORMAT.test(format))
    throw new Error("subtitle format is not safe for a library filename");
  return format;
}

function fileIdentity(stat: FileIdentity): FileIdentity {
  return {
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
  };
}

function sameFileIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs
  );
}

function sameFileContent(left: FileFingerprint, right: FileFingerprint): boolean {
  return left.size === right.size && left.sha256 === right.sha256;
}

async function fingerprintRegularFile(filePath: string): Promise<FileFingerprint> {
  const before = await fsp.lstat(filePath);
  if (!before.isFile()) throw new Error(`subtitle file is not a regular file: ${filePath}`);
  const bytes = await fsp.readFile(filePath);
  const after = await fsp.lstat(filePath);
  if (!after.isFile() || !sameFileIdentity(fileIdentity(before), fileIdentity(after))) {
    throw new Error(
      `subtitle file changed while its recovery fingerprint was being computed: ${filePath}`
    );
  }
  return { ...fileIdentity(after), sha256: createHash("sha256").update(bytes).digest("hex") };
}

async function removeFingerprintedFile(filePath: string, expected: FileFingerprint): Promise<void> {
  const current = await fingerprintRegularFile(filePath);
  if (!sameFileIdentity(expected, current) || !sameFileContent(expected, current)) {
    throw new Error(
      "subtitle target changed after publication; refusing to remove an unknown file"
    );
  }
  await fsp.rm(filePath);
}

/**
 * Subtitle engine: multi-provider search with adaptive per-provider throttling, explainable
 * scoring, charset-normalized safe placement (temp+rename, backup of replaced files), and
 * lineage-preserving transformations (extract/sync/translate never orphan the original).
 */
export class SubtitleEngine {
  readonly #providers = new Map<string, ProviderState>();

  // R11: a RecycleBin enables JOURNALED placement (staging → journal move → target) with a soft-
  // deleted backup of any replaced subtitle. Without one, placement falls back to the atomic
  // tmp+rename direct write (tests / minimal deployments).
  constructor(
    private readonly db: Db,
    private readonly recycleBin?: Recycler,
    private readonly authorizeWrite?: () => Promise<EffectCapability | null>,
    /** shared cooldown/challenge state; the runtime passes one registry for every engine it builds */
    private readonly health: ProviderHealthRegistry = new ProviderHealthRegistry()
  ) {}

  /**
   * V3-C1 — fail-closed FILESYSTEM_WRITE gate for the engine's own library writes (placement's
   * no-recycler fallback, embedded extraction, translation). Every method that writes a file into
   * the media library asserts a broker-issued capability here BEFORE any raw fs mutation; without a
   * valid capability (deny-all runtime mode, or no authorizer injected) it throws and nothing is
   * written. The journaled placement path re-checks the same capability inside ImportExecutor.
   */
  async #requireWrite(op: string): Promise<EffectCapability> {
    const cap = await (this.authorizeWrite ?? (async () => null))();
    if (!cap) throw new Error(`filesystem write not authorized (runtime mode denied): ${op}`);
    assertCapability(cap, "FILESYSTEM_WRITE", op);
    return cap;
  }

  register(adapter: SubtitleProviderAdapter, priority = 0): void {
    if (this.#providers.has(adapter.key))
      throw new Error(`Provider "${adapter.key}" already registered`);
    this.#providers.set(adapter.key, { adapter, priority });
  }

  async search(
    requirement: SubtitleRequirement,
    context: MediaContext,
    profile: Pick<LanguageProfile, "equivalences">,
    query: { mediaTitle: string; season?: number; episode?: number; fileHash?: string }
  ): Promise<SearchReport> {
    const report: SearchReport = { candidates: [], providerErrors: [] };
    const searchLanguages = [
      requirement.language,
      ...(profile.equivalences[requirement.language] ?? []),
    ];

    for (const state of [...this.#providers.values()].sort((a, b) => a.priority - b.priority)) {
      const key = state.adapter.key;
      if (this.health.isCoolingDown(key)) {
        const health = this.health.get(key);
        report.providerErrors.push({
          provider: key,
          error: health.challenge
            ? `cooling down after a browser check: ${health.lastError ?? "challenge"}`
            : "throttled after failures",
          throttledUntil: new Date(health.throttledUntil).toISOString(),
          kind: health.challenge ? "challenge" : "throttled",
        });
        continue;
      }
      try {
        const raw = await state.adapter.search({ ...query, languages: searchLanguages });
        this.health.recordSuccess(key);
        for (const candidate of raw) {
          report.candidates.push(
            scoreCandidate(
              {
                ...candidate,
                hashMatch:
                  candidate.hashMatch === true &&
                  typeof query.fileHash === "string" &&
                  /^[a-f0-9]{16}$/i.test(query.fileHash),
                provider: state.adapter.key,
                providerPriority: state.priority,
              },
              requirement,
              context,
              profile.equivalences
            )
          );
        }
      } catch (err) {
        // adaptive backoff: 1m, 4m, 9m ... capped at 30m; a browser check goes straight to the cap
        const health = this.health.recordFailure(key, err);
        report.providerErrors.push({
          provider: key,
          error: (err as Error).message,
          throttledUntil: new Date(health.throttledUntil).toISOString(),
          kind: err instanceof ProviderChallengeError ? "challenge" : "error",
        });
      }
    }
    report.candidates.sort((a, b) => {
      const quality = b.score - a.score;
      if (quality !== 0 || !a.eligible || !b.eligible) return quality;
      // Preference is a tie breaker, never matching evidence or permission to lower quality.
      return (
        Number(isPreferredSubtitleVariant(requirement.language, b.candidate.language)) -
        Number(isPreferredSubtitleVariant(requirement.language, a.candidate.language))
      );
    });
    return report;
  }

  /** Downloads, charset-normalizes and places a candidate next to the media file. */
  async downloadAndPlace(
    scored: ScoredCandidate,
    mediaFileAssetId: string,
    mediaPath: string,
    requirement: SubtitleRequirement,
    options: { replaceOriginal?: boolean } = {}
  ): Promise<PlaceResult> {
    const minimum = requirement.minScore === undefined ? 0 : requirement.minScore;
    if (
      !scored.eligible ||
      typeof minimum !== "number" ||
      !Number.isFinite(minimum) ||
      minimum < 0 ||
      !Number.isFinite(scored.score) ||
      scored.score < minimum ||
      !isUpgrade(null, scored.score, requirement)
    ) {
      throw new Error("subtitle candidate is not eligible for placement");
    }
    // An accepted fallback remains the provider's actual language, including in original guards.
    const language = safeSubtitleLanguage(scored.candidate.language);
    const existing = await this.db
      .selectFrom("subtitle_artifacts")
      .selectAll()
      .where("media_file_asset_id", "=", mediaFileAssetId)
      .where("language", "=", language)
      .where("forced", "=", scored.candidate.forced ? 1 : 0)
      .where("hearing_impaired", "=", scored.candidate.hearingImpaired ? 1 : 0)
      .where("kind", "=", "external")
      .where("superseded_at", "is", null)
      .executeTakeFirst();

    if (existing?.origin === "original" && !options.replaceOriginal)
      throw new Error("original subtitle requires explicit replacement");
    if (existing && !isUpgrade(existing.score, scored.score, requirement)) {
      throw new Error(
        `not an upgrade: existing score ${existing.score} (cutoff ${requirement.cutoffScore}) vs candidate ${scored.score}`
      );
    }

    const provider = this.#providers.get(scored.candidate.provider);
    if (!provider) throw new Error(`provider ${scored.candidate.provider} not registered`);
    let payload: Uint8Array;
    try {
      payload = await provider.adapter.download(scored.candidate.downloadRef);
    } catch (err) {
      // a browser check on the download is the same operator problem as on search: cool down
      if (err instanceof ProviderChallengeError)
        this.health.recordFailure(provider.adapter.key, err);
      throw err;
    }
    if (!(payload instanceof Uint8Array) || payload.byteLength === 0)
      throw new Error("subtitle provider returned an empty or invalid payload");
    if (payload.byteLength > MAX_SUBTITLE_BYTES)
      throw new Error("subtitle provider payload exceeds the 16 MiB safety limit");
    const { text, detected } = normalizeToUtf8(payload);

    const stem = path.basename(mediaPath, path.extname(mediaPath));
    const flags = `${scored.candidate.forced ? ".forced" : ""}${scored.candidate.hearingImpaired ? ".sdh" : ""}`;
    const ext = safeSubtitleFormat(scored.candidate.format);
    const targetPath = path.join(path.dirname(mediaPath), `${stem}.${language}${flags}.${ext}`);

    // V3-C1 — no subtitle byte is written (staging, journaled target, or the no-recycler raw
    // fallback below) without a broker-issued FILESYSTEM_WRITE capability. Fails closed under
    // deny-all before we touch the disk.
    await this.#requireWrite("subtitles.place");

    // R11 — journaled placement. The downloaded text is written to a staging file, any existing
    // subtitle is soft-deleted through the RecycleBin (reversible, never a raw overwrite), and the
    // staging→target move runs through the File Operation Journal (atomic, resumable, audited, and
    // fenced against source drift). Minimal fixtures use the same journal with a unique .bak fallback.
    const staging = path.join(os.tmpdir(), `mediarr-sub-${randomUUID()}.${ext}`);
    let placement: GeneratedSubtitlePlacement;
    await fsp.writeFile(staging, text, "utf8");
    try {
      placement = await this.#placeGenerated(
        staging,
        targetPath,
        `superseded subtitle (${language})`,
        async () => {
          await this.#requireWrite("subtitles.place");
          const current = await this.db
            .selectFrom("subtitle_artifacts")
            .selectAll()
            .where("superseded_at", "is", null)
            .where((eb) =>
              eb.or([
                eb("path", "=", targetPath),
                eb.and([
                  eb("media_file_asset_id", "=", mediaFileAssetId),
                  eb("kind", "=", "external"),
                  eb("language", "=", language),
                  eb("forced", "=", scored.candidate.forced ? 1 : 0),
                  eb("hearing_impaired", "=", scored.candidate.hearingImpaired ? 1 : 0),
                ]),
              ])
            )
            .limit(1001)
            .execute();
          if (current.length > 1000) throw new Error("subtitle registration exceeds safety bound");
          if (!options.replaceOriginal && current.some((row) => row.origin === "original"))
            throw new Error("original subtitle requires explicit replacement");
          const targetRows = current.filter((row) => row.path === targetPath);
          if (targetRows.some((row) => row.media_file_asset_id !== mediaFileAssetId))
            throw new Error("subtitle target belongs to another media file");
          const occupied = await fsp.lstat(targetPath).catch((error) => {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw error;
          });
          if (occupied && !targetRows.length && !options.replaceOriginal)
            throw new Error("unregistered subtitle requires explicit replacement");
          if (current.some((row) => !isUpgrade(row.score, scored.score, requirement)))
            throw new Error("subtitle candidate is no longer an upgrade");
        }
      );
    } finally {
      await fsp.rm(staging, { force: true }).catch(() => undefined);
    }

    const artifactId = randomUUID();
    const createdAt = nowIso();
    await this.#persistPublishedSidecar(placement, async () => {
      await this.db.transaction().execute(async (trx) => {
        await trx
          .updateTable("subtitle_artifacts")
          .set({ superseded_at: createdAt })
          .where("path", "=", targetPath)
          .where("superseded_at", "is", null)
          .execute();
        await trx
          .insertInto("subtitle_artifacts")
          .values({
            id: artifactId,
            media_file_asset_id: mediaFileAssetId,
            language,
            forced: scored.candidate.forced ? 1 : 0,
            hearing_impaired: scored.candidate.hearingImpaired ? 1 : 0,
            kind: "external",
            origin: "downloaded",
            parent_artifact_id: null,
            path: targetPath,
            stream_index: null,
            provider: scored.candidate.provider,
            score: scored.score,
            format: ext,
            superseded_at: null,
            created_at: createdAt,
          })
          .execute();
      });
    });
    return {
      artifactId,
      path: targetPath,
      backedUp: placement.backedUp,
      detectedCharset: detected,
    };
  }

  async #activeArtifact(artifactId: string): Promise<SubtitleArtifactsTable> {
    const artifact = await this.db
      .selectFrom("subtitle_artifacts")
      .selectAll()
      .where("id", "=", artifactId)
      .where("superseded_at", "is", null)
      .executeTakeFirst();
    if (!artifact) throw new Error("subtitle artifact is not active or does not exist");
    return artifact;
  }

  /**
   * Persists a sidecar's artifact rows only after it is on disk. If persistence fails, the
   * placement is reversed so an existing active artifact can never point at replacement bytes.
   */
  async #persistPublishedSidecar<T>(
    placement: GeneratedSubtitlePlacement,
    persist: () => Promise<T>
  ): Promise<T> {
    try {
      return await persist();
    } catch (error) {
      try {
        await placement.rollback();
      } catch (rollbackError) {
        const rollbackMessage =
          rollbackError instanceof Error ? rollbackError.message : "unknown rollback failure";
        throw new Error(
          `subtitle artifact persistence failed and automatic sidecar recovery also failed: ${rollbackMessage}`,
          { cause: error }
        );
      }
      throw error;
    }
  }

  /** Places a generated sidecar through the same journal used for downloaded subtitles. */
  async #placeGenerated(
    sourcePath: string,
    targetPath: string,
    reason: string,
    beforeReplace?: () => Promise<void>
  ): Promise<GeneratedSubtitlePlacement> {
    let backup: GeneratedSubtitleBackup | null = null;
    let stagedFingerprint: FileFingerprint | null = null;
    await beforeReplace?.();
    try {
      const occupied = await fsp.lstat(targetPath).catch(() => null);
      if (occupied) {
        if (!occupied.isFile()) {
          throw new Error(`Subtitle target is not a regular file: ${targetPath}`);
        }
        if (this.recycleBin?.restore) {
          const recycled = await this.recycleBin.recycleFile(targetPath, reason);
          backup = {
            path: recycled.recycle_path,
            restore: () => this.recycleBin!.restore!(recycled.id),
          };
        } else {
          // Keep the fallback backup recoverable even when two transformations happen in the
          // same millisecond. The suffix remains recognizable to minimal deployments and
          // operators looking for a manual recovery path.
          const backupPath = `${targetPath}.${Date.now()}-${randomUUID()}.bak`;
          await fsp.rename(targetPath, backupPath);
          backup = {
            path: backupPath,
            restore: async () => {
              const replacement = await fsp.lstat(targetPath).catch(() => null);
              if (replacement) {
                throw new Error(
                  "cannot restore the original subtitle because the target is occupied"
                );
              }
              await fsp.rename(backupPath, targetPath);
            },
          };
        }
      }

      // `planImport()` treats an occupied target as a conflict, so it must run only after the old
      // sidecar is safely preserved. The catch below restores that backup whenever execution
      // fails. A content fingerprint lets it distinguish a just-published journal output from an
      // unrelated file that appeared at the target after the backup was made.
      stagedFingerprint = await fingerprintRegularFile(sourcePath);
      const plan = await planImport({
        authorizeProbe: this.authorizeWrite ?? (async () => null),
        files: [{ sourcePath, targetPath, role: "auto" }],
        policy: { preferHardlink: false, allowReflink: false, allowMove: true },
        preserveSource: false,
        correlationId: `subtitle:${randomUUID()}`,
      });
      const executor = new ImportExecutor(this.db, {
        authorizeWrite: this.authorizeWrite ?? (async () => null),
      });
      await executor.createPlan(plan);
      const report = await executor.execute(plan.id);
      if (report.status !== "completed") {
        throw new Error(
          `journaled subtitle transformation ${report.status}: ${report.reason ?? ""}`
        );
      }

      const published = await fingerprintRegularFile(targetPath);
      if (!sameFileContent(stagedFingerprint, published)) {
        throw new Error("journaled subtitle target does not match the staged subtitle payload");
      }
      return {
        backedUp: backup?.path ?? null,
        rollback: async () => {
          await removeFingerprintedFile(targetPath, published);
          if (backup) await backup.restore();
        },
      };
    } catch (error) {
      const replacement = await fingerprintRegularFile(targetPath).catch(() => null);
      if (replacement && (!stagedFingerprint || !sameFileContent(stagedFingerprint, replacement))) {
        throw new Error(
          "subtitle placement failed after backup, but its target is not the staged subtitle; automatic recovery was not attempted",
          { cause: error }
        );
      }
      try {
        if (replacement) await removeFingerprintedFile(targetPath, replacement);
        if (backup) await backup.restore();
      } catch (restoreError) {
        const restoreMessage =
          restoreError instanceof Error ? restoreError.message : "unknown restore failure";
        throw new Error(
          `subtitle placement failed and automatic recovery of the active sidecar also failed: ${restoreMessage}`,
          { cause: error }
        );
      }
      throw error;
    }
  }

  /** Read-only timing preview; no file or database mutation occurs. */
  async previewSync(
    artifactId: string,
    offsetMs: number,
    options: { cueText?: boolean } = {}
  ): Promise<SubtitleSyncPreview & { artifactId: string; sourcePath: string }> {
    const artifact = await this.#activeArtifact(artifactId);
    if (artifact.kind !== "external" || !artifact.path)
      throw new Error("Only an active external subtitle can be synchronized");
    const source = await fsp.lstat(artifact.path);
    if (!source.isFile()) throw new Error("Subtitle source is not a regular file");
    if (source.size > MAX_SUBTITLE_BYTES)
      throw new Error("Subtitle source exceeds the 16 MiB safety limit");
    const preview = previewSubtitleBytes(
      await fsp.readFile(artifact.path),
      offsetMs,
      artifact.format ?? path.extname(artifact.path),
      options
    );
    const current = await fsp.lstat(artifact.path);
    if (
      current.dev !== source.dev ||
      current.ino !== source.ino ||
      current.size !== source.size ||
      current.mtimeMs !== source.mtimeMs
    )
      throw new Error("Subtitle source changed during preview; retry");
    return { artifactId, sourcePath: artifact.path, ...preview };
  }

  /**
   * Applies a deterministic SRT/WebVTT timing offset as a new lineage-bearing sidecar. The source
   * remains untouched; a prior generated target is recycled (or backed up in minimal deployments)
   * before the journaled placement.
   */
  async synchronize(artifactId: string, offsetMs: number): Promise<SyncResult> {
    const artifact = await this.#activeArtifact(artifactId);
    if (artifact.kind !== "external" || !artifact.path)
      throw new Error("Only an active external subtitle can be synchronized");
    const source = await fsp.lstat(artifact.path);
    if (!source.isFile()) throw new Error("Subtitle source is not a regular file");
    if (source.size > MAX_SUBTITLE_BYTES)
      throw new Error("Subtitle source exceeds the 16 MiB safety limit");
    const content = normalizeToUtf8(await fsp.readFile(artifact.path));
    const transformed = synchronizeSubtitleText(
      content.text,
      offsetMs,
      artifact.format ?? path.extname(artifact.path)
    );
    const current = await fsp.lstat(artifact.path);
    if (
      current.dev !== source.dev ||
      current.ino !== source.ino ||
      current.size !== source.size ||
      current.mtimeMs !== source.mtimeMs
    )
      throw new Error("Subtitle source changed during synchronization; retry");

    await this.#requireWrite("subtitles.sync");
    const targetPath = synchronizedSubtitlePath(artifact.path, offsetMs);
    const staging = path.join(
      os.tmpdir(),
      `mediarr-sub-sync-${randomUUID()}.${transformed.preview.format}`
    );
    await fsp.writeFile(staging, transformed.text, "utf8");
    let placement: GeneratedSubtitlePlacement;
    try {
      placement = await this.#placeGenerated(
        staging,
        targetPath,
        `superseded synchronized subtitle (${offsetMs}ms)`
      );
    } finally {
      await fsp.rm(staging, { force: true }).catch(() => undefined);
    }

    const now = nowIso();
    await this.#persistPublishedSidecar(placement, async () => {
      await this.db.transaction().execute(async (trx) => {
        await trx
          .updateTable("subtitle_artifacts")
          .set({ superseded_at: now })
          .where("path", "=", targetPath)
          .where("superseded_at", "is", null)
          .execute();
        await trx
          .insertInto("subtitle_artifacts")
          .values({
            id: randomUUID(),
            media_file_asset_id: artifact.media_file_asset_id,
            language: artifact.language,
            forced: artifact.forced,
            hearing_impaired: artifact.hearing_impaired,
            kind: "external",
            origin: "synced",
            parent_artifact_id: artifact.id,
            path: targetPath,
            stream_index: null,
            provider: artifact.provider,
            score: artifact.score,
            format: transformed.preview.format,
            superseded_at: null,
            created_at: now,
          })
          .execute();
      });
    });
    const created = await this.db
      .selectFrom("subtitle_artifacts")
      .selectAll()
      .where("path", "=", targetPath)
      .where("superseded_at", "is", null)
      .executeTakeFirstOrThrow();
    return {
      artifactId: created.id,
      sourceArtifactId: artifact.id,
      path: targetPath,
      backedUp: placement.backedUp,
      detectedCharset: content.detected,
      ...transformed.preview,
    };
  }

  /** Manual embedded extraction: ffmpeg (injectable) → external artifact with lineage. */
  async extractEmbedded(
    artifactId: string,
    mediaPath: string,
    runner: (mediaPath: string, streamIndex: number, outPath: string) => Promise<void>
  ): Promise<SubtitleArtifactsTable> {
    const embedded = await this.db
      .selectFrom("subtitle_artifacts")
      .selectAll()
      .where("id", "=", artifactId)
      .where("kind", "=", "embedded")
      .where("superseded_at", "is", null)
      .executeTakeFirstOrThrow();
    const streamIndex = embedded.stream_index;
    if (typeof streamIndex !== "number" || !Number.isInteger(streamIndex) || streamIndex < 0)
      throw new Error("embedded subtitle stream index is invalid");
    if (embedded.format === "bitmap")
      throw new Error(
        "This embedded subtitle is image-based (PGS/VobSub); it plays as is. Convert a PGS stream to text with OCR instead"
      );
    const stem = path.basename(mediaPath, path.extname(mediaPath));
    const flags = `${embedded.forced === 1 ? ".forced" : ""}${embedded.hearing_impaired === 1 ? ".sdh" : ""}`;
    const language = /^[a-z0-9]{2,8}(?:-[a-z0-9]{2,8})?$/i.test(embedded.language)
      ? embedded.language.toLowerCase()
      : "und";
    const outPath = path.join(path.dirname(mediaPath), `${stem}.${language}${flags}.extracted.srt`);
    // V3-C1 — extraction writes a new library file via the injected runner; gate it first.
    await this.#requireWrite("subtitles.extract");
    const staging = path.join(os.tmpdir(), `mediarr-sub-extract-${randomUUID()}.srt`);
    let placement: GeneratedSubtitlePlacement;
    try {
      await runner(mediaPath, streamIndex, staging);
      const output = await fsp.stat(staging).catch(() => null);
      if (!output?.isFile() || output.size === 0)
        throw new Error("subtitle extraction produced no file");
      if (output.size > MAX_SUBTITLE_BYTES)
        throw new Error("subtitle extraction exceeded the 16 MiB safety limit");
      placement = await this.#placeGenerated(
        staging,
        outPath,
        "superseded embedded subtitle extraction"
      );
    } finally {
      await fsp.rm(staging, { force: true }).catch(() => undefined);
    }

    const now = nowIso();
    const row: SubtitleArtifactsTable = {
      id: randomUUID(),
      media_file_asset_id: embedded.media_file_asset_id,
      language,
      forced: embedded.forced,
      hearing_impaired: embedded.hearing_impaired,
      kind: "external",
      origin: "extracted",
      parent_artifact_id: embedded.id, // lineage
      path: outPath,
      stream_index: null,
      provider: null,
      score: null,
      format: "srt",
      superseded_at: null,
      created_at: now,
    };
    await this.#persistPublishedSidecar(placement, async () => {
      await this.db.transaction().execute(async (trx) => {
        await trx
          .updateTable("subtitle_artifacts")
          .set({ superseded_at: now })
          .where("path", "=", outPath)
          .where("superseded_at", "is", null)
          .execute();
        await trx.insertInto("subtitle_artifacts").values(row).execute();
      });
    });
    return row;
  }

  /**
   * OCR of an embedded PGS (Blu-ray bitmap) subtitle stream into an SRT sidecar (TODO 184). The
   * stream is copied out as `.sup`, every caption is rendered to a grayscale image and recognised by
   * the injected OCR runner, and the result is placed like an extraction with lineage to the stream.
   * It is recorded with origin "ocr" and a low score, so provider or original text subtitles rank
   * above it. VobSub/DVB bitmaps and languages without an OCR model are refused with a reason.
   */
  async ocrEmbedded(
    artifactId: string,
    mediaPath: string,
    deps: {
      codec: string | null;
      extractSup: (mediaPath: string, streamIndex: number, outPath: string) => Promise<void>;
      recognize: (imagePath: string, language: string) => Promise<string>;
      signal?: AbortSignal;
    }
  ): Promise<SubtitleArtifactsTable> {
    const embedded = await this.db
      .selectFrom("subtitle_artifacts")
      .selectAll()
      .where("id", "=", artifactId)
      .where("kind", "=", "embedded")
      .where("superseded_at", "is", null)
      .executeTakeFirstOrThrow();
    const streamIndex = embedded.stream_index;
    if (typeof streamIndex !== "number" || !Number.isInteger(streamIndex) || streamIndex < 0)
      throw new Error("embedded subtitle stream index is invalid");
    if (embedded.format !== "bitmap")
      throw new Error("only image-based subtitles need OCR; extract this one");
    if (!isPgsCodec(deps.codec))
      throw new Error(
        "Only Blu-ray PGS subtitles can be converted with OCR; VobSub and DVB subtitles play as is"
      );
    const ocrLanguage = tesseractLanguage(embedded.language);
    if (!ocrLanguage)
      throw new Error(`No OCR model is installed for the subtitle language "${embedded.language}"`);
    const stem = path.basename(mediaPath, path.extname(mediaPath));
    const flags = `${embedded.forced === 1 ? ".forced" : ""}${embedded.hearing_impaired === 1 ? ".sdh" : ""}`;
    const language = embedded.language.toLowerCase();
    const outPath = path.join(path.dirname(mediaPath), `${stem}.${language}${flags}.ocr.srt`);
    await this.#requireWrite("subtitles.ocr");
    const work = await fsp.mkdtemp(path.join(os.tmpdir(), "mediarr-sub-ocr-"));
    let placement: GeneratedSubtitlePlacement;
    try {
      const supPath = path.join(work, "stream.sup");
      await deps.extractSup(mediaPath, streamIndex, supPath);
      const sup = await fsp.stat(supPath).catch(() => null);
      if (!sup?.isFile() || sup.size === 0) throw new Error("the subtitle stream produced no data");
      if (sup.size > MAX_PGS_BYTES)
        throw new Error("the subtitle stream exceeds the 256 MiB OCR limit");
      // One caption canvas at a time: recognised, then released before the next is drawn.
      const recognised: { startMs: number; endMs: number | null; text: string }[] = [];
      let index = 0;
      const source = createReadStream(supPath, { signal: deps.signal });
      for await (const caption of streamPgs(source, MAX_PGS_BYTES, deps.signal)) {
        deps.signal?.throwIfAborted();
        const imagePath = path.join(work, `caption-${index++}.pgm`);
        await fsp.writeFile(imagePath, captionToPgm(caption));
        recognised.push({
          startMs: caption.startMs,
          endMs: caption.endMs,
          text: await deps.recognize(imagePath, ocrLanguage),
        });
        await fsp.rm(imagePath, { force: true });
      }
      const srt = captionsToSrt(recognised);
      if (!srt.trim()) throw new Error("OCR recognised no text in this subtitle stream");
      if (Buffer.byteLength(srt) > MAX_SUBTITLE_BYTES)
        throw new Error("OCR output exceeded the 16 MiB safety limit");
      const staging = path.join(work, "result.srt");
      await fsp.writeFile(staging, srt, "utf8");
      placement = await this.#placeGenerated(staging, outPath, "superseded OCR subtitle");
    } finally {
      await fsp.rm(work, { recursive: true, force: true }).catch(() => undefined);
    }

    const now = nowIso();
    const row: SubtitleArtifactsTable = {
      id: randomUUID(),
      media_file_asset_id: embedded.media_file_asset_id,
      language,
      forced: embedded.forced,
      hearing_impaired: embedded.hearing_impaired,
      kind: "external",
      origin: "ocr",
      parent_artifact_id: embedded.id,
      path: outPath,
      stream_index: null,
      provider: "tesseract",
      // Recognition errors are likely: below the default cutoff, so a provider subtitle can replace it.
      score: OCR_SUBTITLE_SCORE,
      format: "srt",
      superseded_at: null,
      created_at: now,
    };
    await this.#persistPublishedSidecar(placement, async () => {
      await this.db.transaction().execute(async (trx) => {
        await trx
          .updateTable("subtitle_artifacts")
          .set({ superseded_at: now })
          .where("path", "=", outPath)
          .where("superseded_at", "is", null)
          .execute();
        await trx.insertInto("subtitle_artifacts").values(row).execute();
      });
    });
    return row;
  }

  /**
   * Translation as a lineage-preserving TRANSFORMATION: writes a NEW file for the target
   * language; the original artifact and its file are never modified or superseded.
   */
  async translate(
    artifactId: string,
    targetLanguage: string,
    translator: (text: string, from: string, to: string, format: string) => Promise<string>
  ): Promise<SubtitleArtifactsTable> {
    const original = await this.#activeArtifact(artifactId);
    if (original.kind !== "external" || !original.path)
      throw new Error("only an active external artifact can be translated (extract first)");
    const sourceLanguage = safeSubtitleLanguage(original.language);
    const language = safeSubtitleLanguage(targetLanguage);
    if (language === sourceLanguage)
      throw new Error("translation target language must differ from the source language");
    const parsed = path.parse(original.path);
    const ext = safeSubtitleFormat(original.format ?? (parsed.ext.slice(1) || "srt"));

    const source = await fsp.lstat(original.path);
    if (!source.isFile()) throw new Error("Subtitle source is not a regular file");
    if (source.size > MAX_SUBTITLE_BYTES)
      throw new Error("Subtitle source exceeds the 16 MiB safety limit");
    // V3-C1 — translation writes a new library file; gate before reading/transforming.
    await this.#requireWrite("subtitles.translate");
    const content = normalizeToUtf8(await fsp.readFile(original.path));
    const translated = await translator(content.text, sourceLanguage, language, ext);
    if (typeof translated !== "string" || translated.trim().length === 0)
      throw new Error("subtitle translator returned an empty or invalid payload");
    if (Buffer.byteLength(translated, "utf8") > MAX_SUBTITLE_BYTES)
      throw new Error("subtitle translator payload exceeds the 16 MiB safety limit");

    const current = await fsp.lstat(original.path);
    if (
      current.dev !== source.dev ||
      current.ino !== source.ino ||
      current.size !== source.size ||
      current.mtimeMs !== source.mtimeMs
    )
      throw new Error("Subtitle source changed during translation; retry");

    const baseStem = parsed.name
      .replace(new RegExp(`\\.${sourceLanguage}(\\.|$)`), "$1")
      .replace(/\.$/, "");
    const outPath = path.join(parsed.dir, `${baseStem}.${language}.translated.${ext}`);
    const staging = path.join(os.tmpdir(), `mediarr-sub-translate-${randomUUID()}.${ext}`);
    await fsp.writeFile(staging, translated, "utf8");
    let placement: GeneratedSubtitlePlacement;
    try {
      placement = await this.#placeGenerated(
        staging,
        outPath,
        `superseded translated subtitle (${language})`
      );
    } finally {
      await fsp.rm(staging, { force: true }).catch(() => undefined);
    }

    const row: SubtitleArtifactsTable = {
      id: randomUUID(),
      media_file_asset_id: original.media_file_asset_id,
      language,
      forced: original.forced,
      hearing_impaired: original.hearing_impaired,
      kind: "external",
      origin: "translated",
      parent_artifact_id: original.id, // lineage — the original stays authoritative
      path: outPath,
      stream_index: null,
      provider: null,
      score: null,
      format: ext,
      superseded_at: null,
      created_at: nowIso(),
    };
    await this.#persistPublishedSidecar(placement, async () => {
      await this.db.transaction().execute(async (trx) => {
        await trx
          .updateTable("subtitle_artifacts")
          .set({ superseded_at: row.created_at })
          .where("path", "=", outPath)
          .where("superseded_at", "is", null)
          .execute();
        await trx.insertInto("subtitle_artifacts").values(row).execute();
      });
    });
    return row;
  }

  /**
   * Speech-to-text subtitle (master TODO 187): the owner's transcription service turns the media's
   * audio into timed SRT, which is placed beside the media through the same journaled sidecar path
   * as a translation (recycling a previous generated file), with origin "transcribed".
   */
  async transcribe(
    mediaFileAssetId: string,
    mediaPath: string,
    language: string,
    transcriber: (mediaPath: string, language: string) => Promise<string>
  ): Promise<SubtitleArtifactsTable> {
    const lang = safeSubtitleLanguage(language);
    const media = await fsp.lstat(mediaPath);
    if (!media.isFile()) throw new Error("the media file is not a regular file");
    // a new library file: gate before sending anything to the transcription service
    await this.#requireWrite("subtitles.transcribe");
    const srt = await transcriber(mediaPath, lang);
    if (typeof srt !== "string" || !/-->/.test(srt))
      throw new Error("the transcription service returned no timed subtitles");
    if (Buffer.byteLength(srt, "utf8") > MAX_SUBTITLE_BYTES)
      throw new Error("the transcription exceeds the 16 MiB safety limit");
    const parsed = path.parse(mediaPath);
    const outPath = path.join(parsed.dir, `${parsed.name}.${lang}.transcribed.srt`);
    const staging = path.join(os.tmpdir(), `mediarr-sub-transcribe-${randomUUID()}.srt`);
    await fsp.writeFile(staging, srt, "utf8");
    let placement: GeneratedSubtitlePlacement;
    try {
      placement = await this.#placeGenerated(
        staging,
        outPath,
        `superseded transcribed subtitle (${lang})`
      );
    } finally {
      await fsp.rm(staging, { force: true }).catch(() => undefined);
    }
    const row: SubtitleArtifactsTable = {
      id: randomUUID(),
      media_file_asset_id: mediaFileAssetId,
      language: lang,
      forced: 0,
      hearing_impaired: 0,
      kind: "external",
      origin: "transcribed",
      parent_artifact_id: null,
      path: outPath,
      stream_index: null,
      provider: "whisper",
      score: null,
      format: "srt",
      superseded_at: null,
      created_at: nowIso(),
    };
    await this.#persistPublishedSidecar(placement, async () => {
      await this.db.transaction().execute(async (trx) => {
        await trx
          .updateTable("subtitle_artifacts")
          .set({ superseded_at: row.created_at })
          .where("path", "=", outPath)
          .where("superseded_at", "is", null)
          .execute();
        await trx.insertInto("subtitle_artifacts").values(row).execute();
      });
    });
    return row;
  }
}

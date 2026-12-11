import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { EffectCapability } from "@mediarr/effects";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Db } from "@mediarr/database";
import type { HttpRequester } from "@mediarr/networking";
import { NamingEngine } from "@mediarr/naming";
import { analyzeFile, ImportExecutor, planImport, prepareDomainImport, admitDomainImport, completeDomainImport,
  executeDomainImport, findDomainImport, readDomainImport, retainDomainImportStaging, domainImportDigest,
  lockDomainImportEntity, lockDomainImportParent, assertDomainImportAttachment, DomainImportCompletionConflict,
  domainImportRecord, domainImportString, domainImportStrings, assertDomainImportAuthority,
  cleanupCompletedDomainImportStaging, prepareDomainImportProbe,
  type DomainImportAuthority, type DomainImportIntent, type CompletedDomainAsset, type FfprobeRunner, type ImportPolicy } from "@mediarr/storage";
import { PodcastRepository } from "./repository.js";

/**
 * Podcast episode acquisition: download the enclosure (direct HTTP) → Media Truth verify → JOURNALED
 * import → link. It COMPOSES the shared Download / Media Truth / Naming / File Operation Journal
 * foundations — no podcast-specific mover. A non-audio / unreadable download fails closed.
 */
export interface PodcastImportResult {
  status: "imported" | "failed" | "blocked";
  file: string | null;
  reason: string | null;
  /** non-fatal findings (declared length mismatch, unusual content type) — surfaced, never hidden */
  warnings?: string[];
}

const AUDIO_TYPE = /^(audio\/|video\/(mp4|x-m4a|quicktime)|application\/(octet-stream|ogg|x-mpegurl|mp4|vnd\.apple\.mpegurl))/i;

function contentTypeOf(headers: Record<string, string | string[] | undefined>): string | null {
  const v = headers["content-type"];
  const raw = Array.isArray(v) ? v[0] : v;
  return raw ? raw.split(";")[0]!.trim().toLowerCase() : null;
}

export class PodcastEpisodeImport {
  readonly #repo: PodcastRepository;
  constructor(
    private readonly db: Db,
    private readonly http: HttpRequester,
    private readonly opts: { importPolicy: ImportPolicy; podcastLibraryRoot: string; ffprobeRunner?: FfprobeRunner; namingEngine?: NamingEngine; maxBytes?: number; authorizeWrite?: () => Promise<EffectCapability | null>; completionAuthority?: DomainImportAuthority; stagingRoot?: string }
  ) {
    this.#repo = new PodcastRepository(db);
  }

  async downloadAndImport(episodeIdentityId: string, signal?: AbortSignal): Promise<PodcastImportResult> {
    try {
      const original = await findDomainImport(this.db, "podcast", episodeIdentityId, this.opts.completionAuthority?.operationRef ?? this.opts.completionAuthority?.jobId);
      if (original) return await this.recover(original.intent.planId, signal, true);
    } catch (error) { return { status: "failed", file: null, reason: (error as Error).message }; }
    const ep = await this.#repo.getEpisode(episodeIdentityId);
    if (!ep) return { status: "failed", file: null, reason: "episode not found" };
    if (!ep.enclosureUrl) return { status: "failed", file: null, reason: "episode has no enclosure" };
    const show = await this.#repo.getShow(ep.showIdentityId);
    if (!show) return { status: "failed", file: null, reason: "show not found" };
    const bindingDigest = this.#digest(ep, show);
    await assertDomainImportAuthority(this.db, this.#authority(signal));

    const stage = this.opts.stagingRoot ?? tmpdir();
    await mkdir(stage, { recursive: true });
    const workDir = await mkdtemp(path.join(stage, "mediarr-pod-"));
    let admitted: string | null = null;
    try {
      // download the enclosure
      const timeoutMs = 30 * 60 * 1000;
      const downloadSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(timeoutMs)]);
      downloadSignal.throwIfAborted();
      const ext = extFor(ep.enclosureType, ep.enclosureUrl);
      const tmpFile = path.join(workDir, `${randomUUID()}${ext}`);
      const maxBytes = this.opts.maxBytes ?? 512 * 1024 * 1024;
      const requestOptions = { method: "GET" as const, maxResponseBytes: maxBytes, timeoutMs, signal: downloadSignal };
      // master TODO 296: an interrupted enclosure resumes with Range/If-Range instead of restarting.
      const downloadOptions = { ...requestOptions, resumeAttempts: 3 };
      let res: { headers: Record<string, string | string[] | undefined>; bytesWritten: number };
      if (this.http.downloadToFile) {
        res = await this.http.downloadToFile(ep.enclosureUrl, tmpFile, downloadOptions);
      } else {
        // Lightweight request-only adapters remain supported with an explicit memory bound.
        const buffered = await this.http.request(ep.enclosureUrl, { ...requestOptions, maxResponseBytes: Math.min(maxBytes, 32 * 1024 * 1024) });
        if (buffered.body.length > Math.min(maxBytes, 32 * 1024 * 1024)) throw new Error("enclosure exceeds buffered download limit");
        await writeFile(tmpFile, buffered.body);
        res = { headers: buffered.headers, bytesWritten: buffered.body.length };
      }
      downloadSignal.throwIfAborted();
      const warnings: string[] = [];
      // master TODO 123 — validate what was served BEFORE trusting it: a text/html body is an error
      // page or a login wall, never an episode; a body far smaller than the declared length is a
      // truncated download; a modest mismatch is common in feeds and only recorded
      const served = contentTypeOf(res.headers ?? {});
      if (served && !AUDIO_TYPE.test(served)) {
        return { status: "failed", file: null, reason: `enclosure served ${served}, not audio (error page or login wall?)` };
      }
      const actual = res.bytesWritten;
      if (ep.enclosureLength && ep.enclosureLength > 0) {
        if (actual < ep.enclosureLength * 0.5) {
          return { status: "failed", file: null, reason: `download truncated: ${actual} bytes of ${ep.enclosureLength} declared` };
        }
        if (Math.abs(actual - ep.enclosureLength) > ep.enclosureLength * 0.05) {
          warnings.push(`declared length ${ep.enclosureLength} bytes, received ${actual}`);
        }
      }

      // Media Truth: the actual file must be audio (a redirect/HTML error page is rejected)
      const info = await analyzeFile(tmpFile, this.opts.ffprobeRunner).catch(() => null);
      if (!info || info.audio.length === 0) {
        return { status: "failed", file: null, reason: "downloaded file is not readable audio (Media Truth)" };
      }

      const naming = this.opts.namingEngine ?? new NamingEngine();
      const target = path.resolve(naming
        .podcast({
          show: show.title,
          title: ep.title,
          date: ep.publishedAt ? ep.publishedAt.slice(0, 10) : null,
          season: ep.season,
          episode: ep.episode,
          extension: ext,
        })
        .fullPath(show.root_folder ?? this.opts.podcastLibraryRoot));

      const probe = await prepareDomainImportProbe({ libraryRoot: show.root_folder ?? this.opts.podcastLibraryRoot,
        targetPaths: [target], authorizeWrite: this.opts.authorizeWrite ?? (async () => null), assertCurrent: async () => {
          await assertDomainImportAuthority(this.db, this.#authority(signal));
          if (await this.#binding(this.db, episodeIdentityId) !== bindingDigest)
            throw new DomainImportCompletionConflict("current canonical source, policy or destination differs");
        } });
      const plan = await planImport({ files: [{ sourcePath: tmpFile, targetPath: target, role: "media" }], policy: this.opts.importPolicy, preserveSource: false, retainCopiedSource: true, authorizeProbe: probe.authorizeProbe });
      downloadSignal.throwIfAborted();
      const executor = new ImportExecutor(this.db, { authorizeWrite: this.opts.authorizeWrite ?? (async () => null) });
      const intent = await prepareDomainImport(this.db, { domain: "podcast", entityId: episodeIdentityId,
        parentId: ep.showIdentityId, sourceKey: domainImportDigest([ep.guid, ep.enclosureUrl, ep.enclosureLength]),
        bindingDigest, libraryRoot: show.root_folder ?? this.opts.podcastLibraryRoot,
        stagingRoot: workDir, plan, targetEvidence: probe.evidence,
        data: { originalFileAssetId: ep.fileAssetId, originalWanted: ep.wanted, warnings }, authority: this.#authority(signal) });
      admitted = plan.id; // Includes an ambiguous commit acknowledgement; cleanup checks durable rows.
      await executor.createPlan(plan, trx => admitDomainImport(trx, intent, this.#authority(signal),
        () => this.#assertBinding(trx, intent, [], false)));
      downloadSignal.throwIfAborted();
      return await this.recover(plan.id, signal, true);
    } catch (err) {
      return { status: "failed", file: null, reason: (err as Error).message };
    } finally {
      if (!admitted || !(await retainDomainImportStaging(this.db, admitted, workDir).catch(() => true)))
        await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  #authority(signal?: AbortSignal): DomainImportAuthority {
    return { authorizeMutation: async () => null, ...this.opts.completionAuthority, ...(signal ? { signal } : {}) };
  }

  async #binding(db: Db, id: string): Promise<string> {
    await lockDomainImportEntity(db, "podcast", id);
    const repo = new PodcastRepository(db), ep = await repo.getEpisode(id);
    if (ep) await lockDomainImportParent(db, "podcast", ep.showIdentityId);
    const show = ep ? await repo.getShow(ep.showIdentityId) : null;
    if (!ep || !show) throw new DomainImportCompletionConflict("podcast episode/show is missing");
    return this.#digest(ep, show);
  }
  #digest(ep: NonNullable<Awaited<ReturnType<PodcastRepository["getEpisode"]>>>,
    show: NonNullable<Awaited<ReturnType<PodcastRepository["getShow"]>>>) {
    return domainImportDigest({ episode: [ep.identityId, ep.showIdentityId, ep.guid, ep.enclosureUrl,
      ep.enclosureType, ep.enclosureLength, ep.title, ep.publishedAt, ep.season, ep.episode, ep.monitored],
      show: [show.identity_id, show.title, show.root_folder, show.monitored], root: this.opts.podcastLibraryRoot, policy: this.opts.importPolicy });
  }

  async #assertBinding(db: Db, intent: DomainImportIntent, assets: CompletedDomainAsset[], completed: boolean) {
    const digest = await this.#binding(db, intent.entityId);
    const ep = await new PodcastRepository(db).getEpisode(intent.entityId);
    if (!ep) throw new DomainImportCompletionConflict("podcast episode is missing", intent.planId);
    await assertDomainImportAttachment(db, intent, { digest, fileAssetId: ep.fileAssetId, wanted: ep.wanted, completed, assets,
      resourceRef: `podcast-episode:${intent.entityId}` });
  }

  /** No download or path selection. The maintenance sweep calls with resume=false. */
  async recover(planId: string, signal?: AbortSignal, resume = false): Promise<PodcastImportResult> {
    const original = await readDomainImport(this.db, planId);
    if (original.intent.domain !== "podcast") throw new DomainImportCompletionConflict("wrong completion domain", planId);
    if (resume) await executeDomainImport(this.db, planId, this.#authority(signal), {
      authorizeWrite: this.opts.authorizeWrite ?? (async () => null),
      assertBinding: (db, intent) => this.#assertBinding(db, intent, [], false) });
    const result = await completeDomainImport(this.db, planId, this.#authority(signal), {
      assertBinding: (db, intent, assets, completed) => this.#assertBinding(db, intent, assets, completed),
      link: async (db, intent, assets): Promise<PodcastImportResult> => {
        await new PodcastRepository(db).linkEpisodeFile(intent.entityId, assets[0]!.fileAssetId);
        const warnings = domainImportStrings(intent.data.warnings);
        return { status: "imported", file: assets[0]!.path, reason: null, ...(warnings.length ? { warnings } : {}) };
      },
      parseResult: (value): PodcastImportResult => {
        const result = domainImportRecord(value);
        if (result.status !== "imported" || result.reason !== null) throw new DomainImportCompletionConflict("invalid podcast completion result", planId);
        return { status: "imported", file: domainImportString(result.file), reason: null,
          ...(result.warnings === undefined ? {} : { warnings: domainImportStrings(result.warnings) }) };
      },
    });
    await cleanupCompletedDomainImportStaging(this.db, planId, this.#authority(signal), this.opts.authorizeWrite ?? (async () => null)).catch(() => undefined);
    return result;
  }
}

function extFor(type: string | null, url: string): string {
  const fromUrl = /\.(mp3|m4a|aac|ogg|opus|flac|wav)(\?|$)/i.exec(url);
  if (fromUrl) return `.${fromUrl[1]!.toLowerCase()}`;
  if (type?.includes("mpeg")) return ".mp3";
  if (type?.includes("m4a") || type?.includes("mp4") || type?.includes("aac")) return ".m4a";
  if (type?.includes("ogg") || type?.includes("opus")) return ".ogg";
  return ".mp3";
}

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import path from "node:path";
import type { Db } from "@mediarr/database";
import { NamingEngine } from "@mediarr/naming";
import { PolicyRepository } from "@mediarr/domain";
import { analyzeFile, ImportExecutor, planImport, prepareDomainImport, admitDomainImport, completeDomainImport,
  executeDomainImport, findDomainImport, readDomainImport, retainDomainImportStaging, domainImportDigest,
  lockDomainImportEntity, lockDomainImportParent, assertDomainImportAttachment, DomainImportCompletionConflict,
  domainImportRecord, domainImportString, domainImportStrings, assertDomainImportAuthority, type DomainImportAuthority,
  cleanupCompletedDomainImportStaging, prepareDomainImportProbe,
  type DomainImportIntent, type CompletedDomainAsset, type FfprobeRunner, type ImportPolicy } from "@mediarr/storage";
import { ExtractorError, isTransient, type DownloadRequest, type ExtractorAuth, type ExtractorProvider } from "./extractor.js";
import { resolveExtractorAuth, type AuthProfile } from "./auth.js";
import { representationToFormatSelector, type CreatorRepresentation } from "./format.js";
import { CreatorRepository } from "./repository.js";

/**
 * Creator media acquisition — the shared, JOURNALED pipeline. monitor discovery → canonical
 * identity → policy → representation decision → extractor (to STAGING) → Media Truth → sidecar
 * validation → File Operation Journal → naming → fulfillment. There is NO direct yt-dlp move into
 * the final library: yt-dlp writes to a controlled staging area and Mediarr places the file itself.
 * Failures are classified and durably recorded so permanent errors are not re-attempted forever.
 */
export interface CreatorAcquireResult {
  status: "imported" | "failed" | "skipped";
  file: string | null;
  snapshotId: string | null;
  failureKind: string | null;
  reason: string | null;
}

export class CreatorAcquisition {
  readonly #repo: CreatorRepository;
  constructor(
    private readonly db: Db,
    private readonly extractor: ExtractorProvider,
    private readonly opts: { importPolicy: ImportPolicy; libraryRoot: string; ffprobeRunner?: FfprobeRunner; namingEngine?: NamingEngine; stagingRoot?: string; authorizeWrite?: () => Promise<EffectCapability | null>; authorizeAcquire?: () => Promise<EffectCapability | null>; mayLinkFile?: (db?: Db) => Promise<string | null>; completionAuthority?: DomainImportAuthority }
  ) {
    this.#repo = new CreatorRepository(db);
  }

  async acquire(mediaIdentityId: string, representation: CreatorRepresentation, opts: { auth?: ExtractorAuth; authProfile?: AuthProfile; assets?: DownloadRequest["assets"]; policyVersion?: string | null; live?: boolean; runtimePolicyRevision?: string; sourcePolicyRevision?: string } = {}): Promise<CreatorAcquireResult> {
    const original = await findDomainImport(this.db, "creator", mediaIdentityId, this.opts.completionAuthority?.operationRef ?? this.opts.completionAuthority?.jobId);
    if (original) return this.recover(original.intent.planId, true);
    const request = { representation, assets: opts.assets ?? null, policyVersion: opts.policyVersion ?? null,
      live: opts.live ?? false, runtimePolicyRevision: opts.runtimePolicyRevision ?? null, sourcePolicyRevision: opts.sourcePolicyRevision ?? null };
    // Capture all source/naming/policy facts before extractor or staging work; never seal a later
    // metadata refresh to bytes downloaded using the old URL/format request.
    const initial = await this.#state(this.db, mediaIdentityId, request);
    const { media, creator, memberships, effective } = initial;

    // a durable PERMANENT failure (deleted/private) is not re-attempted
    const failure = await this.#repo.getFailure(mediaIdentityId);
    if (failure?.permanent === 1) return { status: "skipped", file: null, snapshotId: null, failureKind: failure.kind, reason: "permanent failure — not re-attempted" };

    const formatSelector = representationToFormatSelector(representation);
    // resolve auth: an explicit ExtractorAuth wins; otherwise a profile is resolved (fails CLOSED to
    // anonymous when cookies are unacknowledged/absent). Only the resolved reference flows to the
    // extractor — the underlying cookie material stays on disk and never reaches a log or snapshot.
    const auth = opts.auth ?? resolveExtractorAuth(opts.authProfile).auth;
    const denied: CreatorAcquireResult = { status: "skipped", file: null, snapshotId: null, failureKind: null, reason: "acquisition denied by current runtime mode" };
    if (!(await this.#mayAcquire())) return denied;
    await assertDomainImportAuthority(this.db, this.#authority());
    const stage = this.opts.stagingRoot ?? tmpdir();
    await mkdir(stage, { recursive: true });
    const stagingDir = await mkdtemp(path.join(stage, "mediarr-creator-"));
    let admitted: string | null = null;
    try {
      // Staging creation yields too: do not start an external download on an earlier grant.
      if (!(await this.#mayAcquire())) return denied;
      const download = await this.extractor
        .download({ url: media.url, formatSelector, stagingDir, ...(auth ? { auth } : {}), ...(opts.assets ? { assets: opts.assets } : {}), ...(opts.live ? { live: true } : {}) })
        .catch((err: unknown) => {
          if (err instanceof ExtractorError) return err;
          throw err;
        });
      if (download instanceof ExtractorError) {
        const permanent = !isTransient(download.kind);
        await this.#repo.recordFailure(mediaIdentityId, { kind: download.kind, permanent, error: download.detail ?? download.message });
        return { status: "failed", file: null, snapshotId: null, failureKind: download.kind, reason: download.message };
      }

      // Media Truth — the actual file is the truth (yt-dlp's advertised format is only evidence)
      const info = await analyzeFile(download.mediaFile, this.opts.ffprobeRunner).catch(() => null);
      if (!info || (info.audio.length === 0 && info.video == null)) {
        await this.#repo.recordFailure(mediaIdentityId, { kind: "media-validation-failed", permanent: false, error: "downloaded file has no audio/video stream" });
        return { status: "failed", file: null, snapshotId: null, failureKind: "media-validation-failed", reason: "Media Truth: no audio/video stream" };
      }

      const naming = this.opts.namingEngine ?? new NamingEngine();
      const named = naming.creator({
        creator: creator?.name ?? "Creator",
        title: media.title,
        date: media.published_at ? media.published_at.slice(0, 10) : null,
        mediaId: media.provider_media_id,
        kind: media.content_kind,
        extension: path.extname(download.mediaFile) || ".mp4",
      });
      const mediaTarget = path.resolve(named.fullPath(creator?.root_folder ?? this.opts.libraryRoot));
      const targetDir = path.dirname(mediaTarget);
      const stem = path.basename(mediaTarget, path.extname(mediaTarget));

      // journaled placement of the media + validated sidecars (as managed assets alongside)
      const files = [{ sourcePath: download.mediaFile, targetPath: mediaTarget, role: "media" as const }];
      const sidecarTargets: { kind: string; path: string }[] = [];
      const sidecars = [...download.sidecars];
      if (opts.assets?.nfo) {
        const nfoPath = path.join(stagingDir, `${stem}.nfo`);
        await writeFile(
          nfoPath,
          creatorNfo({
            title: media.title,
            creator: creator?.name ?? null,
            description: media.description ?? null,
            publishedAt: media.published_at,
            durationSeconds: media.duration_seconds ?? null,
            provider: media.provider,
            providerMediaId: media.provider_media_id,
            url: media.url,
          }),
          "utf8"
        );
        sidecars.push({ kind: "nfo", path: nfoPath });
      }
      const seenTargets = new Set<string>([mediaTarget]);
      for (const sc of sidecars) {
        const scTarget = path.join(targetDir, `${stem}${sidecarSuffix(sc.kind, sc.path)}`);
        // Two sidecars can never claim one target (the journal would refuse the whole import).
        if (seenTargets.has(scTarget)) continue;
        seenTargets.add(scTarget);
        files.push({ sourcePath: sc.path, targetPath: scTarget, role: "media" as const });
        sidecarTargets.push({ kind: sc.kind, path: scTarget });
      }
      const probe = await prepareDomainImportProbe({ libraryRoot: creator?.root_folder ?? this.opts.libraryRoot,
        targetPaths: files.map(file => file.targetPath), authorizeWrite: this.opts.authorizeWrite ?? (async () => null), assertCurrent: async () => {
          await assertDomainImportAuthority(this.db, this.#authority());
          if ((await this.#state(this.db, mediaIdentityId, request)).digest !== initial.digest)
            throw new DomainImportCompletionConflict("current canonical source, policy or destination differs");
        } });
      const plan = await planImport({ files, policy: this.opts.importPolicy, preserveSource: false, retainCopiedSource: true, authorizeProbe: probe.authorizeProbe });
      const snapshot = parseSnapshot({
        mediaIdentityId,
        providerMediaId: media.provider_media_id,
        channelId: creator?.provider_channel_id ?? null,
        playlistIds: memberships.filter((m) => m.source_kind === "playlist").map((m) => m.source_id),
        title: media.title,
        publishedAt: media.published_at,
        extractorVersion: download.extractorVersion,
        formatCandidates: [],
        selectedFormat: download.selectedFormatId ?? formatSelector,
        subtitles: sidecarTargets.filter((s) => s.kind === "subtitle").map((s) => s.path),
        assets: sidecarTargets,
        sourceUrl: media.url,
        policyVersion: opts.policyVersion ?? null,
        effectivePolicy: effective,
      });
      const intent = await prepareDomainImport(this.db, { domain: "creator", entityId: mediaIdentityId,
        parentId: media.creator_identity_id, sourceKey: domainImportDigest([media.provider, media.provider_media_id, media.url]),
        bindingDigest: initial.digest, libraryRoot: creator?.root_folder ?? this.opts.libraryRoot,
        stagingRoot: stagingDir, plan, targetEvidence: probe.evidence,
        data: { originalFileAssetId: media.file_asset_id, originalWanted: media.wanted === 1, request, snapshot }, authority: this.#authority() });
      admitted = plan.id;
      await new ImportExecutor(this.db, { authorizeWrite: this.opts.authorizeWrite ?? (async () => null) })
        .createPlan(plan, trx => admitDomainImport(trx, intent, this.#authority(), () => this.#assertBinding(trx, intent, [], false)));
      return await this.recover(plan.id, true);
    } finally {
      if (!admitted || !(await retainDomainImportStaging(this.db, admitted, stagingDir).catch(() => true)))
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  #authority(): DomainImportAuthority {
    return { authorizeMutation: async () => null, ...this.opts.completionAuthority };
  }
  async #state(db: Db, id: string, request: Record<string, unknown>) {
    await lockDomainImportEntity(db, "creator", id);
    const repo = new CreatorRepository(db), media = await repo.getMedia(id);
    if (!media) throw new DomainImportCompletionConflict("creator media is missing");
    if (media.creator_identity_id) await lockDomainImportParent(db, "creator", media.creator_identity_id);
    const creator = media.creator_identity_id ? await repo.getCreator(media.creator_identity_id) : null;
    const memberships = await db.selectFrom("creator_source_memberships").selectAll()
      .where("media_identity_id", "=", id).orderBy("source_id").limit(129).execute();
    if (memberships.length > 128) throw new DomainImportCompletionConflict("creator membership budget exceeded");
    const sourceIds = memberships.map(member => member.source_id);
    const sources = sourceIds.length ? await db.selectFrom("monitorable_sources").select(["id", "kind", "locator", "policy", "paused", "mode"])
      .where("id", "in", sourceIds).orderBy("id").execute() : [];
    const effective = await repo.effectivePolicy(id);
    const selectedSource = sources.find(source => source.id === effective.decidedBySourceId);
    if (request.sourcePolicyRevision !== null && request.sourcePolicyRevision !==
      domainImportDigest([effective, effective.decidedBySourceId, selectedSource?.policy ?? null]))
      throw new DomainImportCompletionConflict("creator selected source policy changed before acquisition");
    const runtimePolicy = await new PolicyRepository(db).effectiveFor({ domain: "creator", entityId: id });
    if (request.runtimePolicyRevision !== null && request.runtimePolicyRevision !== domainImportDigest(runtimePolicy))
      throw new DomainImportCompletionConflict("creator representation policy changed before acquisition");
    const digest = domainImportDigest({ media: [media.identity_id, media.provider, media.provider_media_id,
      media.creator_identity_id, media.url, media.title, media.content_kind, media.live_status, media.published_at,
      media.description, media.duration_seconds, media.language, media.monitored],
      creator: creator ? [creator.identity_id, creator.provider, creator.provider_channel_id, creator.name, creator.root_folder, creator.monitored] : null,
      memberships: memberships.map(m => [m.source_id, m.source_kind, m.removed_at]), sources, effective, runtimePolicy,
      request, root: this.opts.libraryRoot, policy: this.opts.importPolicy });
    return { media, creator, memberships, effective, digest };
  }
  async #assertBinding(db: Db, intent: DomainImportIntent, assets: CompletedDomainAsset[], completed: boolean) {
    const state = await this.#state(db, intent.entityId, domainImportRecord(intent.data.request));
    await assertDomainImportAttachment(db, intent, { digest: state.digest, fileAssetId: state.media.file_asset_id, wanted: state.media.wanted === 1,
      assets, completed, resourceRef: `creator-media:${intent.entityId}` });
    const blocked = await this.opts.mayLinkFile?.(db);
    if (blocked) throw new DomainImportCompletionConflict(blocked, intent.planId);
    if (completed) {
      const record = await readDomainImport(db, intent.planId);
      const result = domainImportRecord(JSON.parse(record.row.result ?? "null"));
      const snapshot = parseSnapshot(intent.data.snapshot);
      const row = await db.selectFrom("creator_extraction_snapshots").selectAll()
        .where("id", "=", domainImportString(result.snapshotId)).where("media_identity_id", "=", intent.entityId).executeTakeFirst();
      if (!row || row.provider_media_id !== snapshot.providerMediaId || row.channel_id !== snapshot.channelId ||
        row.playlist_ids !== JSON.stringify(snapshot.playlistIds) || row.title !== snapshot.title || row.published_at !== snapshot.publishedAt ||
        row.extractor_version !== snapshot.extractorVersion || row.format_candidates !== JSON.stringify(snapshot.formatCandidates) ||
        row.selected_format !== snapshot.selectedFormat || row.subtitles !== JSON.stringify(snapshot.subtitles) ||
        row.assets !== JSON.stringify(snapshot.assets) || row.source_url !== snapshot.sourceUrl ||
        row.policy_version !== snapshot.policyVersion || row.effective_policy !== JSON.stringify(snapshot.effectivePolicy))
        throw new DomainImportCompletionConflict("completed immutable Creator snapshot changed or is missing", intent.planId);
    }
  }
  async recover(planId: string, resume = false): Promise<CreatorAcquireResult> {
    const original = await readDomainImport(this.db, planId);
    if (original.intent.domain !== "creator") throw new DomainImportCompletionConflict("wrong completion domain", planId);
    if (resume) await executeDomainImport(this.db, planId, this.#authority(), {
      authorizeWrite: this.opts.authorizeWrite ?? (async () => null),
      assertBinding: (db, intent) => this.#assertBinding(db, intent, [], false) });
    const result = await completeDomainImport(this.db, planId, this.#authority(), {
      assertBinding: (db, intent, assets, completed) => this.#assertBinding(db, intent, assets, completed),
      link: async (db, intent, assets): Promise<CreatorAcquireResult> => {
        const snapshot = parseSnapshot(intent.data.snapshot);
        if (snapshot.mediaIdentityId !== intent.entityId || snapshot.assets.length + 1 !== assets.length ||
          snapshot.assets.some(asset => !assets.some(placed => placed.path === domainImportString(domainImportRecord(asset).path))))
          throw new DomainImportCompletionConflict("creator snapshot/sidecar target set differs", planId);
        const repo = new CreatorRepository(db);
        await repo.linkMediaFile(intent.entityId, assets[0]!.fileAssetId);
        await repo.clearFailure(intent.entityId);
        const snapshotId = await repo.recordSnapshot(snapshot);
        return { status: "imported", file: assets[0]!.path, snapshotId, failureKind: null, reason: null };
      },
      parseResult: (value): CreatorAcquireResult => {
        const result = domainImportRecord(value);
        if (result.status !== "imported" || result.failureKind !== null || result.reason !== null)
          throw new DomainImportCompletionConflict("invalid creator completion result", planId);
        return { status: "imported", file: domainImportString(result.file), snapshotId: domainImportString(result.snapshotId), failureKind: null, reason: null };
      },
    });
    await cleanupCompletedDomainImportStaging(this.db, planId, this.#authority(), this.opts.authorizeWrite ?? (async () => null)).catch(() => undefined);
    return result;
  }

  async #mayAcquire(): Promise<boolean> {
    const capability = await this.opts.authorizeAcquire?.();
    if (!capability) return false;
    assertCapability(capability, "ACQUISITION", "creator.download");
    return true;
  }
}

function parseSnapshot(value: unknown): Parameters<CreatorRepository["recordSnapshot"]>[0] {
  const row = domainImportRecord(value), effective = domainImportRecord(row.effectivePolicy);
  const nullable = (value: unknown) => value === null ? null : domainImportString(value);
  const action = (value: unknown) => {
    if (value !== "auto-acquire" && value !== "review" && value !== "discover" && value !== "ignore")
      throw new DomainImportCompletionConflict("invalid recorded creator policy action");
    return value;
  };
  if (!Array.isArray(effective.explanation) || effective.explanation.length > 128 ||
    !Array.isArray(row.formatCandidates) || row.formatCandidates.length !== 0 ||
    !Array.isArray(row.assets) || row.assets.length > 127)
    throw new DomainImportCompletionConflict("invalid recorded creator snapshot");
  return { mediaIdentityId: domainImportString(row.mediaIdentityId), providerMediaId: domainImportString(row.providerMediaId),
    channelId: nullable(row.channelId), playlistIds: domainImportStrings(row.playlistIds), title: domainImportString(row.title),
    publishedAt: nullable(row.publishedAt), extractorVersion: nullable(row.extractorVersion), formatCandidates: [],
    selectedFormat: nullable(row.selectedFormat), subtitles: domainImportStrings(row.subtitles),
    assets: row.assets.map(value => { const asset = domainImportRecord(value);
      return { kind: domainImportString(asset.kind), path: domainImportString(asset.path) }; }),
    sourceUrl: domainImportString(row.sourceUrl), policyVersion: nullable(row.policyVersion),
    effectivePolicy: { action: action(effective.action), decidedBySourceId: nullable(effective.decidedBySourceId),
      explanation: effective.explanation.map(value => { const entry = domainImportRecord(value);
        return { sourceId: domainImportString(entry.sourceId), sourceKind: domainImportString(entry.sourceKind),
          ...(entry.label === undefined ? {} : { label: domainImportString(entry.label) }),
          action: action(entry.action), reason: domainImportString(entry.reason) }; }) } };
}

export function sidecarSuffix(kind: string, filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (kind === "info-json") return ".info.json";
  if (kind === "thumbnail") return ext || ".jpg";
  if (kind === "description") return ".description";
  // OM120: keep the language tag (`.en.vtt`, `.nl.srt`) so several subtitle tracks coexist.
  if (kind === "subtitle") {
    const lang = /\.([A-Za-z0-9_-]{1,24})\.(?:vtt|srt|ass)$/i.exec(path.basename(filePath))?.[1];
    return `${lang ? `.${lang}` : ""}${ext || ".vtt"}`;
  }
  if (kind === "nfo") return ".nfo";
  return ext;
}

const xml = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    // strip what XML 1.0 cannot carry: C0 controls, lone surrogates, U+FFFE/U+FFFF
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");

/** Jellyfin/Kodi/Plex-agent episode NFO for one creator media item. */
export function creatorNfo(input: {
  title: string;
  creator: string | null;
  description: string | null;
  publishedAt: string | null;
  durationSeconds: number | null;
  provider: string;
  providerMediaId: string;
  url: string;
}): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    "<episodedetails>",
    `  <title>${xml(input.title)}</title>`,
    ...(input.creator ? [`  <showtitle>${xml(input.creator)}</showtitle>`, `  <studio>${xml(input.creator)}</studio>`] : []),
    ...(input.description ? [`  <plot>${xml(input.description)}</plot>`] : []),
    ...(input.publishedAt ? [`  <aired>${xml(input.publishedAt.slice(0, 10))}</aired>`] : []),
    ...(input.durationSeconds ? [`  <runtime>${Math.round(input.durationSeconds / 60)}</runtime>`] : []),
    `  <uniqueid type="${xml(input.provider)}" default="true">${xml(input.providerMediaId)}</uniqueid>`,
    "</episodedetails>",
    "",
  ];
  return lines.join("\n");
}

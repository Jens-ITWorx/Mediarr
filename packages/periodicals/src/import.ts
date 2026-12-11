import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Db } from "@mediarr/database";
import type { EffectCapability } from "@mediarr/effects";
import type { HttpRequester } from "@mediarr/networking";
import { sanitizeComponent } from "@mediarr/naming";
import {
  ImportExecutor,
  planImport,
  prepareDomainImport, admitDomainImport, completeDomainImport, executeDomainImport,
  findDomainImport, readDomainImport, retainDomainImportStaging, domainImportDigest,
  lockDomainImportEntity, lockDomainImportParent, assertDomainImportAttachment, DomainImportCompletionConflict,
  domainImportRecord, domainImportString, assertDomainImportAuthority,
  cleanupCompletedDomainImportStaging, prepareDomainImportProbe,
  type DomainImportAuthority, type DomainImportIntent, type CompletedDomainAsset,
  type ImportPolicy,
} from "@mediarr/storage";
import { sniffFormat, type PeriodicalFormat } from "./feed.js";
import { PeriodicalRepository } from "./repository.js";

export interface PeriodicalImportResult {
  status: "imported" | "failed";
  file: string | null;
  reason: string | null;
  /** a transport or I/O failure that may succeed later; verification failures never do */
  retryable?: boolean;
}

/** At most `max` UTF-8 bytes, cut on a character boundary (file names are limited in bytes). */
function clip(value: string, max = 180): string {
  let out = "";
  for (const char of value) {
    if (Buffer.byteLength(out + char) > max) break;
    out += char;
  }
  return out.trim();
}

/** Library path of one issue: <root>/<Publication>/<Volume>/<Publication> - <date> - <Title>.<ext> */
export function periodicalIssuePath(input: {
  root: string;
  publication: string;
  volume: string;
  title: string;
  publishedAt: string | null;
  format: PeriodicalFormat;
}): string {
  const publication = sanitizeComponent(input.publication) || "Publication";
  const date = input.publishedAt ? input.publishedAt.slice(0, 10) : null;
  const title = sanitizeComponent(input.title) || "Issue";
  const name = [publication, date, title === publication ? null : title]
    .filter(Boolean)
    .join(" - ");
  return path.join(
    input.root,
    clip(publication, 120),
    sanitizeComponent(input.volume) || "Undated",
    `${clip(name)}.${input.format}`
  );
}

/**
 * Issue acquisition (master TODO 358): download the enclosure to a private staging folder →
 * verify the bytes are PDF / EPUB / CBZ (never trusting the feed's MIME type) and an accepted
 * format → JOURNALED import into the library → link. Composes the shared download, File Operation
 * Journal and reconciliation; an HTML error page or an unexpected format fails closed.
 */
export class PeriodicalIssueImport {
  readonly #repo: PeriodicalRepository;
  constructor(
    private readonly db: Db,
    private readonly http: HttpRequester,
    private readonly opts: {
      importPolicy: ImportPolicy;
      libraryRoot: string;
      authorizeWrite: () => Promise<EffectCapability | null>;
      maxBytes?: number;
      completionAuthority?: DomainImportAuthority;
      stagingRoot?: string;
    }
  ) {
    this.#repo = new PeriodicalRepository(db);
  }

  async downloadAndImport(issueId: string, signal?: AbortSignal): Promise<PeriodicalImportResult> {
    try {
      const original = await findDomainImport(this.db, "periodical", issueId, this.opts.completionAuthority?.operationRef ?? this.opts.completionAuthority?.jobId);
      if (original) return await this.recover(original.intent.planId, signal, true);
    } catch (error) { return { status: "failed", file: null, reason: (error as Error).message, retryable: false }; }
    const issue = await this.#repo.getIssue(issueId);
    if (!issue) return { status: "failed", file: null, reason: "issue not found" };
    if (issue.fileAssetId) return { status: "imported", file: null, reason: "already downloaded" };
    if (!issue.enclosureUrl)
      return { status: "failed", file: null, reason: "the feed item has no file" };
    const publication = await this.#repo.getPublication(issue.publicationIdentityId);
    if (!publication) return { status: "failed", file: null, reason: "publication not found" };
    const bindingDigest = this.#digest(issue, publication);
    await assertDomainImportAuthority(this.db, this.#authority(signal));
    const stage = this.opts.stagingRoot ?? tmpdir();
    await mkdir(stage, { recursive: true });
    const work = await mkdtemp(path.join(stage, "mediarr-periodical-"));
    let admitted: string | null = null;
    try {
      if (!this.http.downloadToFile)
        return { status: "failed", file: null, reason: "no streaming download transport" };
      const staged = path.join(work, randomUUID());
      const timeoutMs = 30 * 60 * 1000;
      await this.http.downloadToFile(issue.enclosureUrl, staged, {
        maxResponseBytes: this.opts.maxBytes ?? 1024 * 1024 * 1024,
        timeoutMs,
        resumeAttempts: 3,
        ...(signal ? { signal } : {}),
      });
      const size = (await stat(staged)).size;
      if (issue.enclosureLength && size < issue.enclosureLength * 0.5)
        return {
          status: "failed",
          file: null,
          reason: `download truncated: ${size} bytes of ${issue.enclosureLength} declared`,
          retryable: true,
        };
      const handle = await open(staged, "r");
      const head = Buffer.alloc(128);
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      await handle.close();
      const format = sniffFormat(head.subarray(0, bytesRead));
      if (!format)
        return {
          status: "failed",
          file: null,
          reason: "the download is not a PDF, EPUB or CBZ file (error page or login wall?)",
        };
      if (!publication.formats.includes(format))
        return {
          status: "failed",
          file: null,
          reason: `the download is ${format.toUpperCase()}, which this publication does not accept`,
        };
      let target = periodicalIssuePath({
        root: publication.rootFolder ?? this.opts.libraryRoot,
        publication: publication.title,
        volume: issue.volume,
        title: issue.title,
        publishedAt: issue.publishedAt,
        format,
      });
      // two issues with the same date and title (morning/evening editions) get distinct names
      if (
        await stat(target).then(
          () => true,
          () => false
        )
      ) {
        const tag = createHash("sha256").update(issue.guid).digest("hex").slice(0, 8);
        target = `${target.slice(0, -(format.length + 1))} [${tag}].${format}`;
      }
      const probe = await prepareDomainImportProbe({ libraryRoot: publication.rootFolder ?? this.opts.libraryRoot,
        targetPaths: [target], authorizeWrite: this.opts.authorizeWrite, assertCurrent: async () => {
          await assertDomainImportAuthority(this.db, this.#authority(signal));
          if (await this.#binding(this.db, issueId) !== bindingDigest)
            throw new DomainImportCompletionConflict("current canonical source, policy or destination differs");
        } });
      const plan = await planImport({
        authorizeProbe: probe.authorizeProbe,
        files: [{ sourcePath: staged, targetPath: target, role: "media" }],
        policy: this.opts.importPolicy,
        preserveSource: false,
        retainCopiedSource: true,
      });
      const executor = new ImportExecutor(this.db, { authorizeWrite: this.opts.authorizeWrite });
      const intent = await prepareDomainImport(this.db, { domain: "periodical", entityId: issueId,
        parentId: issue.publicationIdentityId, sourceKey: domainImportDigest([issue.guid, issue.enclosureUrl, issue.enclosureLength]),
        bindingDigest, libraryRoot: publication.rootFolder ?? this.opts.libraryRoot,
        stagingRoot: work, plan, targetEvidence: probe.evidence,
        data: { originalFileAssetId: issue.fileAssetId, originalWanted: issue.wanted, format }, authority: this.#authority(signal) });
      admitted = plan.id;
      await executor.createPlan(plan, trx => admitDomainImport(trx, intent, this.#authority(signal),
        () => this.#assertBinding(trx, intent, [], false)));
      return await this.recover(plan.id, signal, true);
    } catch (error) {
      return {
        status: "failed",
        file: null,
        reason: error instanceof Error ? error.message : String(error),
        retryable: !(error instanceof DomainImportCompletionConflict),
      };
    } finally {
      if (!admitted || !(await retainDomainImportStaging(this.db, admitted, work).catch(() => true)))
        await rm(work, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  #authority(signal?: AbortSignal): DomainImportAuthority {
    return { authorizeMutation: async () => null, ...this.opts.completionAuthority, ...(signal ? { signal } : {}) };
  }
  async #binding(db: Db, id: string): Promise<string> {
    await lockDomainImportEntity(db, "periodical", id);
    const repo = new PeriodicalRepository(db), issue = await repo.getIssue(id);
    if (issue) await lockDomainImportParent(db, "periodical", issue.publicationIdentityId);
    const publication = issue ? await repo.getPublication(issue.publicationIdentityId) : null;
    if (!issue || !publication) throw new DomainImportCompletionConflict("periodical issue/publication is missing");
    return this.#digest(issue, publication);
  }
  #digest(issue: NonNullable<Awaited<ReturnType<PeriodicalRepository["getIssue"]>>>,
    publication: NonNullable<Awaited<ReturnType<PeriodicalRepository["getPublication"]>>>) {
    return domainImportDigest({ issue: [issue.identityId, issue.publicationIdentityId, issue.guid, issue.enclosureUrl,
      issue.enclosureType, issue.enclosureLength, issue.title, issue.publishedAt, issue.volume, issue.monitored],
      publication: [publication.identityId, publication.title, publication.rootFolder, publication.formats, publication.monitored],
      root: this.opts.libraryRoot, policy: this.opts.importPolicy });
  }
  async #assertBinding(db: Db, intent: DomainImportIntent, assets: CompletedDomainAsset[], completed: boolean) {
    const digest = await this.#binding(db, intent.entityId);
    const issue = await new PeriodicalRepository(db).getIssue(intent.entityId);
    if (!issue) throw new DomainImportCompletionConflict("periodical issue is missing", intent.planId);
    await assertDomainImportAttachment(db, intent, { digest, fileAssetId: issue.fileAssetId, wanted: issue.wanted, completed, assets,
      resourceRef: `periodical-issue:${intent.entityId}` });
  }
  async recover(planId: string, signal?: AbortSignal, resume = false): Promise<PeriodicalImportResult> {
    const original = await readDomainImport(this.db, planId);
    if (original.intent.domain !== "periodical") throw new DomainImportCompletionConflict("wrong completion domain", planId);
    if (resume) await executeDomainImport(this.db, planId, this.#authority(signal), {
      authorizeWrite: this.opts.authorizeWrite,
      assertBinding: (db, intent) => this.#assertBinding(db, intent, [], false) });
    const result = await completeDomainImport(this.db, planId, this.#authority(signal), {
      assertBinding: (db, intent, assets, completed) => this.#assertBinding(db, intent, assets, completed),
      link: async (db, intent, assets): Promise<PeriodicalImportResult> => {
        const format = intent.data.format;
        if (format !== "pdf" && format !== "epub" && format !== "cbz") throw new DomainImportCompletionConflict("invalid periodical format", planId);
        await new PeriodicalRepository(db).linkIssueFile(intent.entityId, assets[0]!.fileAssetId, format);
        return { status: "imported", file: assets[0]!.path, reason: null };
      },
      parseResult: (value): PeriodicalImportResult => {
        const result = domainImportRecord(value);
        if (result.status !== "imported" || result.reason !== null) throw new DomainImportCompletionConflict("invalid periodical completion result", planId);
        return { status: "imported", file: domainImportString(result.file), reason: null };
      },
    });
    await cleanupCompletedDomainImportStaging(this.db, planId, this.#authority(signal), this.opts.authorizeWrite).catch(() => undefined);
    return result;
  }
}

import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import {
  downloadMoveApplySchema,
  downloadMoveNativeStateSchema,
  downloadMovePreviewInputSchema,
  downloadMoveReceiptSchema,
  type DownloadMovePreview,
  type DownloadMoveReceipt,
} from "@mediarr/contracts/requests/download-move-completed";
import { nowIso, sql, type Db } from "@mediarr/database";
import { toClientConfig, type AdapterRegistry } from "@mediarr/download-clients";
import type { SecretBox } from "@mediarr/config";
import type { EffectBroker } from "@mediarr/effects";
import { RemotePathMapper, type RegisteredRoot } from "@mediarr/storage";
import {
  browseDownloadMoveTarget,
  captureDownloadMoveTarget,
  captureDownloadMoveSourceLocation,
  DownloadMoveTargetError,
} from "./downloadMoveTarget.js";
import { captureDownloadMoveFiles } from "./downloadMoveFiles.js";
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function hold(reason: ConstructorParameters<typeof DownloadMoveTargetError>[0]): never {
  throw new DownloadMoveTargetError(reason);
}
const mappingsSchema = z
  .array(
    z.object({
      remotePrefix: z.string().min(1).max(2048),
      localPrefix: z.string().min(1).max(2048),
    })
  )
  .min(1)
  .max(16);
type Input = z.infer<typeof downloadMovePreviewInputSchema>;
type Access = { key: string; adult: boolean; actorUserId: string };
/** Every callback re-reads the current session, role, privacy and visibility of this exact native job. */
export type DownloadMoveAccess = () => Promise<Access>;
type Review = {
  clientId: string;
  externalId: string;
  scope: string;
  input: Input;
  revision: string;
  expires: number;
};
type Operation = {
  actorUserId: string;
  configuration: string;
  desired: Input;
  remotePath: string | null;
  receipt: DownloadMoveReceipt;
  phase: "dispatching" | "terminal";
  createdAt: string;
};
/** A native location ACK is never represented as physical relocation completion. Unknown writes are never replayed. */
export class DownloadMoveCompletedService {
  readonly #reviews = new Map<string, Review>();
  readonly #running = new Set<string>();
  constructor(
    private readonly db: Db,
    private readonly deps: {
      clientRegistry: AdapterRegistry;
      secretBox?: SecretBox;
      effectBroker: EffectBroker;
      roots: () => readonly RegisteredRoot[];
      protectedPaths: () => readonly string[];
      allowTargets: () => boolean;
    }
  ) {}
  private async client(clientId: string) {
    const row = await this.db
      .selectFrom("download_clients")
      .selectAll()
      .where("id", "=", clientId)
      .executeTakeFirst();
    if (!row || row.enabled !== 1) hold("client-unavailable");
    const config = toClientConfig(row, this.deps.secretBox),
      adapter = this.deps.clientRegistry.get(row.kind);
    if (
      !adapter.capabilities.supportsMoveCompleted ||
      !adapter.getMoveCompleted ||
      !adapter.setMoveCompleted ||
      !adapter.getFiles ||
      !adapter.getJobsSnapshot
    )
      hold("unsupported");
    const mappings = mappingsSchema.safeParse(config.settings.pathMappings);
    return {
      config,
      adapter,
      configuration: hash({ ...config, enabled: row.enabled }),
      mappings: mappings.success ? mappings.data : [],
    };
  }
  async roots(clientId: string) {
    await this.client(clientId);
    return {
      roots: this.deps
        .roots()
        .filter((root) => ["downloads", "import"].includes(root.kind) && root.domain !== "adult")
        .map((root) => ({
          id: root.id,
          kind: root.kind,
          label: (
            path
              .basename(path.resolve(root.path))
              .replace(/[\u0000-\u001f\u007f]/g, "")
              .trim() || root.kind
          ).slice(0, 128),
        })),
      allowTargets: this.deps.allowTargets(),
    };
  }
  async browse(clientId: string, input: { rootId: string; relativePath: string; offset: number }) {
    const client = await this.client(clientId);
    return browseDownloadMoveTarget(
      this.deps.roots(),
      client.mappings,
      input,
      input.offset,
      this.deps.protectedPaths()
    );
  }
  private async snapshot(
    clientId: string,
    externalId: string,
    input: Input,
    access: DownloadMoveAccess
  ) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(externalId)) hold("identity-unproven");
    const scope = await access(),
      client = await this.client(clientId);
    if (!this.deps.allowTargets()) hold("target-changes-disabled");
    const inventory = await client.adapter.getJobsSnapshot!(client.config);
    if (
      !inventory.authenticated ||
      !inventory.complete ||
      inventory.jobs.length > 10000 ||
      new Set(inventory.jobs.map((job) => job.externalId.toLowerCase())).size !==
        inventory.jobs.length
    )
      hold("identity-unproven");
    const jobs = inventory.jobs.filter(
      (job) => job.externalId.toLowerCase() === externalId.toLowerCase()
    );
    if (jobs.length !== 1) hold("identity-unproven");
    const job = jobs[0]!;
    // This surface deliberately has no private target namespace; a newly private native category is held.
    if (
      job.category?.toLowerCase().startsWith("mediarr-adult") ||
      job.nativeCategory?.toLowerCase().startsWith("mediarr-adult")
    )
      hold("identity-unproven");
    const native = downloadMoveNativeStateSchema.parse(
      await client.adapter.getMoveCompleted!(client.config, externalId)
    );
    if (!input.enabled && !native.canDisable) hold("unsupported");
    if (input.enabled && native.mode === "after-completion" && job.state === "completed")
      hold("already-completed");
    if (
      input.enabled &&
      native.mode === "relocate-now" &&
      (job.state !== "completed" || job.progress !== 1 || job.busy)
    )
      hold("not-completed");
    let target = null,
      files = null,
      sourceNamespace = null;
    if (input.enabled) {
      target = await captureDownloadMoveTarget(
        this.deps.roots(),
        client.mappings,
        input.target,
        this.deps.protectedPaths()
      );
      const immediate = native.mode === "relocate-now",
        mapper = new RemotePathMapper(client.mappings);
      const save = job.savePath ? await mapper.toContainedLocal(job.savePath) : null,
        content = job.contentPath ? await mapper.toContainedLocal(job.contentPath) : null;
      if (!save || !content) hold("mapping-unavailable");
      sourceNamespace = await captureDownloadMoveSourceLocation(
        this.deps.roots(),
        content,
        this.deps.protectedPaths()
      );
      files = await captureDownloadMoveFiles({
        files: await client.adapter.getFiles!(client.config, externalId),
        totalSizeBytes: native.totalSizeBytes,
        sourceSavePath: save,
        sourceContentPath: content,
        target,
        roots: this.deps.roots(),
        mappings: client.mappings,
        protectedPaths: this.deps.protectedPaths(),
        immediate,
      });
      if (immediate) await this.assertUnused(clientId, externalId, files.sourcePaths);
    }
    if (
      (await access()).key !== scope.key ||
      (await this.client(clientId)).configuration !== client.configuration
    )
      hold("configuration-changed");
    const revision = hash({
      scope: scope.key,
      configuration: client.configuration,
      native,
      job: {
        id: job.externalId,
        state: job.state,
        busy: job.busy ?? false,
        savePath: job.savePath,
        contentPath: job.contentPath,
      },
      target,
      files,
      sourceNamespace,
    });
    return { scope, client, native, target, revision };
  }
  private async assertUnused(clientId: string, externalId: string, paths: readonly string[]) {
    const grabs = await this.db
      .selectFrom("grabs")
      .select("status")
      .where("download_client_id", "=", clientId)
      .where(sql<string>`lower(external_client_job_id)`, "=", externalId.toLowerCase())
      .limit(1001)
      .execute();
    if (grabs.length > 1000 || grabs.some((grab) => grab.status !== "imported"))
      hold("source-in-use");
    const keys = new Set(paths.map((value) => path.resolve(value).normalize("NFC").toLowerCase()));
    // One bounded shared catalogue scan, never a query per payload file. No partial scan grants authority.
    let after = "",
      count = 0;
    for (;;) {
      const rows = await this.db
        .selectFrom("file_assets")
        .select(["id", "path"])
        .where("id", ">", after)
        .orderBy("id")
        .limit(500)
        .execute();
      for (const row of rows) {
        if (++count > 50000) hold("source-in-use");
        if (keys.has(path.resolve(row.path).normalize("NFC").toLowerCase())) hold("source-in-use");
      }
      if (rows.length < 500) break;
      after = rows.at(-1)!.id;
    }
    const operations = await this.db
      .selectFrom("file_operations")
      .innerJoin("import_plans", "import_plans.id", "file_operations.plan_id")
      .select(["source_path", "target_path"])
      .where("import_plans.status", "not in", ["completed", "cancelled", "invalidated"])
      .limit(5001)
      .execute();
    if (
      operations.length > 5000 ||
      operations.some((row) =>
        [row.source_path, row.target_path].some(
          (value) => value !== null && keys.has(path.resolve(value).normalize("NFC").toLowerCase())
        )
      )
    )
      hold("source-in-use");
  }
  async preview(
    clientId: string,
    externalId: string,
    raw: unknown,
    access: DownloadMoveAccess
  ): Promise<DownloadMovePreview> {
    const input = downloadMovePreviewInputSchema.parse(raw);
    const base = {
      clientId,
      externalId,
      enabled: input.enabled,
      target: input.target,
      requiresConfirmation: true as const,
    };
    try {
      const current = await this.snapshot(clientId, externalId, input, access),
        expires = Date.now() + 120000,
        token = randomUUID();
      for (const [key, value] of this.#reviews)
        if (value.expires < Date.now()) this.#reviews.delete(key);
      if (this.#reviews.size >= 8) this.#reviews.delete(this.#reviews.keys().next().value!);
      this.#reviews.set(token, {
        clientId,
        externalId,
        scope: current.scope.key,
        input,
        revision: current.revision,
        expires,
      });
      return {
        ...base,
        state: "ready",
        mode: current.native.mode,
        blockedReason: null,
        reviewToken: token,
        revision: current.revision,
        expiresAt: new Date(expires).toISOString(),
        effect:
          current.native.mode === "relocate-now"
            ? "move-completed-data-now"
            : "configure-future-completion",
        proof: current.target
          ? {
              namespace: "configured-client-path-mapping",
              localFolder: "existing-directory-at-review",
              remoteWriteability: "not-proven",
              futureFilesystemState: "not-proven",
            }
          : null,
      };
    } catch (error) {
      if (!(error instanceof DownloadMoveTargetError)) throw error;
      return {
        ...base,
        state: "held",
        mode: null,
        blockedReason: error.reason,
        reviewToken: null,
        revision: null,
        expiresAt: null,
        effect: null,
        proof: null,
      };
    }
  }
  private operationKey(id: string) {
    return `download.move.operation/${id}`;
  }
  private receiptKey(id: string) {
    return `download.move.receipt/${id}`;
  }
  private ownerKey(clientId: string, externalId: string) {
    return `download.move.owner/${clientId}/${hash(externalId.toLowerCase())}`;
  }
  async status(
    clientId: string,
    externalId: string,
    operationId: string,
    access: DownloadMoveAccess
  ) {
    const scope = await access(),
      row = await this.db
        .selectFrom("app_settings")
        .select("value")
        .where("key", "in", [this.operationKey(operationId), this.receiptKey(operationId)])
        .executeTakeFirst();
    if (!row) hold("review-expired");
    const operation = JSON.parse(row.value) as Operation;
    if (
      operation.actorUserId !== scope.actorUserId ||
      operation.receipt.clientId !== clientId ||
      operation.receipt.externalId !== externalId
    )
      hold("identity-unproven");
    if ((await access()).key !== scope.key) hold("identity-unproven");
    return downloadMoveReceiptSchema.parse(operation.receipt);
  }
  async apply(
    clientId: string,
    externalId: string,
    raw: unknown,
    access: DownloadMoveAccess,
    authorize: (db: Db) => Promise<void>
  ): Promise<DownloadMoveReceipt> {
    const request = downloadMoveApplySchema.parse(raw),
      existing = await this.db
        .selectFrom("app_settings")
        .select("key")
        .where("key", "in", [
          this.operationKey(request.operationId),
          this.receiptKey(request.operationId),
        ])
        .executeTakeFirst();
    if (existing) return this.status(clientId, externalId, request.operationId, access);
    const review = this.#reviews.get(request.reviewToken);
    this.#reviews.delete(request.reviewToken);
    if (
      !review ||
      review.clientId !== clientId ||
      review.externalId !== externalId ||
      review.expires < Date.now() ||
      review.revision !== request.expectedRevision ||
      (await access()).key !== review.scope
    )
      hold("review-expired");
    const current = await this.snapshot(clientId, externalId, review.input, access);
    if (current.revision !== review.revision) hold("target-changed");
    const grant = await this.deps.effectBroker.authorize(
      "EXTERNAL_MUTATION",
      "download.setMoveCompleted"
    );
    if (!grant.granted)
      throw new AppError(
        ErrorCode.EFFECT_DENIED,
        "Client changes are held by the current runtime mode",
        503
      );
    const receipt: DownloadMoveReceipt = {
      operationId: request.operationId,
      clientId,
      externalId,
      mode: current.native.mode,
      outcome: "outcome-unknown",
      confirmedNativeState: false,
      bytesMoved: "not-certified",
      automaticRetry: false,
    };
    const operation: Operation = {
        actorUserId: current.scope.actorUserId,
        configuration: current.client.configuration,
        desired: review.input,
        remotePath: current.target?.remotePath ?? null,
        receipt,
        phase: "dispatching",
        createdAt: nowIso(),
      },
      owner = this.ownerKey(clientId, externalId),
      key = this.operationKey(request.operationId);
    await this.db.transaction().execute(async (trx) => {
      await authorize(trx);
      if (
        await trx
          .selectFrom("app_settings")
          .select("key")
          .where("key", "=", owner)
          .executeTakeFirst()
      )
        hold("outcome-unknown");
      const oldReceipts = await trx
        .selectFrom("app_settings")
        .select("key")
        .where("key", "like", "download.move.receipt/%")
        .where("updated_at", "<", new Date(Date.now() - 30 * 86400000).toISOString())
        .orderBy("updated_at")
        .limit(1000)
        .execute();
      if (oldReceipts.length)
        await trx
          .deleteFrom("app_settings")
          .where(
            "key",
            "in",
            oldReceipts.map((row) => row.key)
          )
          .execute();
      const retained = await trx
        .selectFrom("app_settings")
        .select("key")
        .where((eb) =>
          eb.or([
            eb("key", "like", "download.move.operation/%"),
            eb("key", "like", "download.move.receipt/%"),
          ])
        )
        .limit(1001)
        .execute();
      if (retained.length >= 1000) hold("outcome-unknown");
      await trx
        .insertInto("app_settings")
        .values([
          { key: owner, value: request.operationId, updated_at: nowIso() },
          { key, value: JSON.stringify(operation), updated_at: nowIso() },
        ])
        .execute();
      await authorize(trx);
    });
    this.#running.add(request.operationId);
    let attempted = false;
    try {
      // Reserve before the call, then recheck every local/native witness. Crash/transport ambiguity retains the fence.
      const fresh = await this.snapshot(clientId, externalId, review.input, access);
      if (fresh.revision !== review.revision) hold("target-changed");
      await this.db.transaction().execute(authorize);
      const lateGrant = await this.deps.effectBroker.authorize(
        "EXTERNAL_MUTATION",
        "download.setMoveCompleted"
      );
      if (!lateGrant.granted) throw new Error("Client mutation held");
      attempted = true;
      await current.client.adapter.setMoveCompleted!(
        lateGrant.capability,
        current.client.config,
        externalId,
        {
          enabled: review.input.enabled,
          ...(operation.remotePath ? { path: operation.remotePath } : {}),
        }
      );
      receipt.outcome = "acknowledged";
      try {
        const observed = downloadMoveNativeStateSchema.parse(
          await current.client.adapter.getMoveCompleted!(current.client.config, externalId)
        );
        receipt.confirmedNativeState =
          observed.enabled === review.input.enabled &&
          (!review.input.enabled || observed.path === operation.remotePath);
      } catch {
        /* ACK remains an ACK, never bytes proof. */
      }
      operation.phase = "terminal";
    } catch {
      // A failed preflight has no external effect. After invocation even a timeout may have applied.
      if (!attempted) {
        receipt.outcome = "rejected";
        operation.phase = "terminal";
      }
    } finally {
      this.#running.delete(request.operationId);
    }
    operation.receipt = receipt;
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable("app_settings")
        .set({ value: JSON.stringify(operation), updated_at: nowIso() })
        .where("key", "=", key)
        .execute();
      if (operation.phase === "terminal") {
        await trx
          .insertInto("app_settings")
          .values({
            key: this.receiptKey(request.operationId),
            value: JSON.stringify(operation),
            updated_at: nowIso(),
          })
          .execute();
        await trx.deleteFrom("app_settings").where("key", "=", key).execute();
        await trx
          .deleteFrom("app_settings")
          .where("key", "=", owner)
          .where("value", "=", request.operationId)
          .execute();
      }
    });
    await access();
    return receipt;
  }
}

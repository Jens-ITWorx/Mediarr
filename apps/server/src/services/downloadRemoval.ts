import { addBlocklistEntry, BlocklistError } from "@mediarr/acquisition";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import { parseResourceRef } from "@mediarr/domain";
import { toClientConfig, type ClientJob, type DownloadClientAdapter } from "@mediarr/download-clients";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import {
  adultNotFound,
  assertClientJobVisible,
  freshPrivacyScope,
  isAdultClientCategory,
  isAdultRef,
  isPrivateCorrelation,
  registerPrivateCorrelation,
} from "./adultScope.js";
import { contentHashAdapters } from "./downloadPauseControl.js";
import type { Runtime } from "./runtime.js";
import { SESSION_COOKIE, validateSession } from "./sessions.js";

export const downloadRemovalRequestSchema = z
  .object({
    deleteData: z.boolean().default(false),
    blocklist: z.boolean().default(false),
    searchAgain: z.boolean().default(false),
  })
  .strict();
export type DownloadRemovalRequest = z.infer<typeof downloadRemovalRequestSchema>;

/**
 * `removed`: the client removed the job; `not_in_client`: the client no longer had it, so only the
 * grab stopped; `local_only`: no usable client binding (or no remove support), the client was not changed.
 */
export type DownloadRemovalOutcome = "removed" | "not_in_client" | "local_only";
export interface DownloadRemovalReceipt {
  grabId: string;
  outcome: DownloadRemovalOutcome;
  blocklisted: boolean;
  search: "queued" | "suppressed" | "not_requested";
}

/** Grabs that may still hold a client job; terminal grabs have nothing left to remove. */
export const REMOVABLE_GRAB_STATUSES = [
  "dispatch_unknown",
  "reconciliation_required",
  "sent",
  "downloading",
  "completed",
] as const;
export const REMOVED_BY_OPERATOR = "removed_by_operator";

function fail(status: number, message: string): never {
  throw new AppError(
    status === 404
      ? ErrorCode.NOT_FOUND
      : status === 409
        ? ErrorCode.CONFLICT
        : status === 403
          ? ErrorCode.FORBIDDEN
          : status === 400
            ? ErrorCode.VALIDATION_FAILED
            : ErrorCode.EFFECT_DENIED,
    message,
    status
  );
}

/**
 * "Remove from client" for a stuck download: removes the exact client job (proven to be this grab's,
 * like pause/resume), stops the grab, and optionally blocks the release and searches again. Every
 * client call happens outside a database transaction and after the effect broker granted it.
 */
export class DownloadRemoval {
  constructor(
    private readonly db: Db,
    private readonly runtime: Pick<Runtime, "clientRegistry" | "secretBox" | "effectBroker" | "commands" | "events">
  ) {
    if (db.isTransaction) throw new Error("Download removal cannot hold a database transaction across client calls");
  }

  private async actor(req: FastifyRequest, actorId: string): Promise<void> {
    const signed = req.cookies[SESSION_COOKIE],
      token = signed ? req.unsignCookie(signed) : null;
    const current = token?.valid ? await validateSession(this.db, token.value) : null;
    if (!current || current.user.id !== actorId || current.user.role !== "admin")
      fail(403, "Current administrator authority is required");
    req.sessionUser = current.user;
  }

  private async load(req: FastifyRequest, grabId: string, actorId: string, liveCategory?: string | null) {
    await this.actor(req, actorId);
    const grab = await this.db.selectFrom("grabs").selectAll().where("id", "=", grabId).executeTakeFirst();
    if (!grab) fail(404, "Download not found");
    const client = grab.download_client_id
      ? await this.db
          .selectFrom("download_clients")
          .selectAll()
          .where("id", "=", grab.download_client_id)
          .executeTakeFirst()
      : undefined;
    const isPrivate =
      isAdultRef(grab.resource_ref) ||
      (await isPrivateCorrelation(this.db, grab.correlation_id)) ||
      isAdultClientCategory(client?.category) ||
      isAdultClientCategory(liveCategory);
    const scope = await freshPrivacyScope(req, this.db);
    if (isPrivate && !scope.adult) throw adultNotFound();
    if (client && grab.external_client_job_id)
      await assertClientJobVisible(
        scope.adult
          ? req
          : { sessionUser: req.sessionUser ? { ...req.sessionUser, permissions: [] } : null },
        this.db,
        client.id,
        grab.external_client_job_id
      );
    return {
      grab,
      client: client && client.enabled === 1 && grab.external_client_job_id ? client : null,
      isPrivate,
    };
  }

  private async observeOn(): Promise<boolean> {
    const row = await this.db
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", "runtime.denyAllSideEffects")
      .executeTakeFirst();
    return row?.value !== "0";
  }

  async remove(req: FastifyRequest, grabId: string, input: DownloadRemovalRequest): Promise<DownloadRemovalReceipt> {
    const actor = requireAdmin(req);
    const first = await this.load(req, grabId, actor.id);
    if (!(REMOVABLE_GRAB_STATUSES as readonly string[]).includes(first.grab.status))
      fail(409, "This download already finished or stopped; there is nothing left to remove");
    const grant = await this.runtime.effectBroker.authorize("EXTERNAL_MUTATION", "download.remove");
    if (!grant.granted) fail(503, "Download changes are disabled in the current runtime mode");
    // The broker may yield: recheck authority, privacy and the binding before touching the client.
    const { grab, client, isPrivate } = await this.load(req, grabId, actor.id);
    if (
      grab.status !== first.grab.status ||
      grab.download_client_id !== first.grab.download_client_id ||
      grab.external_client_job_id !== first.grab.external_client_job_id
    )
      fail(409, "The download changed; review it again");
    if (await this.observeOn()) fail(503, "Download changes are disabled in the current runtime mode");

    let outcome: DownloadRemovalOutcome = "local_only";
    let adapter: DownloadClientAdapter | null = null;
    if (client) {
      try {
        adapter = this.runtime.clientRegistry.get(client.kind);
      } catch {
        adapter = null;
      }
    }
    if (client && adapter?.remove && adapter.capabilities.supportsRemove) {
      if (input.deleteData && !adapter.capabilities.supportsRemoveWithData)
        fail(400, "This download client cannot delete the downloaded data; remove it without deleting the data");
      const config = toClientConfig(client, this.runtime.secretBox);
      let jobs: ClientJob[];
      try {
        jobs = await adapter.getJobs(config);
      } catch {
        fail(503, "The current download client state is unavailable");
      }
      const job = jobs.find((row) => row.externalId === grab.external_client_job_id);
      if (!job) outcome = "not_in_client";
      else {
        if (isAdultClientCategory(job.category) && !(await freshPrivacyScope(req, this.db)).adult) throw adultNotFound();
        // Never turn a same-title replacement or a hex-shaped opaque ID into ownership evidence.
        const immutableHash =
          contentHashAdapters.has(adapter.kind) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(job.externalId);
        if (!immutableHash && !(job.tags ?? []).includes(grab.id) && job.category !== grab.id)
          fail(409, "Mediarr cannot prove this client job belongs to this download; remove it in the download client");
        await this.actor(req, actor.id);
        if (await this.observeOn()) fail(503, "Download changes are disabled in the current runtime mode");
        try {
          await adapter.remove(grant.capability, config, job.externalId, { deleteData: input.deleteData });
        } catch {
          // A lost acknowledgement never proves the client did nothing: only absence proves removal.
          const after = await adapter.getJobs(config).catch(() => null);
          if (!after || after.some((row) => row.externalId === job.externalId))
            fail(503, "The download client did not confirm the removal; nothing was changed in Mediarr");
        }
        outcome = "removed";
      }
    }

    const stopped = await this.db
      .updateTable("grabs")
      .set({ status: "abandoned", failure_reason: REMOVED_BY_OPERATOR, completed_at: new Date().toISOString() })
      .where("id", "=", grab.id)
      .where("status", "=", grab.status)
      .executeTakeFirst();
    if (Number(stopped.numUpdatedRows ?? 0) !== 1 && outcome === "local_only")
      fail(409, "The download changed; review it again");

    if (isPrivate) await registerPrivateCorrelation(this.db, req.id);
    let blocklisted = false;
    if (input.blocklist && grab.resource_ref) {
      try {
        const entry = await addBlocklistEntry(this.db, {
          grabId: grab.id,
          reason: "Removed from the download client by an administrator",
          actor: actor.id,
        });
        blocklisted = true;
        await this.runtime.events.append("acquisition.blocklist.added", {
          correlationId: req.id,
          payload: { id: entry.id, created: entry.created, by: actor.id },
        });
      } catch (error) {
        if (!(error instanceof BlocklistError)) throw error;
      }
    }
    let search: DownloadRemovalReceipt["search"] = "not_requested";
    if (input.searchAgain && grab.resource_ref) {
      const result = await this.runtime.commands.requestAcquisitionSearch(
        parseResourceRef(grab.resource_ref, grab.representation_slot_key),
        req.id,
        "acquire.search"
      );
      search = result.enqueued ? "queued" : "suppressed";
    }
    await this.runtime.events.append("download.removed", {
      correlationId: req.id,
      ...(grab.resource_ref ? { resourceRef: grab.resource_ref } : {}),
      payload: { grabId: grab.id, outcome, deleteData: input.deleteData, blocklisted, search, by: actor.id },
    });
    return { grabId: grab.id, outcome, blocklisted, search };
  }
}

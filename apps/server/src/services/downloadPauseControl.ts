import { createHash } from "node:crypto";
import { AppError, ErrorCode, type DownloadPauseControlRead, type DownloadPauseControlRequest, type SessionUser } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import { toClientConfig, type ClientJob, type DownloadClientAdapter } from "@mediarr/download-clients";
import type { FastifyRequest } from "fastify";
import { requireAdmin } from "../plugins/auth.js";
import { adultNotFound, assertClientJobVisible, freshPrivacyScope, isAdultClientCategory, isAdultRef, isPrivateCorrelation } from "./adultScope.js";
import { SESSION_COOKIE, validateSession } from "./sessions.js";
import { torrentRetirementClientDigest } from "./torrentRetirement.js";
import type { Runtime } from "./runtime.js";

function fail(status: number, message: string): never { throw new AppError(status === 404 ? ErrorCode.NOT_FOUND : status === 409 ? ErrorCode.CONFLICT : status === 403 ? ErrorCode.FORBIDDEN : ErrorCode.EFFECT_DENIED, message, status); }
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
// These adapters expose a content hash as externalId; opaque scheduler/client IDs are reusable.
export const contentHashAdapters = new Set(["qbittorrent", "transmission", "deluge", "flood", "rtorrent"]);
const identity = (job: ClientJob) => ({ externalId: job.externalId, name: job.name, sizeBytes: job.sizeBytes,
  category: job.category, tags: [...(job.tags ?? [])].sort(), savePath: job.savePath, contentPath: job.contentPath });

/**
 * Requests authorized by an action token (FE101 webhooks) instead of a session cookie. The value
 * re-reads the token and its owner, so a revoked token or demoted owner stops the batch midway,
 * exactly like an expired session does for the "Pause all" button.
 */
const actionTokenAuthority = new WeakMap<FastifyRequest, () => Promise<SessionUser | null>>();
export function authorizeByActionToken(req: FastifyRequest, revalidate: () => Promise<SessionUser | null>): void {
  actionTokenAuthority.set(req, revalidate);
}

/** Read-check-dispatch-check; every network call occurs outside a database transaction. */
export class DownloadPauseControl {
  constructor(private readonly db: Db, private readonly runtime: Pick<Runtime, "clientRegistry" | "secretBox" | "effectBroker">) {
    if (db.isTransaction) throw new Error("Download controls cannot hold a database transaction across client calls");
  }

  private async actor(req: FastifyRequest, actorId: string) {
    const signed = req.cookies[SESSION_COOKIE], token = signed ? req.unsignCookie(signed) : null;
    const viaToken = actionTokenAuthority.get(req);
    const current = token?.valid
      ? (await validateSession(this.db, token.value))?.user ?? null
      : viaToken ? await viaToken() : null;
    if (!current || current.id !== actorId || current.role !== "admin") fail(403, "Current administrator authority is required");
    req.sessionUser = current;
  }
  private async binding(req: FastifyRequest, grabId: string, actorId: string, liveCategory?: string | null) {
    await this.actor(req, actorId);
    const grab = await this.db.selectFrom("grabs").selectAll().where("id", "=", grabId).executeTakeFirst();
    if (!grab) fail(404, "Download not found");
    const client = grab.download_client_id ? await this.db.selectFrom("download_clients").selectAll().where("id", "=", grab.download_client_id).executeTakeFirst() : undefined;
    const privateScope = isAdultRef(grab.resource_ref) || await isPrivateCorrelation(this.db, grab.correlation_id) || isAdultClientCategory(client?.category) || isAdultClientCategory(liveCategory);
    const scope = await freshPrivacyScope(req, this.db);
    if (privateScope && !scope.adult) throw adultNotFound();
    if (client && grab.external_client_job_id) await assertClientJobVisible(scope.adult ? req : {
      sessionUser: req.sessionUser ? { ...req.sessionUser, permissions: [] } : null,
    }, this.db, client.id, grab.external_client_job_id);
    if (!client || client.enabled !== 1 || !grab.external_client_job_id) return { grab, client: null };
    return { grab, client };
  }
  private bindingHash({ grab, client }: Awaited<ReturnType<DownloadPauseControl["binding"]>>) {
    return digest({ grab: { id: grab.id, resourceRef: grab.resource_ref, client: grab.download_client_id, externalId: grab.external_client_job_id,
      status: grab.status, title: grab.release_title, correlation: grab.correlation_id, slotId: grab.representation_slot_id, slotKey: grab.representation_slot_key },
      config: client ? torrentRetirementClientDigest(client, this.runtime.secretBox) : null });
  }
  private async live(req: FastifyRequest, grabId: string, actorId: string, reviewedAt: string) {
    const binding = await this.binding(req, grabId, actorId), { grab, client } = binding;
    const blocked = (reason: DownloadPauseControlRead["blockedReason"], state: DownloadPauseControlRead["state"] = "unknown") => ({
      read: { grabId, resourceRef: grab.resource_ref, state, action: null, snapshot: null, reviewedAt, blockedReason: reason } as DownloadPauseControlRead,
      binding, job: null,
    });
    if (!["sent", "downloading"].includes(grab.status)) return blocked("terminal");
    if (!client) return blocked("unavailable");
    let adapter: DownloadClientAdapter;
    try { adapter = this.runtime.clientRegistry.get(client.kind); } catch { return blocked("unavailable"); }
    if (!adapter.capabilities.supportsPause || !adapter.pause || !adapter.resume) return blocked("unsupported");
    let jobs: ClientJob[];
    try { jobs = await adapter.getJobs(toClientConfig(client, this.runtime.secretBox)); }
    catch { fail(503, "The current download client state is unavailable"); }
    await this.actor(req, actorId);
    if (jobs.length > 5000 || new Set(jobs.map(job => job.externalId)).size !== jobs.length) return blocked("identity_unproven");
    const job = jobs.find(row => row.externalId === grab.external_client_job_id);
    if (!job) return blocked("identity_unproven");
    if (isAdultClientCategory(job.category) && !(await freshPrivacyScope(req, this.db)).adult) throw adultNotFound();
    // Never turn a same-title replacement or a hex-shaped opaque ID into ownership evidence.
    const immutableHash = contentHashAdapters.has(adapter.kind) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(job.externalId);
    if (!immutableHash && !(job.tags ?? []).includes(grab.id) && job.category !== grab.id)
      return blocked("identity_unproven");
    if (!["queued", "downloading", "paused"].includes(job.state)) return blocked("terminal", job.state);
    const snapshot = digest({ binding: this.bindingHash(binding), job: identity(job), state: job.state, reviewedAt });
    return { read: { grabId, resourceRef: grab.resource_ref, state: job.state, action: job.state === "paused" ? "resume" : "pause", snapshot, reviewedAt, blockedReason: null } as DownloadPauseControlRead,
      binding, job };
  }
  async read(req: FastifyRequest, grabId: string) {
    const actor = requireAdmin(req);
    const result = await this.live(req, grabId, actor.id, new Date().toISOString());
    // A client/identity change while reading is not a usable review.
    const fresh = await this.binding(req, grabId, actor.id, result.job?.category);
    if (this.bindingHash(fresh) !== this.bindingHash(result.binding)) fail(409, "The download changed; review it again");
    return result.read;
  }
  async apply(req: FastifyRequest, grabId: string, input: DownloadPauseControlRequest) {
    const actor = requireAdmin(req), age = Date.now() - Date.parse(input.reviewedAt);
    if (!Number.isFinite(age) || age < 0 || age >= 30_000) fail(409, "The download review expired; refresh it");
    const current = await this.live(req, grabId, actor.id, input.reviewedAt);
    if (!current.job || !current.binding.client || current.read.snapshot !== input.snapshot || current.read.action !== input.action) fail(409, "The download changed; review it again");
    const operation = input.action === "pause" ? "download.pause" : "download.resume";
    const grant = await this.runtime.effectBroker.authorize("EXTERNAL_MUTATION", operation);
    if (!grant.granted) fail(503, "Download changes are disabled in the current runtime mode");
    const latest = await this.live(req, grabId, actor.id, input.reviewedAt);
    if (!latest.job || !latest.binding.client || latest.read.snapshot !== input.snapshot || latest.read.action !== input.action) fail(409, "The download changed; review it again");
    const finalBinding = await this.binding(req, grabId, actor.id, latest.job.category);
    if (this.bindingHash(finalBinding) !== this.bindingHash(latest.binding)) fail(409, "The download changed; review it again");
    const observe = await this.db.selectFrom("app_settings").select("value").where("key", "=", "runtime.denyAllSideEffects").executeTakeFirst();
    if (observe?.value !== "0") fail(503, "Download changes are disabled in the current runtime mode");
    if (Date.now() - Date.parse(input.reviewedAt) >= 30_000) fail(409, "The download review expired; refresh it");
    // The live category may not yet exist in the observed ledger; keep that privacy witness current.
    if (isAdultClientCategory(latest.job.category) && !(await freshPrivacyScope(req, this.db)).adult) throw adultNotFound();
    const adapter = this.runtime.clientRegistry.get(latest.binding.client.kind), config = toClientConfig(latest.binding.client, this.runtime.secretBox);
    let state: DownloadPauseControlRead["state"] = "unknown", confirmed = false;
    try {
      await adapter[input.action]!(grant.capability, config, latest.job.externalId);
      const jobs = await adapter.getJobs(config), matches = jobs.filter(job => job.externalId === latest.job!.externalId && digest(identity(job)) === digest(identity(latest.job!)));
      if (matches.length === 1) { state = matches[0]!.state; confirmed = input.action === "pause" ? state === "paused" : ["queued", "downloading"].includes(state); }
    } catch { /* A lost acknowledgement never proves that the client did nothing. */ }
    const after = await this.binding(req, grabId, actor.id, latest.job.category);
    if (this.bindingHash(after) !== this.bindingHash(latest.binding)) { confirmed = false; state = "unknown"; }
    return { grabId, action: input.action, outcome: confirmed ? "confirmed" as const : "unconfirmed" as const, state };
  }
}

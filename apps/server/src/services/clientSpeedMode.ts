import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db, type DownloadClientsTable } from "@mediarr/database";
import { toClientConfig, type AlternativeSpeedLimits } from "@mediarr/download-clients";
import type { JobContext } from "@mediarr/jobs";
import type { Runtime } from "./runtime.js";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const changed = () => new AppError(ErrorCode.CONFLICT, "Client speed mode or its configuration changed. Refresh its current state before changing it.", 409);
const native = z.object({ enabled: z.boolean(), downloadBytesPerSecond: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(), uploadBytesPerSecond: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable() }).strict();
export const clientSpeedModePayload = z.object({ clientId: z.uuid(), desiredEnabled: z.boolean(), expectedNative: native,
  configuration: z.string().regex(/^[a-f0-9]{64}$/), expiresAt: z.string().datetime() }).strict();
type Payload = z.infer<typeof clientSpeedModePayload>;
type Receipt = { actorScope: string; clientId: string; configuration: string; snapshot: AlternativeSpeedLimits; expires: number };

/** Explicit native mode only. This service never edits configured limits, pauses jobs or guesses an equivalent mode. */
export class ClientSpeedModes {
  readonly #previews = new Map<string, Receipt>();
  constructor(private readonly db: Db, private readonly runtime: Pick<Runtime, "clientRegistry" | "secretBox" | "effectBrokerForDatabase">) {}
  async #client(clientId: string) {
    const row = await this.db.selectFrom("download_clients").selectAll().where("id", "=", clientId).executeTakeFirst();
    if (!row || row.enabled !== 1) throw changed();
    const adapter = this.runtime.clientRegistry.get(row.kind);
    const supported = adapter.capabilities.supportsAlternativeSpeedLimits === true &&
      typeof adapter.getAlternativeSpeedLimits === "function" && typeof adapter.setAlternativeSpeedLimits === "function";
    return { row, adapter, supported, configuration: configuration(row), config: toClientConfig(row, this.runtime.secretBox) };
  }
  async preview(clientId: string, actorScope: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const before = await this.#client(clientId);
    if (!before.supported) return { supported: false as const };
    let snapshot: AlternativeSpeedLimits;
    try { snapshot = native.parse(await before.adapter.getAlternativeSpeedLimits!(before.config, signal)); }
    catch { throw new AppError(ErrorCode.CONFLICT, "The client did not provide a usable current alternative-limit state. Refresh before changing it.", 409); }
    signal?.throwIfAborted();
    if ((await this.#client(clientId)).configuration !== before.configuration) throw changed();
    const observedAt = nowIso(), expires = Date.now() + 60_000;
    for (const [token, value] of this.#previews) if (value.expires <= Date.now()) this.#previews.delete(token);
    if (this.#previews.size >= 32) this.#previews.delete(this.#previews.keys().next().value!);
    const previewToken = randomUUID();
    this.#previews.set(previewToken, { clientId, actorScope, configuration: before.configuration, snapshot, expires });
    return { supported: true as const, ...snapshot, observedAt, expiresAt: new Date(expires).toISOString(), previewToken };
  }
  /** A one-shot receipt yields a server-issued job payload, never client-supplied configuration/credentials. */
  consume(clientId: string, previewToken: string, desiredEnabled: boolean, actorScope: string): Payload {
    const receipt = this.#previews.get(previewToken);
    if (!receipt || receipt.clientId !== clientId || receipt.actorScope !== actorScope || receipt.expires <= Date.now()) throw changed();
    this.#previews.delete(previewToken);
    return { clientId, desiredEnabled, expectedNative: receipt.snapshot, configuration: receipt.configuration, expiresAt: new Date(receipt.expires).toISOString() };
  }
  async execute(ctx: JobContext) {
    const payload = clientSpeedModePayload.parse(ctx.payload);
    const active = async () => {
      if (!ctx.assertActive) throw new Error("Client mode requires current execution ownership");
      await ctx.assertActive(); ctx.signal.throwIfAborted();
      if (payload.expiresAt <= nowIso()) throw changed();
      const job = await this.db.selectFrom("jobs").select(["actor_user_id", "resource_ref", "type"]).where("id", "=", ctx.jobId).executeTakeFirst();
      if (!job?.actor_user_id || job.type !== "download-clients.speed-mode" || job.resource_ref !== `download-client:${payload.clientId}`) throw changed();
      const actor = await this.db.selectFrom("users").select(["role", "disabled_at"]).where("id", "=", job.actor_user_id).executeTakeFirst();
      if (actor?.role !== "admin" || actor.disabled_at !== null) throw new AppError(ErrorCode.FORBIDDEN, "Current client administration permission changed", 403);
      const client = await this.#client(payload.clientId);
      if (!client.supported || client.configuration !== payload.configuration) throw changed();
      const grant = await this.runtime.effectBrokerForDatabase(this.db).authorize("EXTERNAL_MUTATION", "download.setAlternativeSpeedLimits");
      if (!grant.granted) throw new AppError(ErrorCode.EFFECT_DENIED, "Client changes are held by the current runtime mode", 503);
      return { ...client, capability: grant.capability };
    };
    let client = await active();
    let current: AlternativeSpeedLimits;
    try { current = native.parse(await client.adapter.getAlternativeSpeedLimits!(client.config, ctx.signal)); }
    catch { throw new AppError(ErrorCode.CONFLICT, "Current native speed limits are unavailable. No change was sent.", 409); }
    if (digest(current) !== digest(payload.expectedNative)) throw changed();
    client = await active();
    if (current.enabled !== payload.desiredEnabled) {
      try { await client.adapter.setAlternativeSpeedLimits!(client.capability, client.config, payload.desiredEnabled, ctx.signal); }
      catch { throw new AppError(ErrorCode.CONFLICT, "The client change could not be confirmed. Refresh the native state before making another change.", 409); }
    }
    ctx.signal.throwIfAborted();
    await active();
    let observed: AlternativeSpeedLimits;
    try { observed = native.parse(await client.adapter.getAlternativeSpeedLimits!(client.config, ctx.signal)); }
    catch { throw new AppError(ErrorCode.CONFLICT, "The client state after the request is unknown. Refresh before making another change.", 409); }
    if (observed.enabled !== payload.desiredEnabled || observed.downloadBytesPerSecond !== current.downloadBytesPerSecond || observed.uploadBytesPerSecond !== current.uploadBytesPerSecond ||
        (await this.#client(payload.clientId)).configuration !== payload.configuration) throw changed();
    await active();
    return { ...observed, observedAt: nowIso(), source: "native-client" as const };
  }
}
function configuration(row: DownloadClientsTable): string { return digest(row); }

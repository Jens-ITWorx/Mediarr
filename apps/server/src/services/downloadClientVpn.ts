import { BlockList, isIP } from "node:net";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { SecretBox } from "@mediarr/config";
import { nowIso, sql, type Db, type DownloadClientsTable } from "@mediarr/database";
import { isPrivateAddress, type HttpRequester } from "@mediarr/networking";
import type { JobContext } from "@mediarr/jobs";
import type { AttentionInbox } from "./operations.js";

const CONFIG = "vpnNamespaceProbe", TOKEN = "vpnProbeToken", STATE = "download-client.vpn-observation."; // repopulse:allow-secret (settings key names)
const OBSERVATION_PAGE = 10;
const processName = z.string().max(15).regex(/^[A-Za-z0-9_.-]+$/);
function subnet(value: string) {
  const [ip, prefix, extra] = value.split("/"), family = isIP(ip ?? ""), bits = Number(prefix);
  if (extra !== undefined || !family || !/^\d+$/.test(prefix ?? "") || !Number.isInteger(bits) || bits < 1 || bits > (family === 4 ? 32 : 128) || isPrivateAddress(ip!)) return null;
  try { const block = new BlockList(); block.addSubnet(ip!, bits, family === 4 ? "ipv4" : "ipv6"); return { block, family }; } catch { return null; }
}
export const clientVpnConfigSchema = z.object({ enabled: z.boolean().default(false), endpoint: z.string().max(2048).default(""),
  allowHttp: z.boolean().default(false), expectedProcessName: z.string().max(15).default(""), expectedCidrs: z.array(z.string().max(80)).max(64).default([]),
}).strict().superRefine((value, ctx) => {
  if (!value.enabled && !value.endpoint) return;
  try { const url = new URL(value.endpoint); if (!["http:", "https:"].includes(url.protocol) || url.protocol === "http:" && !value.allowHttp || url.username || url.password || url.search || url.hash || value.enabled && (!value.expectedCidrs.length || !processName.safeParse(value.expectedProcessName).success || value.expectedCidrs.some(cidr => !subnet(cidr)))) throw new Error(); }
  catch { ctx.addIssue({ code: "custom", message: "Review the probe endpoint, process name and explicit public CIDRs." }); }
});
export type ClientVpnConfig = z.infer<typeof clientVpnConfigSchema>;
const measured = z.object({ status: z.literal("measured"), ip: z.string().max(64) }).strict();
const unavailableFamily = z.object({ status: z.literal("unavailable") }).strict();
const receiptSchema = z.object({ version: z.literal(1), clientId: z.string().uuid(), clientBinding: z.string().regex(/^[a-f0-9]{64}$/), nonce: z.string().regex(/^[a-f0-9]{32}$/), observedAt: z.string().datetime(),
  topology: z.object({ scope: z.literal("same-netns-as-client-process"), processName, clientPid: z.number().int().positive(),
    networkNamespace: z.string().regex(/^net:\[\d+\]$/), processStartTicks: z.string().regex(/^\d+$/) }).strict(),
  ipv4: measured.or(unavailableFamily), ipv6: measured.or(unavailableFamily).or(z.object({ status: z.literal("disabled"), proof: z.literal("all-kernel-interfaces-disabled") }).strict()),
}).strict();
export interface ClientVpnObservation { checkedAt: string; status: "disabled" | "unknown" | "policy-matched" | "outside-policy";
  reason: "disabled" | "probe-unavailable" | "configuration-changed" | "coverage-incomplete" | "expected-ranges" | "unexpected-egress";
  scope: "client-network-namespace"; ipv4: string | null; ipv6: string | null; ipv6Disabled: boolean }
const observationSchema = z.object({ checkedAt: z.string().datetime(), status: z.enum(["disabled", "unknown", "policy-matched", "outside-policy"]),
  reason: z.enum(["disabled", "probe-unavailable", "configuration-changed", "coverage-incomplete", "expected-ranges", "unexpected-egress"]),
  scope: z.literal("client-network-namespace"), ipv4: z.string().refine(value => isIP(value) === 4).nullable(),
  ipv6: z.string().refine(value => isIP(value) === 6).nullable(), ipv6Disabled: z.boolean() }).strict();
const genericError = (status: number, message: string) => new AppError(status === 404 ? ErrorCode.NOT_FOUND : ErrorCode.CONFLICT, message, status);
const binding = (row: DownloadClientsTable) => createHash("sha256").update(JSON.stringify([row.id, row.kind, row.enabled, row.host, row.port, row.use_ssl, row.url_base, row.username, row.password, row.api_key, row.settings])).digest("hex");
const routingBinding = (row: DownloadClientsTable) => createHash("sha256").update(JSON.stringify([row.id, row.kind, row.host, row.port, row.use_ssl, row.url_base, row.username])).digest("hex");
const unknown = (reason: ClientVpnObservation["reason"] = "probe-unavailable", now = new Date()): ClientVpnObservation => ({ checkedAt: now.toISOString(), status: "unknown", reason,
  scope: "client-network-namespace", ipv4: null, ipv6: null, ipv6Disabled: false });
const object = (raw: string): Record<string, unknown> => { const value: unknown = JSON.parse(raw); if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(); return value as Record<string, unknown>; };
const signature = (token: string, text: string) => createHmac("sha256", token).update(text).digest("hex");
const equalSignature = (expected: string, actual: unknown) => typeof actual === "string" && /^[a-f0-9]{64}$/.test(actual) && timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(actual, "hex"));

/** A matching namespace policy is NOT a claim about application-specific proxy/bind rules or every protocol. */
export class DownloadClientVpn {
  constructor(private readonly db: Db, private readonly http: HttpRequester, private readonly box?: SecretBox) {}
  private async row(id: string) { const row = await this.db.selectFrom("download_clients").selectAll().where("id", "=", id).executeTakeFirst(); if (!row) throw genericError(404, "Download client not found"); return row; }
  async read(id: string) {
    const row = await this.row(id);
    let config: ClientVpnConfig, tokenPresent = false;
    try { const settings = object(row.settings); config = clientVpnConfigSchema.parse(settings[CONFIG] ?? {}); tokenPresent = typeof settings[TOKEN] === "string" && Boolean(settings[TOKEN]); }
    catch { return { config: null, clientBinding: routingBinding(row), tokenPresent: false, observation: unknown() }; }
    let observation = config.enabled ? unknown() : { ...unknown("disabled"), status: "disabled" as const };
    const saved = await this.db.selectFrom("app_settings").select("value").where("key", "=", `${STATE}${id}`).executeTakeFirst();
    try { if (saved && Buffer.byteLength(saved.value) < 8192) { const state = JSON.parse(saved.value) as { binding: string; observation: ClientVpnObservation }; const age = Date.now() - Date.parse(state.observation.checkedAt);
      if (config.enabled && state.binding === binding(row) && age >= 0 && age <= 10 * 60_000) observation = observationSchema.parse(state.observation); } } catch { /* Unknown instead of stale health. */ }
    return { config, clientBinding: routingBinding(row), tokenPresent, observation };
  }
  async save(id: string, input: ClientVpnConfig, token?: string, authorize?: (trx: Db) => Promise<void>) {
    const config = clientVpnConfigSchema.parse(input), row = await this.row(id);
    if (!this.box) throw genericError(409, "An encryption key is required to save a namespace probe.");
    let settings: Record<string, unknown>; try { settings = object(row.settings); } catch { throw genericError(409, "Client settings require review."); }
    if (token !== undefined && !/^[\x21-\x7e]{32,256}$/.test(token)) throw genericError(409, "Review the namespace probe credential.");
    if (token) settings[TOKEN] = this.box.encrypt(token);
    if (config.enabled && (typeof settings[TOKEN] !== "string" || !this.box.isEncrypted(settings[TOKEN]))) throw genericError(409, "Save an encrypted namespace probe credential before enabling it.");
    settings[CONFIG] = config;
    await this.db.transaction().execute(async trx => {
    await authorize?.(trx);
    const changed = await trx.updateTable("download_clients").set({ settings: JSON.stringify(settings), updated_at: nowIso() })
      .where("id", "=", id).where("settings", "=", row.settings).executeTakeFirst();
    if (Number(changed.numUpdatedRows) !== 1) throw genericError(409, "Client settings changed; review them again.");
    await authorize?.(trx);
    });
    return this.read(id);
  }
  async observe(id: string, signal?: AbortSignal): Promise<ClientVpnObservation> {
    signal?.throwIfAborted(); const row = await this.row(id), now = new Date();
    let observation = unknown(), config: ClientVpnConfig;
    let configured = false;
    try { const settings = object(row.settings), candidate = settings[CONFIG];
      configured = !!candidate && typeof candidate === "object" && !Array.isArray(candidate) && (candidate as Record<string, unknown>).enabled === true;
      config = clientVpnConfigSchema.parse(candidate ?? {});
      configured = config.enabled;
      if (!config.enabled || row.enabled !== 1) return { ...unknown("disabled"), status: "disabled" };
      if (!this.box || typeof settings[TOKEN] !== "string" || !this.box.isEncrypted(settings[TOKEN])) throw new Error();
      const token = this.box.decrypt(settings[TOKEN]), nonce = randomBytes(16).toString("hex"), requestedAt = now.toISOString(), clientBinding = routingBinding(row);
      const url = new URL(config.endpoint.replace(/\/+$/, "") + "/v1/client-network");
      url.search = new URLSearchParams({ clientId: id, clientBinding, nonce, requestedAt }).toString();
      const response = await this.http.request(url, { method: "GET", redirect: "manual", timeoutMs: 15_000, maxResponseBytes: 16_384,
        headers: { authorization: `Bearer ${token}`, "x-mediarr-signature": signature(token, `GET\n${id}\n${clientBinding}\n${nonce}\n${requestedAt}`) }, ...(signal ? { signal } : {}) });
      if (response.statusCode !== 200 || response.url !== url.href || response.body.length > 16_384 || !equalSignature(signature(token, response.body.toString("utf8")), response.headers["x-mediarr-probe-signature"])) throw new Error();
      const receipt = receiptSchema.parse(response.json()), measuredAt = Date.parse(receipt.observedAt), finishedAt = Date.now();
      if (receipt.clientId !== id || receipt.clientBinding !== clientBinding || receipt.nonce !== nonce || receipt.topology.processName !== config.expectedProcessName || measuredAt < now.getTime() - 1000 || measuredAt > finishedAt + 1000 || finishedAt - measuredAt > 30_000) throw new Error();
      const families = [[4, receipt.ipv4], [6, receipt.ipv6]] as const;
      let mismatch = false, incomplete = false;
      const ranges = config.expectedCidrs.map(subnet);
      for (const [family, evidence] of families) {
        if (evidence.status === "disabled") continue;
        if (evidence.status !== "measured" || isIP(evidence.ip) !== family || isPrivateAddress(evidence.ip)) { incomplete = true; continue; }
        const expected = ranges.filter(range => range?.family === family);
        if (!expected.length) incomplete = true;
        else if (!expected.some(range => range!.block.check(evidence.ip, family === 4 ? "ipv4" : "ipv6"))) mismatch = true;
      }
      observation = { checkedAt: new Date().toISOString(), status: mismatch ? "outside-policy" : incomplete ? "unknown" : "policy-matched",
        reason: mismatch ? "unexpected-egress" : incomplete ? "coverage-incomplete" : "expected-ranges", scope: "client-network-namespace",
        ipv4: receipt.ipv4.status === "measured" && isIP(receipt.ipv4.ip) === 4 && !isPrivateAddress(receipt.ipv4.ip) ? receipt.ipv4.ip : null,
        ipv6: receipt.ipv6.status === "measured" && isIP(receipt.ipv6.ip) === 6 && !isPrivateAddress(receipt.ipv6.ip) ? receipt.ipv6.ip : null, ipv6Disabled: receipt.ipv6.status === "disabled" };
    } catch { signal?.throwIfAborted(); observation = configured ? unknown() : { ...unknown("disabled"), status: "disabled" }; }
    signal?.throwIfAborted();
    return this.db.transaction().execute(async trx => {
      await trx.updateTable("download_clients").set({ updated_at: sql.ref("updated_at") }).where("id", "=", id).execute();
      const current = await trx.selectFrom("download_clients").selectAll().where("id", "=", id).executeTakeFirst();
      if (!current || binding(current) !== binding(row)) return unknown("configuration-changed");
      signal?.throwIfAborted(); const value = JSON.stringify({ binding: binding(row), observation });
      await trx.insertInto("app_settings").values({ key: `${STATE}${id}`, value, updated_at: nowIso() }).onConflict(c => c.column("key").doUpdateSet({ value, updated_at: nowIso() })).execute();
      return observation;
    });
  }
}

/** Existing READ scheduler hook. Warnings only; no pause/resume, media or client mutations. */
export async function observeDownloadClientVpns(input: { ctx: JobContext; db: Db; service: DownloadClientVpn; attention: Pick<AttentionInbox, "raise" | "recover"> }) {
  const payload = z.object({ after: z.string().max(256).optional() }).strict().parse(input.ctx.payload ?? {});
  const clients = await input.db.selectFrom("download_clients").select("id").where("enabled", "=", 1).where("id", ">", payload.after ?? "").orderBy("id").limit(OBSERVATION_PAGE + 1).execute();
  let checked = 0;
  for (const client of clients.slice(0, OBSERVATION_PAGE)) {
    input.ctx.signal.throwIfAborted(); await input.ctx.assertActive?.();
    const observation = await input.service.observe(client.id, input.ctx.signal);
    input.ctx.signal.throwIfAborted(); await input.ctx.assertActive?.();
    if (observation.status !== "disabled" && observation.status !== "policy-matched") await input.attention.raise({ fingerprint: `client-vpn:${client.id}`, kind: "download-client-vpn", severity: "warning",
      title: observation.status === "outside-policy" ? "Download client namespace egress is outside its expected ranges" : "Download client namespace protection could not be verified",
      detail: "Review the authenticated namespace probe, expected public CIDRs and current client routing. Mediarr did not pause or change any client.", source: "download-clients", affected: { clientId: client.id }, actions: ["resolve"],
      explanation: { what: "The opted-in client namespace check did not establish the expected egress policy.", why: "The measured address was outside policy, or authentication, process topology, freshness or address-family coverage was unavailable.",
        impact: "Protection for this client namespace is unconfirmed. This observation does not inspect application-specific proxy or bind rules.", dataSafety: "The observation changed no downloads, files or client settings.",
        attempted: "Mediarr requested a fresh signed observation from the explicitly configured probe inside the client namespace.", recommended: "Check the namespace probe deployment and expected ranges; rerun the observation before relying on its policy result." } });
    else if (observation.status === "policy-matched") await input.attention.recover(`client-vpn:${client.id}`);
    checked++; await input.ctx.setProgress(checked, clients.length > OBSERVATION_PAGE ? null : clients.length, "clients", "observing");
  }
  if (clients.length > OBSERVATION_PAGE) await input.ctx.enqueueChild("download-clients.vpn-observe", { after: clients[OBSERVATION_PAGE - 1]!.id }, { idempotencyKey: `client-vpn-after:${clients[OBSERVATION_PAGE - 1]!.id}`, maxAttempts: 1 });
  return { checked, complete: clients.length <= OBSERVATION_PAGE };
}

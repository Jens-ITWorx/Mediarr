import { createHmac, randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SecretBox } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type { HttpRequester, SafeRequestOptions, SafeResponse } from "@mediarr/networking";
import { DownloadClientVpn, clientVpnConfigSchema, observeDownloadClientVpns, type ClientVpnConfig } from "./downloadClientVpn.js";
import type { JobContext } from "@mediarr/jobs";

let ctx: TestDbContext, id: string;
const token = "synthetic-namespace-probe-token-at-least-32-chars", box = new SecretBox("synthetic-vpn-master-key-at-least-32-chars");
const policy: ClientVpnConfig = { enabled: true, endpoint: "https://probe.example.test", allowHttp: false, expectedProcessName: "qbittorrent-nox", expectedCidrs: ["8.8.8.0/24"] };
type Receipt = { version: number; clientId: string; clientBinding: string; nonce: string; observedAt: string; topology: { scope: string; processName: string; clientPid: number; networkNamespace: string; processStartTicks: string }; ipv4: { status: string; ip?: string }; ipv6: { status: string; ip?: string; proof?: string } };
const sign = (value: string) => createHmac("sha256", token).update(value).digest("hex");
function http(mutate: (receipt: Receipt) => void = () => {}, during?: () => Promise<void>) {
  return { request: vi.fn(async (raw: string | URL, options?: SafeRequestOptions): Promise<SafeResponse> => {
    const url = new URL(raw), nonce = url.searchParams.get("nonce")!, at = url.searchParams.get("requestedAt")!, clientBinding = url.searchParams.get("clientBinding")!;
    expect(options?.redirect).toBe("manual"); expect(options?.headers?.authorization).toBe(`Bearer ${token}`);
    expect(options?.headers?.["x-mediarr-signature"]).toBe(sign(`GET\n${id}\n${clientBinding}\n${nonce}\n${at}`));
    const receipt: Receipt = { version: 1, clientId: id, clientBinding, nonce, observedAt: new Date().toISOString(), topology: { scope: "same-netns-as-client-process", processName: "qbittorrent-nox", clientPid: 1, networkNamespace: "net:[12345]", processStartTicks: "123" },
      ipv4: { status: "measured", ip: "8.8.8.8" }, ipv6: { status: "disabled", proof: "all-kernel-interfaces-disabled" } };
    mutate(receipt); await during?.(); const body = Buffer.from(JSON.stringify(receipt));
    return { statusCode: 200, url: url.href, headers: { "x-mediarr-probe-signature": sign(body.toString()) }, body, text: () => body.toString(), json: () => JSON.parse(body.toString()) };
  }) } satisfies HttpRequester;
}
beforeEach(async () => {
  ctx = await createSqliteTestDb(); id = randomUUID();
  await ctx.handle.db.insertInto("download_clients").values({ id, kind: "qbittorrent", name: "Client", enabled: 1, priority: 0, host: "client.example.test", port: 8080,
    use_ssl: 0, url_base: null, username: null, password: null, api_key: null, category: null, settings: "{}", created_at: nowIso(), updated_at: nowIso() }).execute();
});
afterEach(async () => { await ctx.cleanup(); });

it("is disabled by default and only measures an explicitly opted-in, sealed, signed client namespace", async () => {
  const transport = http(), service = new DownloadClientVpn(ctx.handle.db, transport, box);
  expect((await service.observe(id)).status).toBe("disabled"); expect(transport.request).not.toHaveBeenCalled();
  await service.save(id, policy, token);
  expect((await service.observe(id))).toMatchObject({ status: "policy-matched", scope: "client-network-namespace", ipv4: "8.8.8.8", ipv6Disabled: true });
  const saved = await ctx.handle.db.selectFrom("download_clients").select("settings").where("id", "=", id).executeTakeFirstOrThrow();
  expect(saved.settings).not.toContain(token); expect(saved.settings).toContain("enc:v1:");
  const view = await service.read(id); expect(view.observation.status).toBe("policy-matched"); expect(JSON.stringify(view)).not.toContain(token);
});
it("never promotes wrong identity, nonce, process, stale time or incomplete IPv6 into a matched policy", async () => {
  const setup = new DownloadClientVpn(ctx.handle.db, http(), box); await setup.save(id, policy, token);
  for (const mutate of [(r: Receipt) => { r.clientId = randomUUID(); }, (r: Receipt) => { r.nonce = "0".repeat(32); },
    (r: Receipt) => { r.clientBinding = "0".repeat(64); },
    (r: Receipt) => { r.topology.processName = "unrelated"; }, (r: Receipt) => { r.observedAt = "2020-01-01T00:00:00.000Z"; },
    (r: Receipt) => { r.ipv6 = { status: "unavailable" }; }, (r: Receipt) => { r.ipv6 = { status: "measured", ip: "2606:4700:4700::1111" }; }]) {
    expect((await new DownloadClientVpn(ctx.handle.db, http(mutate), box).observe(id)).status).toBe("unknown");
  }
  const bad = http(); bad.request.mockImplementation(async raw => { const body = Buffer.from("{}"); return { statusCode: 200, url: String(raw), headers: { "x-mediarr-probe-signature": "0".repeat(64) }, body, text: () => "{}", json: () => ({}) }; });
  expect((await new DownloadClientVpn(ctx.handle.db, bad, box).observe(id)).status).toBe("unknown");
});
it("warns on measured out-of-policy egress and supports explicit IPv4 plus IPv6 CIDRs", async () => {
  const setup = new DownloadClientVpn(ctx.handle.db, http(), box); await setup.save(id, policy, token);
  expect((await new DownloadClientVpn(ctx.handle.db, http(r => { r.ipv4.ip = "9.9.9.9"; }), box).observe(id))).toMatchObject({ status: "outside-policy", reason: "unexpected-egress" });
  await setup.save(id, { ...policy, expectedCidrs: [...policy.expectedCidrs, "2606:4700::/32"] });
  expect((await new DownloadClientVpn(ctx.handle.db, http(r => { r.ipv6 = { status: "measured", ip: "2606:4700:4700::1111" }; }), box).observe(id)).status).toBe("policy-matched");
  expect(clientVpnConfigSchema.safeParse({ ...policy, endpoint: "https://user:secret@probe.example.test" }).success).toBe(false);
  expect(clientVpnConfigSchema.safeParse({ ...policy, expectedCidrs: ["0.0.0.0/0"] }).success).toBe(false);
});
it("discards in-flight proof after a current client configuration change and never persists that stale result", async () => {
  const setup = new DownloadClientVpn(ctx.handle.db, http(), box); await setup.save(id, policy, token);
  const service = new DownloadClientVpn(ctx.handle.db, http(() => {}, async () => {
    await ctx.handle.db.updateTable("download_clients").set({ host: "other-client.example.test" }).where("id", "=", id).execute();
  }), box);
  expect(await service.observe(id)).toMatchObject({ status: "unknown", reason: "configuration-changed" });
  expect(await ctx.handle.db.selectFrom("app_settings").select("key").where("key", "like", "download-client.vpn-observation.%").execute()).toHaveLength(0);
});

it("raises and recovers scoped warnings, then continues bounded client pages without any download mutation", async () => {
  const db = ctx.handle.db, setup = new DownloadClientVpn(db, http(), box); await setup.save(id, policy, token);
  const raise = vi.fn(async () => "incident"), recover = vi.fn(async () => {}), enqueueChild = vi.fn(async () => "child");
  const context: JobContext = { jobId: "vpn-observation", correlationId: "vpn-observation", payload: {}, signal: new AbortController().signal,
    assertActive: async () => {}, setProgress: async () => {}, setPhase: async () => {}, enqueueChild };
  await observeDownloadClientVpns({ ctx: context, db, service: new DownloadClientVpn(db, http(r => { r.ipv4.ip = "9.9.9.9"; }), box), attention: { raise, recover } });
  expect(raise).toHaveBeenCalledWith(expect.objectContaining({ fingerprint: `client-vpn:${id}`, severity: "warning" }));
  expect(JSON.stringify(raise.mock.calls)).not.toContain(token);
  await observeDownloadClientVpns({ ctx: context, db, service: setup, attention: { raise, recover } });
  expect(recover).toHaveBeenCalledWith(`client-vpn:${id}`);
  const original = await db.selectFrom("download_clients").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
  await db.insertInto("download_clients").values(Array.from({ length: 10 }, (_, index) => ({ ...original, id: randomUUID(), name: `Other client ${index}`, settings: "{}" }))).execute();
  const expected = await db.selectFrom("download_clients").select("id").orderBy("id").limit(10).execute();
  expect(await observeDownloadClientVpns({ ctx: context, db, service: setup, attention: { raise, recover } })).toEqual({ checked: 10, complete: false });
  expect(enqueueChild).toHaveBeenCalledWith("download-clients.vpn-observe", { after: expected[9]!.id }, expect.any(Object));
  expect(await db.selectFrom("grabs").select("id").execute()).toHaveLength(0);
  expect((await db.selectFrom("download_clients").select("settings").where("id", "=", id).executeTakeFirstOrThrow()).settings).toBe(original.settings);
});

it("keeps the actual configuration API admin-only, sealed and refused in Observe", async () => {
  const [{ mkdtemp, rm }, { tmpdir }, path, { loadConfig }, { createRuntime }, { buildApp }] = await Promise.all([
    import("node:fs/promises"), import("node:os"), import("node:path"), import("@mediarr/config"), import("./runtime.js"), import("../app.js"),
  ]);
  const directory = await mkdtemp(path.join(tmpdir(), "mediarr-client-vpn-api-"));
  const runtime = createRuntime(ctx.handle.db, { dataDir: directory, masterKey: "fixture-client-vpn-master-at-least-32-characters" });
  const app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: directory, MEDIARR_LOG_LEVEL: "error" }), dbHandle: ctx.handle, runtime });
  try {
    await app.ready();
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "vpn-admin", password: "correct-horse-battery" } });
    const cookie = `mediarr_session=${setup.cookies.find(value => value.name === "mediarr_session")!.value}`, url = `/api/v1/download-clients/${id}/vpn`;
    expect((await app.inject({ url })).statusCode).toBe(401);
    // Explicit Observe fixture: migration 0319 initializes fresh databases in normal mode.
    await runtime.mode.setObserve(true);
    expect((await app.inject({ method: "PUT", url, headers: { cookie }, payload: { config: policy, token } })).statusCode).toBe(503);
    await ctx.handle.db.insertInto("app_settings").values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: nowIso() })
      .onConflict(c => c.column("key").doUpdateSet({ value: "0" })).execute();
    const saved = await app.inject({ method: "PUT", url, headers: { cookie }, payload: { config: policy, token } });
    expect(saved.statusCode, saved.body).toBe(200); expect(saved.body).not.toContain(token); expect(saved.json().tokenPresent).toBe(true);
    await runtime.mode.setObserve(true);
    const refused = await app.inject({ method: "PUT", url, headers: { cookie }, payload: { config: { ...policy, enabled: false } } });
    expect(refused.statusCode).toBeGreaterThanOrEqual(400);
    expect((await app.inject({ url, headers: { cookie } })).json().config.enabled).toBe(true);
    await ctx.handle.db.updateTable("users").set({ role: "user" }).where("username", "=", "vpn-admin").execute();
    expect((await app.inject({ url, headers: { cookie } })).statusCode).toBe(403);
  } finally { await app.close(); await runtime.stop(); await rm(directory, { recursive: true, force: true }); }
}, 60_000);

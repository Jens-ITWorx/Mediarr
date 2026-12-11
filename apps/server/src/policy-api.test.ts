import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { MovieRepository, MovieRepresentationRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/** M27: the hierarchical policy API + Effective Policy Inspector wiring. */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

async function api(method: string, url: string, body?: unknown) {
  return app.inject({ method: method as "GET", url: `/api/v1${url}`, headers: { cookie }, ...(body ? { payload: body as object } : {}) });
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-pol-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 50, dataDir: tmp, appConfig: { allowPrivateHosts: [] } });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("Effective Policy Inspector API", () => {
  it("allows read-only policy inspection under Observe while keeping policy writes denied", async () => {
    const db = dbCtx.handle.db;
    await db.insertInto("app_settings").values({
      key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso(),
    }).onConflict((oc) => oc.column("key").doUpdateSet({ value: "1", updated_at: nowIso() })).execute();
    try {
      const chain = [{ scopeType: "domain", scopeId: "movie" }];
      const descriptor = { domain: "movie", entityId: "observe-item" };
      const requests = [
        ["/policy/effective", { chain }],
        ["/policy/for", descriptor],
        ["/policy/for/simulate", {
          descriptor, overrides: [{ node: { scopeType: "domain", scopeId: "movie" }, fields: { quality: "HD" } }],
        }],
      ] as const;
      for (const [url, body] of requests) {
        const response = await api("POST", url, body);
        expect(response.statusCode, `${url}: ${response.body}`).toBe(200);
      }
      const write = await api("PUT", "/policy/domain/movie", { fields: { quality: "HD" } });
      expect(write.statusCode).toBe(503);
      expect(write.json().code).toBe("EFFECT_DENIED");
    } finally {
      await db.updateTable("app_settings").set({ value: "0" }).where("key", "=", "runtime.denyAllSideEffects").execute();
    }
  });

  it("resolves an inherited chain with provenance, then an override, then reset", async () => {
    await api("PUT", "/policy/global/global", { fields: { quality: "A", monitored: true } });
    await api("PUT", "/policy/domain/movie", { fields: { quality: "B" } });

    const chain = [
      { scopeType: "global", scopeId: null },
      { scopeType: "domain", scopeId: "movie" },
      { scopeType: "entity", scopeId: "m1" },
    ];
    const eff = (await api("POST", "/policy/effective", { chain })).json() as { fields: Record<string, unknown>; provenance: Record<string, { scopeType: string }>; policyVersion: string };
    expect(eff.fields).toEqual({ quality: "B", monitored: true });
    expect(eff.provenance.quality!.scopeType).toBe("domain");
    expect(eff.policyVersion).toMatch(/^[0-9a-f]{16}$/);

    // simulate an entity override without persisting
    const sim = (await api("POST", "/policy/simulate", { chain, overrides: [{ node: { scopeType: "entity", scopeId: "m1" }, fields: { quality: "UHD" } }] })).json() as { fields: Record<string, unknown> };
    expect(sim.fields.quality).toBe("UHD");
    expect(((await api("POST", "/policy/effective", { chain })).json() as { fields: Record<string, unknown> }).fields.quality).toBe("B"); // unchanged

    // persist the override, then reset it back to inherited
    await api("PUT", "/policy/entity/m1", { fields: { quality: "UHD" } });
    expect(((await api("POST", "/policy/effective", { chain })).json() as { fields: Record<string, unknown> }).fields.quality).toBe("UHD");
    await api("DELETE", "/policy/entity/m1/fields/quality");
    expect(((await api("POST", "/policy/effective", { chain })).json() as { fields: Record<string, unknown> }).fields.quality).toBe("B"); // inherited again
  });

  it("simulates a descriptor through the canonical representation chain without persisting", async () => {
    await api("PUT", "/policy/domain/movie", { fields: { quality: "1080p", monitored: true } });
    await api("PUT", "/policy/entity/movie-42", { fields: { quality: "1440p" } });

    const descriptor = { domain: "movie", entityId: "movie-42", editionId: "edition-main", representationId: "rep-uhd" };
    const before = (await api("POST", "/policy/for", descriptor)).json() as { fields: Record<string, unknown>; provenance: Record<string, { scopeType: string; scopeId: string | null }> };
    expect(before.fields.quality).toBe("1440p");
    expect(before.provenance.quality).toMatchObject({ scopeType: "entity", scopeId: "movie-42" });

    const response = await api("POST", "/policy/for/simulate", {
      descriptor,
      overrides: [{ node: { scopeType: "representation", scopeId: "rep-uhd" }, fields: { quality: "2160p" } }],
    });
    expect(response.statusCode).toBe(200);
    const simulated = response.json() as { fields: Record<string, unknown>; provenance: Record<string, { scopeType: string; scopeId: string | null }>; chain: { scopeType: string; scopeId: string | null }[] };
    expect(simulated.fields.quality).toBe("2160p");
    expect(simulated.provenance.quality).toMatchObject({ scopeType: "representation", scopeId: "rep-uhd" });
    expect(simulated.chain.some((node) => node.scopeType === "domain" && node.scopeId === "movie")).toBe(true);
    expect(simulated.chain.some((node) => node.scopeType === "entity" && node.scopeId === "movie-42")).toBe(true);
    expect(simulated.chain.some((node) => node.scopeType === "representation" && node.scopeId === "rep-uhd")).toBe(true);

    const after = (await api("POST", "/policy/for", descriptor)).json() as { fields: Record<string, unknown>; provenance: Record<string, { scopeType: string; scopeId: string | null }> };
    expect(after.fields.quality).toBe("1440p");
    expect(after.provenance.quality).toMatchObject({ scopeType: "entity", scopeId: "movie-42" });
  });

  it("explains a realized representation with its canonical slot in effective and simulated responses", async () => {
    const movies = new MovieRepository(dbCtx.handle.db);
    const movieId = await movies.create({ title: "Representation Context", year: 2026 });
    const movie = await movies.get(movieId);
    const editionId = movie!.editions[0]!.id;
    const representations = new MovieRepresentationRepository(dbCtx.handle.db);
    const representationId = await representations.ensureSlot({ editionId, slotKey: "2160p" });
    const descriptor = { domain: "movie", entityId: movieId, editionId, representationId };

    const effective = (await api("POST", "/policy/for", descriptor)).json() as {
      explanationContext: { representationId: string | null; representationSlotKey: string | null; representationKind: string | null };
    };
    expect(effective.explanationContext).toEqual({
      representationId,
      representationSlotKey: "2160p",
      representationKind: "movie",
    });

    const simulated = (await api("POST", "/policy/for/simulate", {
      descriptor,
      overrides: [{ node: { scopeType: "representation", scopeId: representationId }, fields: { monitored: false } }],
    })).json() as {
      explanationContext: { representationId: string | null; representationSlotKey: string | null; representationKind: string | null };
    };
    expect(simulated.explanationContext).toEqual(effective.explanationContext);

    const opaque = (await api("POST", "/policy/for", { domain: "movie", representationId: "policy-only-representation" })).json() as {
      explanationContext: { representationId: string | null; representationSlotKey: string | null; representationKind: string | null };
    };
    expect(opaque.explanationContext).toEqual({
      representationId: "policy-only-representation",
      representationSlotKey: null,
      representationKind: null,
    });
  });

  it("detects conflicting tag policies in the inspector", async () => {
    await api("PUT", "/policy/tag/hdr", { fields: { quality: "2160p" }, priority: 10 });
    await api("PUT", "/policy/tag/small", { fields: { quality: "720p" }, priority: 1 });
    const eff = (await api("POST", "/policy/effective", { chain: [{ scopeType: "tag", scopeId: "hdr" }, { scopeType: "tag", scopeId: "small" }] })).json() as { fields: Record<string, unknown>; conflicts: { field: string }[] };
    expect(eff.fields.quality).toBe("2160p"); // higher priority wins
    expect(eff.conflicts.some((c) => c.field === "quality")).toBe(true);
  });
});

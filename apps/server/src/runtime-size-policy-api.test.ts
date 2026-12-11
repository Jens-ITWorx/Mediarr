import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { DecisionEngine } from "@mediarr/release-engine";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { ensureDefaultPolicies } from "./services/policy.js";
const tmp = mkdtempSync(path.join(tmpdir(), "mediarr-size-policy-api-"));
const dbCtx = await createSqliteTestDb();
const runtime = createRuntime(dbCtx.handle.db, { dataDir: tmp });
const app = await buildApp({
  config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" }),
  dbHandle: dbCtx.handle,
  runtime,
  webDistDir: path.join(tmp, "no-dist"),
});
let cookie: string;
beforeAll(async () => {
  await app.ready();
  await ensureDefaultPolicies(dbCtx.handle.db);
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
});
afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});
const request = (method: "POST" | "PUT" | "GET", url: string, payload?: object) =>
  app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { cookie },
    ...(payload ? { payload } : {}),
  });
it("persists explicit units, rejects mixed/invalid ranges and uses the saved policy during decisions", async () => {
  const created = await request("POST", "/policy/profiles", { name: "Runtime limits" });
  const id = created.json().id;
  const limits = {
    "WEBDL-1080p": { unit: "MiB/min", min: 10, preferred: 20, max: 30 },
    DVD: { minGb: 1, maxGb: 4 },
  };
  const save = await request("PUT", `/policy/profiles/${id}`, {
    expectedUpdatedAt: created.json().updatedAt,
    sizeLimits: limits,
  });
  expect(save.statusCode).toBe(200);
  const profile = (await request("GET", "/policy/profiles"))
    .json()
    .profiles.find((row: { id: string }) => row.id === id);
  expect(profile.sizeLimits).toEqual(limits);
  const clone = await request("POST", "/policy/profiles", {
    name: "Runtime clone",
    cloneFrom: id,
    expectedUpdatedAt: save.json().updatedAt,
  });
  expect(clone.statusCode).toBe(201);
  expect(
    (await request("GET", "/policy/profiles"))
      .json()
      .profiles.find((row: { id: string }) => row.id === clone.json().id).sizeLimits
  ).toEqual(limits);
  for (const value of [
    { unit: "MB/min", min: 1 },
    { unit: "MiB/min", minGb: 1 },
    { unit: "MiB/min", min: 40, max: 30 },
    { unit: "MiB/min", preferred: -1 },
    { minGb: 4, maxGb: 2 },
  ]) {
    expect(
      (await request("PUT", `/policy/profiles/${id}`, { sizeLimits: { "WEBDL-1080p": value } }))
        .statusCode
    ).toBe(400);
  }
  const { loadPolicyById } = await import("./services/policy.js");
  const policy = await loadPolicyById(dbCtx.handle.db, id);
  const title = "Fixture.2026.1080p.WEB-DL";
  const release = {
    key: title,
    title,
    sizeBytes: 100 * 1024 ** 2,
    infohash: null,
    bestSeeders: null,
    sources: [
      {
        indexerId: "fixture",
        indexerName: "fixture",
        title,
        guid: title,
        downloadUrl: null,
        magnetUrl: null,
        infohash: null,
        sizeBytes: 100 * 1024 ** 2,
        publishDate: null,
        seeders: null,
        leechers: null,
        categories: [2000],
        flags: [],
      },
    ],
  };
  const decision = await new DecisionEngine(dbCtx.handle.db).decide(
    [release],
    {
      resourceRef: "movie:fixture",
      domain: "movie",
      title: "Fixture",
      year: 2026,
      durationFacts: {
        movie: {
          minutes: 100,
          identityId: "fixture",
          sourceProvider: "manual",
          sourceId: null,
          fetchedAt: new Date().toISOString(),
        },
      },
    },
    policy
  );
  expect(decision.winner).toBeNull();
  expect(decision.candidates[0]!.rejections.join(" ")).toContain("below minimum 10");
  expect(decision.candidates[0]!.evidence?.sizePolicy).toMatchObject({ minutes: 100, rate: 1 });
  const labInput = {
    profileId: id,
    targetTitle: "Fixture",
    runtimeMinutes: 100,
    candidates: [
      { title: "Fixture.2026.1080p.WEB-DL", sizeBytes: 2000 * 1024 ** 2, protocol: "usenet" },
    ],
  };
  const lab = await request("POST", "/policy/release-lab", labInput);
  expect(lab.statusCode).toBe(200);
  expect(lab.json().evaluations[0].decision).toBe("ACCEPT");
  expect(lab.json().evaluations[0].candidate.evidence.sizePolicy).toMatchObject({
    minutes: 100,
    rate: 20,
  });
  expect(
    (await request("POST", "/policy/release-lab", { ...labInput, runtimeMinutes: 50 })).json()
      .evaluations[0].decision
  ).toBe("REJECT");
  expect(
    (await request("POST", "/policy/release-lab", { ...labInput, runtimeMinutes: 0 })).statusCode
  ).toBe(400);
});

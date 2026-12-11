import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { QUALITIES } from "@mediarr/release-engine";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { ensureDefaultPolicies } from "./services/policy.js";
const tmp = mkdtempSync(path.join(tmpdir(), "mediarr-quality-groups-api-"));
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
it("saves and clones quality groups, preserves omitted groups, resets explicitly, rejects stale or invalid groups", async () => {
  const created = await request("POST", "/policy/profiles", { name: "Grouped fixture" });
  const id = created.json().id;
  const groups: string[][] = QUALITIES.map((quality) => [quality]);
  groups[1] = [...groups[0]!, ...groups[1]!];
  groups.shift();
  const saved = await request("PUT", `/policy/profiles/${id}`, {
    qualityGroups: groups,
    expectedUpdatedAt: created.json().updatedAt,
  });
  expect(saved.statusCode).toBe(200);
  const get = async () =>
    (await request("GET", "/policy/profiles"))
      .json()
      .profiles.find((p: { id: string }) => p.id === id);
  expect((await get()).qualityGroups).toEqual(groups);
  expect(
    (
      await request("PUT", `/policy/profiles/${id}`, {
        qualityGroups: null,
        expectedUpdatedAt: created.json().updatedAt,
      })
    ).statusCode
  ).toBe(409);
  const omitted = await request("PUT", `/policy/profiles/${id}`, {
    minFormatScore: 19,
    expectedUpdatedAt: saved.json().updatedAt,
  });
  expect(omitted.statusCode).toBe(200);
  expect((await get()).qualityGroups).toEqual(groups);
  const clone = await request("POST", "/policy/profiles", {
    name: "Grouped clone",
    cloneFrom: id,
    expectedUpdatedAt: omitted.json().updatedAt,
  });
  expect(clone.statusCode).toBe(201);
  expect(
    (await request("GET", "/policy/profiles"))
      .json()
      .profiles.find((p: { id: string }) => p.id === clone.json().id).qualityGroups
  ).toEqual(groups);
  for (const invalid of [
    [],
    [["UNKNOWN"]],
    [...groups, [QUALITIES[0]]],
    groups.slice(1),
    [[], ...groups],
  ]) {
    expect(
      (
        await request("PUT", `/policy/profiles/${id}`, {
          qualityGroups: invalid,
          expectedUpdatedAt: omitted.json().updatedAt,
        })
      ).statusCode
    ).toBe(400);
  }
  expect((await request("PUT", `/policy/profiles/${id}`, { qualityGroups: null })).statusCode).toBe(
    400
  );
  expect(
    (
      await request("PUT", `/policy/profiles/${id}`, {
        qualityGroups: null,
        expectedUpdatedAt: omitted.json().updatedAt,
      })
    ).statusCode
  ).toBe(200);
  expect((await get()).qualityGroups).toBeNull();
});

it("refuses corrupt source grouping without creating a clone", async () => {
  const created = await request("POST", "/policy/profiles", { name: "Corrupt source fixture" });
  const { id, updatedAt } = created.json();
  for (const corrupt of ["not-json", JSON.stringify([["CAM"]])]) {
    await dbCtx.handle.db
      .updateTable("quality_profiles")
      .set({ quality_groups: corrupt })
      .where("id", "=", id)
      .execute();
    const response = await request("POST", "/policy/profiles", {
      name: "Rejected corrupt clone",
      cloneFrom: id,
      expectedUpdatedAt: updatedAt,
    });
    expect(response.statusCode).toBe(409);
    expect(response.body).toContain("repair its ranking before cloning");
    expect(
      await dbCtx.handle.db
        .selectFrom("quality_profiles")
        .select("id")
        .where("name", "=", "Rejected corrupt clone")
        .execute()
    ).toEqual([]);
  }
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import * as releaseEngine from "@mediarr/release-engine";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
const tmp = mkdtempSync(path.join(tmpdir(), "mediarr-expression-api-")),
  ctx = await createSqliteTestDb(),
  runtime = createRuntime(ctx.handle.db, { dataDir: tmp });
const app = await buildApp({
  config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" }),
  dbHandle: ctx.handle,
  runtime,
  webDistDir: path.join(tmp, "no-web"),
});
let cookie: string;
beforeAll(async () => {
  await app.ready();
  const r = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${r.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});
afterAll(async () => {
  await runtime.stop();
  await app.close();
  await ctx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});
const req = (method: "POST" | "GET", url: string, payload?: object) =>
  app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { cookie },
    ...(payload ? { payload } : {}),
  });
const legacy = { conditions: [{ type: "title", patterns: ["OLD"] }] };
const expression = {
  version: 2,
  conditions: [],
  expression: {
    op: "all",
    nodes: [
      {
        op: "any",
        nodes: [
          { op: "condition", condition: { type: "title", patterns: ["NEW"] } },
          { op: "condition", condition: { type: "title", patterns: ["ALT"] } },
        ],
      },
      { op: "not", node: { op: "condition", condition: { type: "title", patterns: ["BAD"] } } },
    ],
  },
};
it("validates nested rules, returns explanations and score delta, versions with CAS, and rolls back", async () => {
  const test = await req("POST", "/policy/formats/test", {
    spec: expression,
    previousSpec: legacy,
    formatScore: 100,
    title: "Movie.2024.NEW.1080p.WEB-DL",
  });
  expect(test.statusCode, test.body).toBe(200);
  expect(test.json().evaluation).toMatchObject({
    valid: true,
    matched: true,
    tree: { op: "all", status: "matched" },
  });
  expect(test.json().scorePreview).toEqual({ before: 0, after: 100 });
  expect(test.json().savedTests).toEqual([]);
  // ST031: saved example titles come back re-checked against the submitted spec
  const saved = await req("POST", "/policy/formats/test", {
    spec: {
      ...legacy,
      tests: [
        { title: "Movie.OLD.1080p", shouldMatch: true },
        { title: "Movie.NEW.1080p", shouldMatch: true },
      ],
    },
    title: "Movie.OLD.1080p",
  });
  expect(saved.statusCode, saved.body).toBe(200);
  expect(saved.json().savedTests).toEqual([
    { title: "Movie.OLD.1080p", expected: true, actual: true, passed: true },
    { title: "Movie.NEW.1080p", expected: true, actual: false, passed: false },
  ]);
  const rejected = await req("POST", "/policy/formats/test", {
    spec: { version: 2, conditions: [], expression: { op: "not", node: { op: "any", nodes: [] } } },
    title: "Movie",
  });
  expect(rejected.statusCode).toBe(400);
  const first = await req("POST", "/policy/formats/apply", {
    formats: [{ name: "Fixture", spec: legacy }],
    expectedVersion: 0,
  });
  expect(first.statusCode, first.body).toBe(200);
  const version = first.json().version;
  const second = await req("POST", "/policy/formats/apply", {
    formats: [{ name: "Fixture", spec: expression, mediaDomains: ["movie"] }],
    expectedVersion: version,
  });
  expect(second.statusCode, second.body).toBe(200);
  expect(
    (await req("POST", "/policy/formats/apply", { formats: [], expectedVersion: version }))
      .statusCode
  ).toBe(409);
  expect((await req("GET", "/policy/formats")).json().formats[0].spec).toEqual(expression);
  const history = await req("GET", "/policy/formats/history");
  expect(history.json().history).toHaveLength(2);
  expect((await req("POST", "/policy/formats/rollback/plan", { version })).statusCode).toBe(200);
  const rollback = await req("POST", "/policy/formats/rollback", {
    version,
    expectedVersion: second.json().version,
  });
  expect(rollback.statusCode, rollback.body).toBe(200);
  expect((await req("GET", "/policy/formats")).json().formats[0].spec).toEqual(legacy);
  expect(
    (
      await req("POST", "/policy/formats/rollback", {
        version,
        expectedVersion: second.json().version,
      })
    ).statusCode
  ).toBe(409);
});

it("returns actionable400 for invalid desired-state plan domains and duplicate names", async () => {
  const badDomain = await req("POST", "/policy/formats/plan", {
    formats: [{ name: "Bad scope", spec: legacy, mediaDomains: ["movies"] }],
  });
  expect(badDomain.statusCode).toBe(400);
  expect(badDomain.body).toContain("Invalid media domains");
  const duplicate = await req("POST", "/policy/formats/plan", {
    formats: [
      { name: "Duplicate", spec: legacy },
      { name: "Duplicate", spec: legacy },
    ],
  });
  expect(duplicate.statusCode).toBe(400);
  expect(duplicate.body).toContain("Duplicate custom format name");
});

it("retries a version mismatch during GET and fails409 after bounded repeated drift", async () => {
  const versionRead = vi.spyOn(releaseEngine, "currentFormatVersion");
  try {
    versionRead.mockResolvedValueOnce(-1);
    const retried = await req("GET", "/policy/formats");
    expect(retried.statusCode).toBe(200);
    expect(versionRead).toHaveBeenCalledTimes(2);
    versionRead.mockClear();
    versionRead.mockResolvedValue(-1);
    const conflict = await req("GET", "/policy/formats");
    expect(conflict.statusCode).toBe(409);
    expect(versionRead).toHaveBeenCalledTimes(3);
    expect(conflict.body).toContain("changed while loading");
  } finally {
    versionRead.mockRestore();
  }
});

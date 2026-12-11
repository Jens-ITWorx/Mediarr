import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  symlinkSync,
  lstatSync,
} from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { RegisteredRoot } from "@mediarr/storage";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { loadConfig } from "@mediarr/config";
import { onboardingMountSuggestions } from "./services/onboardingMountSuggestions.js";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

let directory: string;
let mount: string;
let roots: RegisteredRoot[];
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "mediarr-onboarding-mount-"));
  mount = path.join(directory, "media");
  mkdirSync(mount);
  roots = [{ id: "mount-source", kind: "import", path: mount, writable: false }];
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));
function file(relative: string) {
  const target = path.join(mount, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, "inert fixture media bytes");
  return target;
}
const scan = (extra: Partial<Parameters<typeof onboardingMountSuggestions>[0]> = {}) =>
  onboardingMountSuggestions({
    roots,
    adult: false,
    platform: "linux",
    observeFilesystem: async () => ({
      type: "xfs",
      pooled: false,
      source: "private mount source omitted",
    }),
    ...extra,
  });

it("suggests mounted media folders with real scoped counts without content reads or capability probes", async () => {
  const original = file("Films/Fixture Movie (2000)/movie.MKV");
  file("Films/Other/movie.mp4");
  file("Films/Other/poster.jpg");
  file("Films/Other/movie.nfo");
  file("TV/Season 1/Show.S01E01.mkv");
  file("TV/Season 1/Show.S01E02.mkv");
  file("Boeken/Fixture.epub");
  const before = { bytes: readFileSync(original), mtime: lstatSync(original).mtimeMs };
  const result = await scan();
  expect(result.incomplete).toBe(false);
  expect(result.suggestions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: path.join(mount, "Films"),
        suggestedDomain: "movie",
        fileCount: 2,
        countComplete: true,
        evidence: "folder-name",
        writable: false,
      }),
      expect.objectContaining({
        path: path.join(mount, "TV"),
        suggestedDomain: "series",
        fileCount: 2,
        countComplete: true,
      }),
      expect.objectContaining({
        path: path.join(mount, "Boeken"),
        suggestedDomain: "book",
        fileCount: 1,
        countComplete: true,
      }),
    ])
  );
  expect(result.suggestions).toHaveLength(3);
  expect(result.suggestions.every((row) => /^[a-f0-9]{24}$/.test(row.id))).toBe(true);
  expect(JSON.stringify(result)).not.toContain("private mount source omitted");
  expect(readFileSync(original)).toEqual(before.bytes);
  expect(lstatSync(original).mtimeMs).toBe(before.mtime);
});

it("hides private roots and descendants and refuses to follow links outside the registered mount", async () => {
  file("Films/Public.mkv");
  file("Adult/Private.mkv");
  const outside = path.join(directory, "outside");
  mkdirSync(outside);
  writeFileSync(path.join(outside, "Secret.S01E01.mkv"), "private");
  symlinkSync(outside, path.join(mount, "external-link"), "junction");
  roots.push({
    id: "library:adult",
    kind: "library",
    domain: "adult",
    path: path.join(mount, "Adult"),
    writable: true,
  });
  const result = await scan();
  expect(result.suggestions).toHaveLength(1);
  expect(result.suggestions[0]).toMatchObject({ suggestedDomain: "movie", fileCount: 1 });
  expect(JSON.stringify(result)).not.toMatch(/Private|Adult|Secret|external-link/);
  await expect(scan({ rootId: "library:adult" })).rejects.toMatchObject({ statusCode: 404 });
  await expect(scan({ rootId: outside })).rejects.toMatchObject({ statusCode: 404 });
  expect(existsSync(path.join(outside, "Secret.S01E01.mkv"))).toBe(true);
});

it("reports actual lower bounds at its budget and distinguishes an empty root from an unavailable root", async () => {
  file("one.mkv");
  file("two.mkv");
  file("three.mkv");
  roots = [{ id: "movies", kind: "library", domain: "movie", path: mount, writable: true }];
  const bounded = await scan({ budget: { entries: 2 } });
  expect(bounded.incomplete).toBe(true);
  expect(bounded.reasons).toContain("entry-limit");
  expect(bounded.suggestions[0]).toMatchObject({
    fileCount: 2,
    countComplete: false,
    suggestedDomain: "movie",
  });
  const empty = path.join(directory, "empty");
  mkdirSync(empty);
  roots = [
    { id: "empty", kind: "library", domain: "book", path: empty, writable: true },
    {
      id: "missing",
      kind: "library",
      domain: "music",
      path: path.join(directory, "missing"),
      writable: true,
    },
  ];
  const unknown = await scan({ platform: "win32" });
  expect(unknown.suggestions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        rootId: "empty",
        fileCount: 0,
        countComplete: true,
        filesystem: { status: "unsupported-platform", type: null, pooled: null },
      }),
      expect.objectContaining({
        rootId: "missing",
        fileCount: null,
        countComplete: false,
        evidence: "unavailable",
      }),
    ])
  );
});

it("keeps ambiguous media unknown and returns only registered, bounded metadata after cancellation or depth limits", async () => {
  file("Collection/voice.flac");
  const unknown = await scan();
  expect(unknown.suggestions[0]).toMatchObject({
    suggestedDomain: null,
    fileCount: 1,
    evidence: "mixed-or-unknown",
  });
  roots = [{ id: "books", kind: "library", domain: "book", path: mount, writable: true }];
  file("deep/a/b/c/d/e/hidden.epub");
  const depth = await scan();
  expect(depth.incomplete).toBe(true);
  expect(depth.reasons).toContain("depth-limit");
  const controller = new AbortController();
  controller.abort(new Error("cancelled scan"));
  await expect(scan({ signal: controller.signal })).rejects.toThrow("cancelled scan");
});

it("registers an authenticated admin read in Observe with no configuration/media mutations and rejects arbitrary paths", async () => {
  const original = file("Films/Fixture.mkv");
  const ctx = await createSqliteTestDb();
  const dataDir = path.join(directory, "app-data");
  const runtime = createRuntime(ctx.handle.db, { dataDir, masterKey: "42".repeat(32) });
  runtime.workbench.roots = () => roots;
  const app = await buildApp({
    config: loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: dataDir,
      MEDIARR_LOG_LEVEL: "error",
    }),
    dbHandle: ctx.handle,
    runtime,
  });
  try {
    await app.ready();
    const url = "/api/v1/system/onboarding/root-suggestions";
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
    await runtime.mode.setObserve(true);
    const response = await app.inject({ method: "GET", url, headers: { cookie } });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().suggestions).toEqual([
      expect.objectContaining({ suggestedDomain: "movie", fileCount: 1, countComplete: true }),
    ]);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `${url}?path=${encodeURIComponent(directory)}`,
          headers: { cookie },
        })
      ).statusCode
    ).toBe(400);
    expect(
      (await app.inject({ method: "GET", url: `${url}?rootId=forged`, headers: { cookie } }))
        .statusCode
    ).toBe(404);
    await createUser(ctx.handle.db, {
      username: "viewer",
      password: "correct-horse-viewer",
      role: "user",
    });
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "viewer", password: "correct-horse-viewer" },
    });
    const viewer = `mediarr_session=${login.cookies.find((item) => item.name === "mediarr_session")!.value}`;
    expect((await app.inject({ method: "GET", url, headers: { cookie: viewer } })).statusCode).toBe(
      403
    );
    let reads = 0;
    runtime.workbench.roots = () =>
      ++reads === 1
        ? roots
        : roots.map((root) => ({ ...root, path: path.join(directory, "changed") }));
    expect((await app.inject({ method: "GET", url, headers: { cookie } })).statusCode).toBe(409);
    for (const table of ["root_folders", "file_assets", "jobs"] as const)
      expect(await ctx.handle.db.selectFrom(table).selectAll().execute()).toEqual([]);
    expect(readFileSync(original, "utf8")).toBe("inert fixture media bytes");
  } finally {
    await app.close();
    await ctx.cleanup();
  }
});

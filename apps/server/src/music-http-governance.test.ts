import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { RateLimitError } from "@mediarr/metadata";
import { BlockedTargetError } from "@mediarr/networking";
import { createRuntime, type Runtime } from "./services/runtime.js";

const group = "11111111-1111-4111-8111-111111111111";
const release = "22222222-2222-4222-8222-222222222222";
const context = await createSqliteTestDb();
const directory = mkdtempSync(path.join(tmpdir(), "mediarr-music-http-governance-"));
const priorEndpoint = process.env.MUSICBRAINZ_ENDPOINT;
let server: Server;
let runtime: Runtime;
let mode: "ok" | "limited" | "redirect" | "retry-success" = "ok";
let seen: { at: number; path: string; userAgent: string }[] = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    const requestPath = new URL(request.url ?? "/", "http://fixture").pathname;
    seen.push({
      at: Date.now(),
      path: requestPath,
      userAgent: String(request.headers["user-agent"]),
    });
    response.setHeader("content-type", "application/json");
    if (mode === "limited" || (mode === "retry-success" && seen.length === 1)) {
      response.writeHead(503, { "retry-after": "2" }).end("{}");
      return;
    }
    if (mode === "redirect" && requestPath === "/release") {
      response.writeHead(302, { location: "/redirected" }).end("{}");
      return;
    }
    if (mode === "retry-success") {
      response.end(
        JSON.stringify({ id: group, title: "Reviewed album", "first-release-date": "2001-09" })
      );
      return;
    }
    response.end(
      JSON.stringify(
        requestPath === "/release" || requestPath === "/redirected"
          ? { releases: [{ id: release, title: "Album" }] }
          : {
              id: release,
              "release-group": { id: group },
              media: [{ position: 1, "track-count": 1, tracks: [{ position: 1, title: "First" }] }],
            }
      )
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.MUSICBRAINZ_ENDPOINT = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  runtime = createRuntime(context.handle.db, {
    dataDir: directory,
    appConfig: { allowPrivateHosts: ["127.0.0.1"] },
  });
});

afterAll(async () => {
  if (priorEndpoint === undefined) delete process.env.MUSICBRAINZ_ENDPOINT;
  else process.env.MUSICBRAINZ_ENDPOINT = priorEndpoint;
  await runtime?.stop();
  server?.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  );
  await context.cleanup();
  rmSync(directory, { recursive: true, force: true });
});

it("spaces actual local HTTP list/detail requests through the runtime governor", async () => {
  // The gap is measured where the requests arrive. The very first request of a cold client arrives
  // late on a loaded machine (lazy imports, first socket), which shortens the measured gap without
  // the governor spacing any less. A first pass warms the path; the second pass is measured.
  await runtime.musicBrainz.tracksForReleaseGroup(group, undefined, runtime.metadataGovernor);
  seen = [];
  const view = await runtime.musicBrainz.tracksForReleaseGroup(
    group,
    undefined,
    runtime.metadataGovernor
  );
  expect(view!.tracks).toHaveLength(1);
  expect(seen.map((request) => request.path)).toEqual(["/release", `/release/${release}`]);
  expect(seen[1]!.at - seen[0]!.at).toBeGreaterThanOrEqual(950);
  expect(seen.every((request) => request.userAgent.startsWith("Mediarr/"))).toBe(true);
});

it("surfaces throttling after one wire attempt instead of hidden transport retries", async () => {
  mode = "limited";
  seen = [];
  await expect(
    runtime.musicBrainz.tracksForReleaseGroup(group, undefined, runtime.metadataGovernor)
  ).rejects.toBeInstanceOf(RateLimitError);
  expect(seen).toHaveLength(1);
  expect(runtime.metadataGovernor.stats("musicbrainz").backoffMs).toBeGreaterThan(1000);
});

it("does not follow redirects as ungoverned extra wire requests", async () => {
  mode = "redirect";
  seen = [];
  await expect(
    runtime.musicBrainz.tracksForReleaseGroup(group, undefined, runtime.metadataGovernor)
  ).rejects.toThrow(/redirect/);
  expect(seen.map((request) => request.path)).toEqual(["/release"]);
});

it("retains governed resilient retries for metadata fetch without transport amplification", async () => {
  mode = "retry-success";
  seen = [];
  const result = await runtime.metadata.fetchProvider(
    "musicbrainz",
    { domain: "music", aliasValue: group },
    { priority: "foreground", fresh: true }
  );
  expect(result.fields).toMatchObject({
    title: "Reviewed album",
    year: 2001,
    firstReleaseDate: "2001-09",
  });
  expect(seen).toHaveLength(2);
  expect(seen[1]!.at - seen[0]!.at).toBeGreaterThanOrEqual(1950);
});

it("keeps private-target blocking when the runtime has no explicit allowlist", async () => {
  seen = [];
  const closed = createRuntime(context.handle.db, { dataDir: directory });
  try {
    await expect(
      closed.musicBrainz.tracksForReleaseGroup(group, undefined, closed.metadataGovernor)
    ).rejects.toBeInstanceOf(BlockedTargetError);
    expect(seen).toHaveLength(0);
  } finally {
    await closed.stop();
  }
});

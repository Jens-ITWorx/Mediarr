import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ClientConfig, ClientJob, DownloadClientAdapter } from "@mediarr/download-clients";
import { validateClientPaths } from "./services/clientPathValidation.js";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const job = (savePath: string | null, contentPath: string | null = null): ClientJob => ({
  externalId: `${savePath}:${contentPath}`,
  name: "job",
  state: "completed",
  progress: 1,
  sizeBytes: 1,
  uploadedBytes: null,
  ratio: null,
  seedingTimeSeconds: null,
  etaSeconds: null,
  category: "mediarr",
  savePath,
  contentPath,
  seeding: false,
  errorMessage: null,
});

function setup(mappings: { remotePrefix: string; localPrefix: string }[], jobs: ClientJob[]) {
  let requestedCategory: string | undefined;
  const adapter = {
    getJobs: async (_config: ClientConfig, filter?: { category?: string }) => {
      requestedCategory = filter?.category;
      return jobs;
    },
  } as unknown as DownloadClientAdapter;
  const config = {
    id: "c",
    name: "Client",
    kind: "qbittorrent",
    host: "127.0.0.1",
    port: 8080,
    useSsl: false,
    urlBase: null,
    username: null,
    password: null,
    apiKey: null,
    category: "mediarr",
    settings: { pathMappings: mappings },
  } satisfies ClientConfig;
  return { adapter, config, category: () => requestedCategory };
}

describe("download client path validation", () => {
  it("proves reported folders map to reachable local folders", async () => {
    const local = mkdtempSync(path.join(tmpdir(), "mediarr-paths-"));
    roots.push(local);
    mkdirSync(path.join(local, "movies"));
    const { adapter, config, category } = setup(
      [{ remotePrefix: "/downloads", localPrefix: local }],
      [job("/downloads/movies"), job("/downloads/movies"), job(null, "/downloads/movies/File.mkv")]
    );
    const result = await validateClientPaths(adapter, config);
    expect(category()).toBe("mediarr");
    expect(result.verdict).toBe("ok");
    expect(result.mappings).toEqual([
      { remotePrefix: "/downloads", localPrefix: local, local: "ok" },
    ]);
    expect(result.observed).toHaveLength(1);
    expect(result.observed[0]).toMatchObject({
      remotePath: "/downloads/movies",
      jobs: 3,
      check: "ok",
    });
  });

  it("flags unmapped and unreachable folders and missing mapping roots", async () => {
    const local = mkdtempSync(path.join(tmpdir(), "mediarr-paths-"));
    roots.push(local);
    const { adapter, config } = setup(
      [
        { remotePrefix: "/downloads", localPrefix: local },
        { remotePrefix: "/old", localPrefix: path.join(local, "does-not-exist") },
      ],
      [job("/downloads/never-created"), job("/elsewhere/tv")]
    );
    const result = await validateClientPaths(adapter, config);
    expect(result.verdict).toBe("problems");
    expect(result.mappings.map((m) => m.local)).toEqual(["ok", "missing"]);
    expect(Object.fromEntries(result.observed.map((o) => [o.remotePath, o.check]))).toEqual({
      "/downloads/never-created": "unreachable",
      "/elsewhere/tv": "unmapped",
    });
    expect(result.summary).toMatch(/1 mapping local folder.*2 reported folder/);
  });

  it("reads mappings exactly as the import does (whole list rejected on a blank entry)", async () => {
    const local = mkdtempSync(path.join(tmpdir(), "mediarr-paths-"));
    roots.push(local);
    mkdirSync(path.join(local, "movies"));
    const { adapter, config } = setup(
      [
        { remotePrefix: "/downloads", localPrefix: local },
        { remotePrefix: "/broken", localPrefix: "  " },
      ],
      [job("/downloads/movies")]
    );
    const result = await validateClientPaths(adapter, config);
    expect(result.mappingListRejected).toBe(true);
    expect(result.mappings).toEqual([]);
    expect(result.verdict).toBe("problems");
    expect(result.observed[0]!.check).toBe("unmapped");
  });

  it("uses a blackhole client's own output folder when it has no mappings", async () => {
    const output = mkdtempSync(path.join(tmpdir(), "mediarr-blackhole-"));
    roots.push(output);
    mkdirSync(path.join(output, "done"));
    const { adapter, config } = setup([], [job(path.join(output, "done"))]);
    const result = await validateClientPaths(adapter, {
      ...config,
      kind: "blackhole",
      settings: { outputDir: output },
    });
    expect(result.verdict).toBe("ok");
    expect(result.observed[0]!.check).toBe("ok");
  });

  it("distinguishes a complete native empty inventory from a category-filtered or partial result", async () => {
    const { adapter, config, category } = setup([], []);
    const now = new Date().toISOString();
    const options = { requireComplete: true, verifyNativeInventory: true };
    expect(await validateClientPaths(adapter, config, options)).not.toHaveProperty("completeInventory");
    expect(category()).toBe("mediarr");

    adapter.getJobs = async () => { throw new Error("a filtered read cannot prove an empty client"); };
    adapter.getJobsSnapshot = async () => ({ jobs: [], authenticated: true, complete: true, observedAt: now });
    expect(await validateClientPaths(adapter, config, options)).toMatchObject({
      verdict: "no_evidence", completeInventory: true, jobsInspected: 0,
    });

    for (const snapshot of [
      { jobs: [], authenticated: false, complete: true, observedAt: now },
      { jobs: [], authenticated: true, complete: false, observedAt: now },
      { jobs: [], authenticated: true, complete: true, observedAt: "2020-01-01T00:00:00.000Z" },
    ]) {
      adapter.getJobsSnapshot = async () => snapshot;
      expect(await validateClientPaths(adapter, config, options)).toMatchObject({ verdict: "problems" });
    }
    adapter.getJobsSnapshot = async () => { throw new Error("native request failed"); };
    await expect(validateClientPaths(adapter, config, options)).rejects.toThrow("native request failed");
  });

  it("accepts a built-in client's own writable folder without jobs, but not a missing one", async () => {
    const local = mkdtempSync(path.join(tmpdir(), "mediarr-own-"));
    roots.push(local);
    const { adapter, config } = setup([], []);
    const own = { ...config, kind: "getcomics", settings: { downloadDir: local } };
    const result = await validateClientPaths(adapter, own);
    expect(result).toMatchObject({ verdict: "ok", jobsInspected: 0, observed: [] });
    expect(result.summary).toContain(local);

    const missing = { ...own, settings: { downloadDir: path.join(local, "gone") } };
    expect(await validateClientPaths(adapter, missing)).toMatchObject({ verdict: "problems" });
    // An extra mapping means a remote side exists after all, so it still needs job evidence.
    const mapped = { ...own, settings: { downloadDir: local, pathMappings: [{ remotePrefix: "/r", localPrefix: local }] } };
    expect(await validateClientPaths(adapter, mapped)).toMatchObject({ verdict: "no_evidence" });
    // Other kinds keep needing evidence.
    expect(await validateClientPaths(adapter, { ...config, settings: { downloadDir: local } })).toMatchObject({ verdict: "no_evidence" });
  });

  it("reports no evidence rather than success when the client has no jobs", async () => {
    const { adapter, config } = setup([], []);
    const result = await validateClientPaths(adapter, config);
    expect(result).toMatchObject({ verdict: "no_evidence", jobsInspected: 0, observed: [] });
    expect(result.summary).toMatch(/No path mapping is configured/);
  });
});

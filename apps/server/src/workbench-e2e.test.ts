import {
  existsSync,
  linkSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { sql } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { ComicRepository } from "@mediarr/comics";
import { CreatorRepository } from "@mediarr/creator";
import {
  BookRepository,
  IdentityRepository,
  MovieRepository,
  MusicRepository,
} from "@mediarr/domain";
import { PodcastRepository } from "@mediarr/podcasts";
import { OwnershipGraph, quickHash, statIdentity, type FfprobeRunner } from "@mediarr/storage";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { UnregisteredMediaBindingService } from "./services/unregistered-media-binding.js";

/**
 * M30 workbench E2E: discover inside a REGISTERED root → analyze cross-domain candidates → persist a
 * reviewed plan → execute that plan by id (journaled, per-item). Also proves the two guarantees that
 * make the workbench safe: no path outside a registered root is reachable, and execution replays only
 * the reviewed plan.
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
const probeMap = new Map<string, string>();
const ffprobe: FfprobeRunner = async (p) => {
  const j = probeMap.get(path.basename(p));
  if (!j) throw new Error("not media");
  return j;
};

async function api(method: string, url: string, body?: unknown) {
  return app.inject({
    method: method as "GET",
    url: `/api/v1${url}`,
    headers: { cookie },
    ...(body ? { payload: body as object } : {}),
  });
}
async function waitJob(jobId: string): Promise<string> {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const row = await dbCtx.handle.db
      .selectFrom("jobs")
      .select(["status"])
      .where("id", "=", jobId)
      .executeTakeFirst();
    if (row && (row.status === "succeeded" || row.status === "failed")) return row.status;
    await new Promise((r) => setTimeout(r, 40));
  }
  return "timeout";
}

const incoming = () => path.join(tmp, "incoming");

async function replaceIntegrityReport(unknownFiles: string[]): Promise<void> {
  const now = new Date().toISOString();
  await dbCtx.handle.db
    .insertInto("app_settings")
    .values({
      key: "integrity.lastReport",
      value: JSON.stringify({ scannedAt: now, unknownFiles }),
      updated_at: now,
    })
    .onConflict((conflict) =>
      conflict.column("key").doUpdateSet({
        value: JSON.stringify({ scannedAt: now, unknownFiles }),
        updated_at: now,
      })
    )
    .execute();
}

function movieLibraryRoot(): string {
  return libraryRoot("movie");
}

function libraryRoot(domain: string): string {
  return runtime.workbench
    .roots()
    .find((root) => root.kind === "library" && root.domain === domain)!.path;
}

function writeEpub(filePath: string, author: string, title: string, declaredCover = false): void {
  const zip = new AdmZip();
  zip.addFile("mimetype", Buffer.from("application/epub+zip"));
  zip.addFile(
    "META-INF/container.xml",
    Buffer.from(
      `<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
    )
  );
  zip.addFile(
    "OEBPS/content.opf",
    Buffer.from(
      `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${title}</dc:title><dc:creator>${author}</dc:creator><dc:language>en</dc:language></metadata>${declaredCover ? '<manifest><item id="cover" href="images/cover.jpg" media-type="image/jpeg" properties="cover-image"/></manifest>' : ""}</package>`
    )
  );
  if (declaredCover) {
    zip.addFile("OEBPS/images/cover.jpg", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
  }
  zip.writeZip(filePath);
}

// Missing-path fixtures retain their old physical object outside registered roots.
// Otherwise Linux may recycle a deleted inode for a later unrelated candidate while
// its historical ownership claim correctly remains in this shared test database.
function retireMissingFixture(filePath: string): void {
  const retired = path.join(tmp, "retained-missing-objects");
  mkdirSync(retired, { recursive: true });
  const before = statSync(filePath, { bigint: true });
  const heldPath = path.join(retired, randomUUID());
  renameSync(filePath, heldPath);
  const held = statSync(heldPath, { bigint: true });
  expect([held.dev, held.ino]).toEqual([before.dev, before.ino]);
  expect(existsSync(filePath)).toBe(false);
}

async function insertTestFileAsset(input: {
  id: string;
  filePath: string;
  missingSince: string | null;
  deviceId?: string;
  inode?: string;
  sizeBytes?: number;
  mtime?: string;
  linkCount?: number;
}): Promise<void> {
  const now = new Date().toISOString();
  await dbCtx.handle.db
    .insertInto("file_assets")
    .values({
      id: input.id,
      path: input.filePath,
      size_bytes: input.sizeBytes ?? 1,
      mtime: input.mtime ?? now,
      media_info: null,
      discovered_at: now,
      verified_at: now,
      missing_since: input.missingSince,
      created_at: now,
      updated_at: now,
      device_id: input.deviceId ?? `test-device-${input.id}`,
      inode: input.inode ?? `test-inode-${input.id}`,
      link_count: input.linkCount ?? 1,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
    })
    .execute();
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-wb-e2e-"));
  mkdirSync(path.join(tmp, "incoming"), { recursive: true });
  writeFileSync(
    path.join(tmp, "incoming", "Dune.2021.2160p.BluRay.mkv"),
    Buffer.from("movie-bytes")
  );
  writeFileSync(path.join(tmp, "incoming", "The Sandman 001.cbz"), Buffer.from("comic-bytes"));
  writeEpub(
    path.join(tmp, "incoming", "Ursula K Le Guin - A Wizard of Earthsea.epub"),
    "Ursula K Le Guin",
    "A Wizard of Earthsea"
  );
  writeFileSync(
    path.join(tmp, "incoming", "Ursula K Le Guin - A Wizard of Earthsea.pdf"),
    Buffer.from("%PDF-1.7\nfixture\n%%EOF")
  );
  probeMap.set(
    "Dune.2021.2160p.BluRay.mkv",
    JSON.stringify({
      format: { format_name: "matroska", duration: "9000" },
      streams: [
        { codec_type: "video", codec_name: "hevc", height: 2160 },
        { codec_type: "audio", codec_name: "eac3" },
      ],
    })
  );

  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, {
    pollMs: 25,
    dataDir: tmp,
    appConfig: { allowPrivateHosts: [] },
    ffprobeRunner: ffprobe,
    // the completed-download area is registered read-only; everything else stays invisible
    importRoots: [path.join(tmp, "incoming")],
  });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  await runtime.start();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("workbench: registered roots bound everything the operator can reach", () => {
  it("browses only the selected registered mount through authenticated API", async () => {
    const root = runtime.workbench.roots().find((item) => item.path === incoming())!;
    const url = `/workbench/browse?rootId=${encodeURIComponent(root.id)}`;
    const denied = await app.inject({ method: "GET", url: `/api/v1${url}` });
    expect(denied.statusCode).toBe(401);
    const result = await api("GET", url);
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json().parent).toBeNull();
    expect(result.json().entries).toHaveLength(4);
    expect(result.json().entries.every((entry: { directory: boolean }) => !entry.directory)).toBe(
      true
    );
  });

  it("requires review when file evidence conflicts with the selected media category", async () => {
    const res = await api("POST", "/workbench/scan", {
      files: [path.join(incoming(), "Ursula K Le Guin - A Wizard of Earthsea.epub")],
      domain: "music",
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().candidates[0]).toMatchObject({
      status: "review",
      match: null,
      destinationPreview: null,
    });
    expect(res.json().candidates[0].reason).toContain("selected music");
  });

  it("publishes the registered roots and nothing else", async () => {
    const res = await api("GET", "/workbench/roots");
    expect(res.statusCode).toBe(200);
    const roots = res.json().roots as { id: string; kind: string; writable: boolean }[];
    expect(roots.some((r) => r.kind === "downloads")).toBe(true);
    expect(roots.some((r) => r.kind === "library" && r.writable)).toBe(true);
    // evidence roots are never import targets
    expect(roots.find((r) => r.kind === "unpack-staging")!.writable).toBe(false);
  });

  it("discovers inside a registered root", async () => {
    const res = await api("GET", `/workbench/discover?path=${encodeURIComponent(incoming())}`);
    expect(res.statusCode).toBe(200);
    const page = res.json() as { files: { relativePath: string }[] };
    expect(page.files.map((f) => f.relativePath).sort()).toEqual([
      "Dune.2021.2160p.BluRay.mkv",
      "The Sandman 001.cbz",
      "Ursula K Le Guin - A Wizard of Earthsea.epub",
      "Ursula K Le Guin - A Wizard of Earthsea.pdf",
    ]);
  });

  it("signs listing cursors with the persisted key and maps a forged one to a rescan", async () => {
    const first = await api(
      "GET",
      `/workbench/discover?path=${encodeURIComponent(incoming())}&limit=1`
    );
    expect(first.statusCode).toBe(200);
    const cursor = (first.json() as { cursor: string | null }).cursor;
    expect(cursor).toMatch(/^[\w-]+\.[\w-]+$/);
    const resumed = await api(
      "GET",
      `/workbench/discover?path=${encodeURIComponent(incoming())}&limit=1&cursor=${encodeURIComponent(cursor!)}`
    );
    expect(resumed.statusCode).toBe(200);
    const forged = Buffer.from(
      JSON.stringify({ stack: [{ dir: tmpdir(), depth: 0 }], offset: 0 })
    ).toString("base64url");
    const refused = await api(
      "GET",
      `/workbench/discover?path=${encodeURIComponent(incoming())}&cursor=${forged}.AAAA`
    );
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ details: { reason: "CURSOR_INVALID" } });
  });

  it("REFUSES to discover an arbitrary host path", async () => {
    const res = await api("GET", `/workbench/discover?path=${encodeURIComponent(tmpdir())}`);
    expect(res.statusCode).toBe(400);
    expect(res.json().message ?? res.json().error).toMatch(/ROOT_NOT_REGISTERED/);
  });

  it("REFUSES to analyze a file outside every registered root", async () => {
    const outside = mkdtempSync(path.join(tmpdir(), "mediarr-wb-outside-"));
    writeFileSync(path.join(outside, "x.mkv"), "x");
    const res = await api("POST", "/workbench/scan", { files: [path.join(outside, "x.mkv")] });
    expect(res.statusCode).toBe(400);
    rmSync(outside, { recursive: true, force: true });
  });
});

describe("workbench: Restore/Rebuild readiness preflight", () => {
  it("is admin-only and returns bounded, path-redacted readiness categories", async () => {
    const denied = await app.inject({
      method: "GET",
      url: "/api/v1/workbench/restore-rebuild/preflight",
    });
    expect(denied.statusCode).toBe(401);

    const result = await api("GET", "/workbench/restore-rebuild/preflight");
    expect(result.statusCode, result.body).toBe(200);
    const body = result.json();
    expect(body).toMatchObject({
      roots: expect.any(Array),
      categories: {
        actionableExistingBinding: expect.objectContaining({
          count: expect.any(Number),
          evaluation: {
            sourceAssets: expect.any(Number),
            evaluatedAssets: expect.any(Number),
            limit: 5000,
            truncated: expect.any(Boolean),
          },
        }),
        reviewOnlyUnregistered: expect.objectContaining({
          count: expect.any(Number),
          evaluation: {
            observedUniquePaths: expect.any(Number),
            evaluatedCandidates: expect.any(Number),
            limit: 500,
            truncated: expect.any(Boolean),
          },
        }),
        unsupportedOrUnavailableRoots: expect.objectContaining({
          count: expect.any(Number),
          unavailableRoots: expect.any(Number),
          unsupportedRoots: expect.any(Number),
        }),
      },
      handoffs: {
        repairs: "/workbench#workbench-repairs",
        unregisteredMedia: "/workbench#workbench-unregistered-media",
        integrity: "/studio#studio-integrity",
      },
    });
    expect(
      body.roots.every((root: Record<string, unknown>) =>
        Object.keys(root).every((key) => ["id", "domain", "status"].includes(key))
      )
    ).toBe(true);
    const serialized = JSON.stringify(body);
    for (const root of runtime.workbench.roots()) expect(serialized).not.toContain(root.path);
    expect(
      body.roots.filter((root: { domain: string | null }) => root.domain === "series")
    ).toHaveLength(1);
    expect(body.roots.some((root: { domain: string | null }) => root.domain === "episode")).toBe(
      false
    );
    expect(body.categories.unsupportedOrUnavailableRoots.count).toBe(
      body.categories.unsupportedOrUnavailableRoots.unavailableRoots +
        body.categories.unsupportedOrUnavailableRoots.unsupportedRoots
    );
  });

  it("excludes stale Integrity evidence from review-only media and leaves state unchanged", async () => {
    const stalePath = path.join(tmp, "missing-after-integrity.mkv");
    const mediaPath = path.join(movieLibraryRoot(), "preflight-read-only.mkv");
    const mediaBytes = Buffer.from("preflight-media-bytes");
    mkdirSync(movieLibraryRoot(), { recursive: true });
    writeFileSync(mediaPath, mediaBytes);
    await replaceIntegrityReport([mediaPath, stalePath]);
    const baseline = (await api("GET", "/workbench/restore-rebuild/preflight")).json();
    const unavailableRootCount = baseline.categories.unsupportedOrUnavailableRoots.count;
    const beforeSettings = await dbCtx.handle.db
      .selectFrom("app_settings")
      .selectAll()
      .orderBy("key")
      .execute();
    const beforeAssets = await dbCtx.handle.db
      .selectFrom("file_assets")
      .selectAll()
      .orderBy("id")
      .execute();
    const beforeClaims = await dbCtx.handle.db
      .selectFrom("ownership_claims")
      .selectAll()
      .orderBy("id")
      .execute();
    const beforeIdentities = await dbCtx.handle.db
      .selectFrom("media_identities")
      .selectAll()
      .orderBy("id")
      .execute();
    const beforePlans = await dbCtx.handle.db
      .selectFrom("workbench_plans")
      .selectAll()
      .orderBy("id")
      .execute();
    const beforeJobs = await dbCtx.handle.db.selectFrom("jobs").selectAll().orderBy("id").execute();
    const beforeEvents = await dbCtx.handle.db
      .selectFrom("events")
      .selectAll()
      .orderBy("id")
      .execute();
    const beforeOperations = await dbCtx.handle.db
      .selectFrom("file_operations")
      .selectAll()
      .orderBy("id")
      .execute();
    const beforeFile = { bytes: readFileSync(mediaPath), mtimeMs: statSync(mediaPath).mtimeMs };

    try {
      const result = await api("GET", "/workbench/restore-rebuild/preflight");
      expect(result.statusCode, result.body).toBe(200);
      const body = result.json();
      expect(body.categories.reviewOnlyUnregistered.count).toBe(1);
      expect(body.categories.reviewOnlyUnregistered.stale).toBe(1);
      expect(body.categories.unsupportedOrUnavailableRoots.count).toBe(unavailableRootCount);
      expect(body.categories.unsupportedOrUnavailableRoots).not.toHaveProperty("staleEvidence");
      const serialized = JSON.stringify(body);
      for (const root of runtime.workbench.roots()) expect(serialized).not.toContain(root.path);
      expect(serialized).not.toContain(mediaPath);
      expect(serialized).not.toContain(stalePath);

      await expect(
        dbCtx.handle.db.selectFrom("app_settings").selectAll().orderBy("key").execute()
      ).resolves.toEqual(beforeSettings);
      await expect(
        dbCtx.handle.db.selectFrom("file_assets").selectAll().orderBy("id").execute()
      ).resolves.toEqual(beforeAssets);
      await expect(
        dbCtx.handle.db.selectFrom("ownership_claims").selectAll().orderBy("id").execute()
      ).resolves.toEqual(beforeClaims);
      await expect(
        dbCtx.handle.db.selectFrom("media_identities").selectAll().orderBy("id").execute()
      ).resolves.toEqual(beforeIdentities);
      await expect(
        dbCtx.handle.db.selectFrom("workbench_plans").selectAll().orderBy("id").execute()
      ).resolves.toEqual(beforePlans);
      await expect(
        dbCtx.handle.db.selectFrom("jobs").selectAll().orderBy("id").execute()
      ).resolves.toEqual(beforeJobs);
      await expect(
        dbCtx.handle.db.selectFrom("events").selectAll().orderBy("id").execute()
      ).resolves.toEqual(beforeEvents);
      await expect(
        dbCtx.handle.db.selectFrom("file_operations").selectAll().orderBy("id").execute()
      ).resolves.toEqual(beforeOperations);
      expect(readFileSync(mediaPath)).toEqual(beforeFile.bytes);
      expect(statSync(mediaPath).mtimeMs).toBe(beforeFile.mtimeMs);
    } finally {
      rmSync(mediaPath, { force: true });
    }
  });

  it("classifies unsupported roots without probing them and deduplicates the series alias", async () => {
    const roots = runtime.workbench.roots();
    const unsupported = {
      id: "library:photo",
      kind: "library" as const,
      domain: "photo",
      path: path.join(tmp, "media", "photos"),
      writable: true,
    };
    const initial = await api("GET", "/workbench/restore-rebuild/preflight");
    expect(initial.statusCode, initial.body).toBe(200);
    const before = initial.json();
    roots.push(unsupported);
    try {
      const result = await api("GET", "/workbench/restore-rebuild/preflight");
      expect(result.statusCode, result.body).toBe(200);
      const body = result.json();
      expect(body.roots).toContainEqual({
        id: "library:photo",
        domain: "photo",
        status: "unsupported",
      });
      // Other registered unsupported domains (for example fileless Games) are independent.
      // Adding this Photo root must neither reclassify nor duplicate any existing root.
      expect(body.roots.filter((root: { id: string }) => root.id !== unsupported.id)).toEqual(before.roots);
      expect(body.categories.unsupportedOrUnavailableRoots.unsupportedRoots).toBe(
        before.categories.unsupportedOrUnavailableRoots.unsupportedRoots + 1
      );
      expect(
        body.roots.filter((root: { domain: string }) => root.domain === "series")
      ).toHaveLength(1);
      expect(body.roots.some((root: { domain: string }) => root.domain === "episode")).toBe(false);
    } finally {
      roots.splice(roots.indexOf(unsupported), 1);
    }
  });

  it("reports Integrity truncation at the 500-candidate boundary", async () => {
    await replaceIntegrityReport(
      Array.from({ length: 501 }, (_, index) => path.join(tmp, `missing-preflight-${index}.mkv`))
    );
    const result = await api("GET", "/workbench/restore-rebuild/preflight");
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json().categories.reviewOnlyUnregistered.evaluation).toEqual({
      observedUniquePaths: 501,
      evaluatedCandidates: 500,
      limit: 500,
      truncated: true,
    });
  });

  it("reports repair truncation at the 5,000-asset boundary", async () => {
    const now = new Date().toISOString();
    const prefix = `preflight-bound-${randomUUID()}-`;
    const rows = Array.from({ length: 5001 }, (_, index) => ({
      id: `${prefix}${index}`,
      path: path.join(tmp, "bounded-assets", `${index}.mkv`),
      size_bytes: 1,
      mtime: null,
      media_info: null,
      discovered_at: now,
      verified_at: null,
      missing_since: null,
      created_at: now,
      updated_at: now,
      device_id: null,
      inode: null,
      link_count: null,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
    }));
    for (let offset = 0; offset < rows.length; offset += 50) {
      await dbCtx.handle.db
        .insertInto("file_assets")
        .values(rows.slice(offset, offset + 50))
        .execute();
    }
    const candidates = vi.spyOn(runtime.workbench, "repairCandidates").mockResolvedValue([]);
    try {
      const sourceAssets = Number(
        (
          await dbCtx.handle.db
            .selectFrom("file_assets")
            .select(({ fn }) => fn.countAll<number>().as("count"))
            .executeTakeFirstOrThrow()
        ).count
      );
      const result = await api("GET", "/workbench/restore-rebuild/preflight");
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json().categories.actionableExistingBinding.evaluation).toEqual({
        sourceAssets,
        evaluatedAssets: 5000,
        limit: 5000,
        truncated: true,
      });
    } finally {
      candidates.mockRestore();
      await dbCtx.handle.db.deleteFrom("file_assets").where("id", "like", `${prefix}%`).execute();
    }
  });
});

describe("workbench: discover → analyze → reviewed plan → execute by id", () => {
  it("has no legacy client-defined execute route or job handler", async () => {
    expect(runtime.engine.hasHandler("workbench.execute")).toBe(false);
    expect(runtime.engine.hasHandler("workbench.executePlan")).toBe(true);

    const legacy = await api("POST", "/workbench/execute", {
      mappings: [
        {
          filePath: path.join(incoming(), "Dune.2021.2160p.BluRay.mkv"),
          domain: "movie",
          targetPath: path.join(tmp, "media", "movies", "Dune", "Dune.mkv"),
          strategy: "copy",
          sizeBytes: 11,
          preserveSource: true,
        },
      ],
      planHash: "client-proposed-effects-must-never-execute",
    });
    expect(legacy.statusCode).toBe(404);
  });

  it("turns EPUB/PDF into Books targets and freezes their format in the reviewed plan", async () => {
    const names = [
      "Ursula K Le Guin - A Wizard of Earthsea.epub",
      "Ursula K Le Guin - A Wizard of Earthsea.pdf",
    ];
    const scan = await api("POST", "/workbench/scan", {
      files: names.map((name) => path.join(incoming(), name)),
    });
    expect(scan.statusCode, scan.body).toBe(200);
    const candidates = scan.json().candidates as {
      filePath: string;
      match: { domain: string } | null;
      destinationPreview: string | null;
      importStrategy: "hardlink" | "copy" | "move";
      sizeBytes: number;
      representationTarget: string | null;
      identityRevision: string;
    }[];
    expect(candidates.map((candidate) => candidate.match?.domain)).toEqual(["book", "book"]);
    expect(candidates.map((candidate) => candidate.representationTarget)).toEqual([
      "book:epub",
      "book:pdf",
    ]);
    expect(
      candidates.every((candidate) =>
        /^book-naming:v1:[a-f0-9]{64}$/.test(candidate.identityRevision)
      )
    ).toBe(true);

    const created = await api("POST", "/workbench/plans", {
      origin: "manual",
      items: candidates.map((candidate) => ({
        filePath: candidate.filePath,
        domain: "book",
        targetPath: candidate.destinationPreview,
        strategy: candidate.importStrategy,
        sizeBytes: candidate.sizeBytes,
        preserveSource: false,
        ownershipExpectation: "unknown:0",
        representationTarget: candidate.representationTarget,
        identityRevision: candidate.identityRevision,
      })),
    });
    expect(created.statusCode, created.body).toBe(201);
    const plan = created.json() as {
      planHash: string;
      items: { targetPath: string; representationTarget: string | null }[];
    };
    expect(plan.planHash).toHaveLength(64);
    expect(plan.items.map((item) => item.representationTarget)).toEqual(["book:epub", "book:pdf"]);
    expect(plan.items.every((item) => item.targetPath.includes("A Wizard of Earthsea"))).toBe(true);
  });

  it("executes reviewed Books items through canonical identification and graph attachment", async () => {
    const epub = path.join(incoming(), "Octavia E Butler - Kindred.epub");
    const pdf = path.join(incoming(), "N K Jemisin - The Fifth Season.pdf");
    writeEpub(epub, "Octavia E Butler", "Kindred", true);
    writeFileSync(pdf, Buffer.from("%PDF-1.7\nfixture\n%%EOF"));

    const scan = await api("POST", "/workbench/scan", { files: [epub, pdf] });
    expect(scan.statusCode, scan.body).toBe(200);
    const candidates = scan.json().candidates as {
      filePath: string;
      match: { domain: string };
      destinationPreview: string;
      importStrategy: "hardlink" | "copy" | "move";
      sizeBytes: number;
      representationTarget: string;
      identityRevision: string;
    }[];
    const created = await api("POST", "/workbench/plans", {
      origin: "manual",
      items: candidates.map((candidate) => ({
        filePath: candidate.filePath,
        domain: candidate.match.domain,
        targetPath: candidate.destinationPreview,
        strategy: candidate.importStrategy,
        sizeBytes: candidate.sizeBytes,
        preserveSource: false,
        ownershipExpectation: "unknown:0",
        representationTarget: candidate.representationTarget,
        identityRevision: candidate.identityRevision,
      })),
    });
    expect(created.statusCode, created.body).toBe(201);
    const plan = created.json() as { id: string; items: { targetPath: string }[] };

    const execute = await api("POST", `/workbench/plans/${plan.id}/execute`);
    expect(execute.statusCode, execute.body).toBe(202);
    expect(await waitJob(execute.json().jobId as string)).toBe("succeeded");

    const stored = (await api("GET", `/workbench/plans/${plan.id}`)).json() as {
      status: string;
      items: { status: string; reason: string | null }[];
    };
    expect(stored.status).toBe("executed");
    expect(stored.items.map((item) => item.status)).toEqual(["imported", "imported"]);
    expect(plan.items.every((item) => existsSync(item.targetPath))).toBe(true);
    const importedEpub = plan.items.find((item) => item.targetPath.endsWith(".epub"))!;
    // A cover is a separate filesystem effect and was not part of this reviewed Workbench plan.
    expect(existsSync(path.join(path.dirname(importedEpub.targetPath), "cover.jpg"))).toBe(false);

    const formats = await dbCtx.handle.db
      .selectFrom("edition_format_assets")
      .select("format")
      .where("format", "in", ["epub", "pdf"])
      .execute();
    expect(formats.map((row) => row.format).sort()).toEqual(["epub", "pdf"]);
    expect(await dbCtx.handle.db.selectFrom("authors").selectAll().execute()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "Octavia E Butler" }),
        expect.objectContaining({ name: "N K Jemisin" }),
      ])
    );
  });

  it("fails closed on corrupt or mislabeled Books items before any file effect", async () => {
    const corrupt = path.join(incoming(), "Broken Author - Broken Book.epub");
    const mislabeled = path.join(incoming(), "Wrong Format - PDF Inside.epub");
    writeFileSync(corrupt, Buffer.from("not-an-ebook"));
    writeFileSync(mislabeled, Buffer.from("%PDF-1.7\nactually a pdf\n%%EOF"));
    const beforePlans = await dbCtx.handle.db.selectFrom("workbench_plans").selectAll().execute();
    const beforeJobs = await dbCtx.handle.db.selectFrom("jobs").selectAll().execute();
    const beforeJournal = await dbCtx.handle.db.selectFrom("file_operations").selectAll().execute();

    const scan = await api("POST", "/workbench/scan", { files: [corrupt, mislabeled] });
    const candidates = scan.json().candidates as {
      filePath: string;
      match: { domain: string };
      destinationPreview: string | null;
      status: string;
      importStrategy: "hardlink" | "copy" | "move";
      sizeBytes: number;
      representationTarget: string;
      identityRevision: string;
    }[];
    expect(candidates).toHaveLength(2);
    expect(
      candidates.every(
        (candidate) => candidate.status === "review" && candidate.destinationPreview === null
      )
    ).toBe(true);
    // Materialization now reidentifies actual content before persisting any reviewed plan.
    for (const selected of [...candidates.map((candidate) => [candidate]), candidates]) {
      const created = await api("POST", "/workbench/plans", {
        origin: "manual",
        items: selected.map((candidate) => ({
          filePath: candidate.filePath,
          domain: candidate.match.domain,
          targetPath: path.join(
            libraryRoot("book"),
            `rejected-${path.basename(candidate.filePath)}`
          ),
          strategy: candidate.importStrategy,
          sizeBytes: candidate.sizeBytes,
          preserveSource: false,
          ownershipExpectation: "unknown:0",
          representationTarget: candidate.representationTarget,
          identityRevision: candidate.identityRevision,
        })),
      });
      expect(created.statusCode, created.body).toBe(409);
      expect(created.json().message).toBe("Book content requires review before naming.");
      expect(await dbCtx.handle.db.selectFrom("workbench_plans").selectAll().execute()).toEqual(
        beforePlans
      );
      expect(await dbCtx.handle.db.selectFrom("jobs").selectAll().execute()).toEqual(beforeJobs);
      expect(await dbCtx.handle.db.selectFrom("file_operations").selectAll().execute()).toEqual(
        beforeJournal
      );
      expect(readFileSync(corrupt)).toEqual(Buffer.from("not-an-ebook"));
      expect(readFileSync(mislabeled)).toEqual(Buffer.from("%PDF-1.7\nactually a pdf\n%%EOF"));
      expect(
        candidates.every(
          (candidate) =>
            !existsSync(
              path.join(libraryRoot("book"), `rejected-${path.basename(candidate.filePath)}`)
            )
        )
      ).toBe(true);
    }
  });

  it("analyzes candidates, persists a reviewed plan and executes exactly it", async () => {
    const scan = await api("POST", "/workbench/scan", {
      files: [
        path.join(incoming(), "Dune.2021.2160p.BluRay.mkv"),
        path.join(incoming(), "The Sandman 001.cbz"),
      ],
    });
    expect(scan.statusCode).toBe(200);
    const body = scan.json() as {
      candidates: {
        fileName: string;
        match: { domain: string } | null;
        status: string;
        destinationPreview: string | null;
        importStrategy: string;
        sizeBytes: number;
      }[];
      summary: { matched: number };
    };
    const movie = body.candidates.find((c) => c.fileName.startsWith("Dune"))!;
    const comic = body.candidates.find((c) => c.fileName.endsWith(".cbz"))!;
    expect(movie.match!.domain).toBe("movie");
    expect(comic.match!.domain).toBe("comic");
    expect(body.summary.matched).toBe(2);

    const items = [movie, comic].map((c) => ({
      filePath: path.join(incoming(), c.fileName),
      domain: c.match!.domain,
      targetPath: c.destinationPreview!,
      strategy: c.importStrategy,
      sizeBytes: c.sizeBytes,
      preserveSource: false,
      ownershipExpectation: "unknown:0",
    }));

    // persist the REVIEWED plan — the server captures the evidence, the client does not supply it
    const created = await api("POST", "/workbench/plans", { items, origin: "manual" });
    expect(created.statusCode).toBe(201);
    const plan = created.json() as {
      id: string;
      planHash: string;
      operationCount: number;
      items: { sourceInode: string; sourceDeviceId: string; strategy: string }[];
    };
    expect(plan.items).toHaveLength(2);
    expect(plan.items[0]!.sourceInode).toBeTruthy();
    expect(plan.planHash).toHaveLength(64);

    // execute by id only — the request carries no effects
    const exec = await api("POST", `/workbench/plans/${plan.id}/execute`);
    expect(exec.statusCode).toBe(202);
    expect(await waitJob(exec.json().jobId)).toBe("succeeded");

    for (const item of items) expect(existsSync(item.targetPath)).toBe(true);
    const assets = await dbCtx.handle.db.selectFrom("file_assets").selectAll().execute();
    expect(assets.length).toBeGreaterThanOrEqual(2);

    const after = (await api("GET", `/workbench/plans/${plan.id}`)).json() as { status: string };
    expect(after.status).toBe("executed");

    // and it cannot be executed a second time
    expect((await api("POST", `/workbench/plans/${plan.id}/execute`)).statusCode).toBe(409);
  });

  it("accepts a bodyless POST that declares a JSON content-type (browser fetch shape)", async () => {
    // A browser sending `content-type: application/json` with no body is rejected by Fastify before
    // the handler runs (FST_ERR_CTP_EMPTY_JSON_BODY). `app.inject` omits the header by default, so
    // this shape has to be asserted explicitly or the bodyless verify/execute routes look fine in
    // tests and fail in the real UI.
    writeFileSync(path.join(incoming(), "Bodyless.2021.1080p.mkv"), Buffer.from("bodyless"));
    const created = await api("POST", "/workbench/plans", {
      items: [
        {
          filePath: path.join(incoming(), "Bodyless.2021.1080p.mkv"),
          domain: "movie",
          targetPath: path.join(tmp, "media", "movies", "Bodyless (2021)", "Bodyless.mkv"),
          strategy: "copy",
          sizeBytes: 8,
          preserveSource: true,
          ownershipExpectation: "unknown:0",
        },
      ],
    });
    const planId = created.json().id as string;

    const verified = await app.inject({
      method: "POST",
      url: `/api/v1/workbench/plans/${planId}/verify`,
      headers: { cookie, "content-type": "application/json" },
    });
    expect(verified.statusCode, verified.body).toBe(200);
    expect(verified.json().stale).toBe(false);
  });

  it("refuses to plan into a path outside a WRITABLE root", async () => {
    const res = await api("POST", "/workbench/plans", {
      items: [
        {
          filePath: path.join(incoming(), "The Sandman 001.cbz"),
          domain: "comic",
          // the downloads root is read-only — it is never a legal import target
          targetPath: path.join(incoming(), "nope.cbz"),
          strategy: "move",
          sizeBytes: 1,
          preserveSource: false,
        },
      ],
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().message ?? res.json().error).toMatch(/ROOT_UNAVAILABLE/);
  });

  it("marks a plan stale and refuses execution when the source changed after review", async () => {
    writeFileSync(path.join(incoming(), "Stale.2020.1080p.mkv"), Buffer.from("stale-bytes"));
    const created = await api("POST", "/workbench/plans", {
      items: [
        {
          filePath: path.join(incoming(), "Stale.2020.1080p.mkv"),
          domain: "movie",
          targetPath: path.join(tmp, "media", "movies", "Stale (2020)", "Stale.mkv"),
          strategy: "copy",
          sizeBytes: 11,
          preserveSource: true,
          ownershipExpectation: "unknown:0",
        },
      ],
    });
    const planId = created.json().id as string;

    // the payload changes after the operator reviewed it
    writeFileSync(
      path.join(incoming(), "Stale.2020.1080p.mkv"),
      Buffer.from("different-bytes-now")
    );

    const verify = await api("POST", `/workbench/plans/${planId}/verify`);
    expect(verify.statusCode).toBe(200);
    expect(verify.json().stale).toBe(true);
    expect((verify.json().conflicts as { code: string }[]).map((c) => c.code)).toContain(
      "SOURCE_CHANGED"
    );

    // a stale plan is refused up front, never executed
    expect((await api("POST", `/workbench/plans/${planId}/execute`)).statusCode).toBe(409);
    expect(existsSync(path.join(tmp, "media", "movies", "Stale (2020)", "Stale.mkv"))).toBe(false);
  });
});

describe("workbench: shadow observe", () => {
  it("plans and verifies but never executes an effect while Observe is active", async () => {
    writeFileSync(path.join(incoming(), "Observe.2019.1080p.mkv"), Buffer.from("observe-bytes"));
    await api("PUT", "/operations/observe", { enabled: true });
    try {
      const created = await api("POST", "/workbench/plans", {
        items: [
          {
            filePath: path.join(incoming(), "Observe.2019.1080p.mkv"),
            domain: "movie",
            targetPath: path.join(tmp, "media", "movies", "Observe (2019)", "Observe.mkv"),
            strategy: "copy",
            sizeBytes: 13,
            preserveSource: true,
            ownershipExpectation: "unknown:0",
          },
        ],
      });
      // planning stays fully available under Observe
      const root = runtime.workbench.roots().find((item) => item.path === incoming())!;
      const browse = await api("GET", `/workbench/browse?rootId=${encodeURIComponent(root.id)}`);
      expect(browse.statusCode, browse.body).toBe(200);
      expect(created.statusCode).toBe(201);
      const plan = created.json() as { id: string; safeModeAtReview: boolean };
      expect(plan.safeModeAtReview).toBe(true);

      // ...but EXECUTE is refused outright at the effect boundary — not queued, not degraded
      const exec = await api("POST", `/workbench/plans/${plan.id}/execute`);
      expect(exec.statusCode).toBe(503);
      expect(exec.json().code ?? exec.json().error).toMatch(/EFFECT_DENIED/);
      // and nothing was placed on disk
      expect(existsSync(path.join(tmp, "media", "movies", "Observe (2019)", "Observe.mkv"))).toBe(
        false
      );
      // the plan itself survives Observe untouched, ready to execute once effects are permitted
      const still = (await api("GET", `/workbench/plans/${plan.id}`)).json() as { status: string };
      expect(still.status).toBe("reviewed");
    } finally {
      await api("PUT", "/operations/observe", { enabled: false });
    }
  });
});

describe("workbench: unpack reconciliation", () => {
  it("exposes reconciliation items and never offers undeclared output for import", async () => {
    const stagingRoot = path.join(tmp, "staging", "unpack", "op-1");
    mkdirSync(stagingRoot, { recursive: true });
    writeFileSync(path.join(stagingRoot, "feature.mkv"), "0123456789");
    writeFileSync(path.join(stagingRoot, "surprise.exe"), "MZ");

    const grabId = "grab-recon-1";
    await dbCtx.handle.db
      .insertInto("grabs")
      .values({
        id: grabId,
        release_title: "Recon.Release.2024",
        status: "downloading",
        grabbed_at: new Date().toISOString(),
        correlation_id: "corr-recon-1",
      } as never)
      .execute();
    await dbCtx.handle.db
      .insertInto("unpack_operations")
      .values({
        id: "op-1",
        grab_id: grabId,
        source_path: path.join(incoming(), "release.rar"),
        source_identity: JSON.stringify({ deviceId: "1", inode: "2", sizeBytes: 10 }),
        staging_path: stagingRoot,
        status: "needs_review",
        device_id: "1",
        volume_root: tmp,
        reserved_bytes: 0,
        archive_count: 1,
        entry_count: 1,
        extracted_bytes: 10,
        manifest: JSON.stringify({ entries: [{ path: "feature.mkv", sizeBytes: 10 }] }),
        error: "unpack_failed: OUTPUT_VERIFICATION_FAILED",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        completed_at: null,
        released_at: null,
      } as never)
      .execute();

    const list = await api("GET", "/workbench/reconciliation");
    expect(list.statusCode).toBe(200);
    expect(
      (list.json().operations as { operationId: string }[]).map((o) => o.operationId)
    ).toContain("op-1");

    const detail = (await api("GET", "/workbench/reconciliation/op-1")).json() as {
      sourcePath: string;
      safetyClassification: string;
      outputs: { relativePath: string; state: string; selectable: boolean }[];
    };
    // the original payload is shown and preserved
    expect(detail.sourcePath).toMatch(/release\.rar$/);
    expect(detail.safetyClassification).toBe("UNSAFE_ARCHIVE");
    const declared = detail.outputs.find((o) => o.relativePath === "feature.mkv")!;
    const undeclared = detail.outputs.find((o) => o.relativePath === "surprise.exe")!;
    expect(declared.state).toBe("declared-present");
    expect(undeclared.state).toBe("undeclared");
    // THE point: reconciliation itself never promotes undeclared extractor output. A separate
    // privileged manual-import plan for a valid registered-root file is a distinct workflow.
    expect(undeclared.selectable).toBe(false);

    const rejected = await api("POST", "/workbench/reconciliation/op-1/reject", {
      reason: "release is junk",
    });
    expect(rejected.statusCode).toBe(200);
  });
});

describe("workbench: integrity-derived unregistered media", () => {
  it("fails closed when durable Integrity evidence is structurally invalid", async () => {
    const now = new Date().toISOString();
    await dbCtx.handle.db
      .insertInto("app_settings")
      .values({ key: "integrity.lastReport", value: "null", updated_at: now })
      .onConflict((conflict) =>
        conflict.column("key").doUpdateSet({ value: "null", updated_at: now })
      )
      .execute();

    const listed = await api("GET", "/workbench/unregistered-media");
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json()).toEqual({
      scannedAt: null,
      summary: { observed: 0, available: 0, registered: 0, stale: 0, interruptedBookImports: 0 },
      interruptedBookImportsTruncated: false,
      candidates: [],
    });
  });

  it("revalidates a durable finding, hides its host path and analyzes it without creating state", async () => {
    const movieRoot = movieLibraryRoot();
    const observedPath = path.join(
      movieRoot,
      "Integrity Discovery (2024)",
      "Integrity.Discovery.2024.mkv"
    );
    const registeredPath = path.join(
      movieRoot,
      "Already Registered (2024)",
      "Already.Registered.2024.mkv"
    );
    const original = Buffer.from("unregistered-media-bytes");
    mkdirSync(path.dirname(observedPath), { recursive: true });
    mkdirSync(path.dirname(registeredPath), { recursive: true });
    writeFileSync(observedPath, original);
    writeFileSync(registeredPath, Buffer.from("registered-media-bytes"));
    probeMap.set(
      path.basename(observedPath),
      JSON.stringify({
        format: { format_name: "matroska", duration: "7200" },
        streams: [
          { codec_type: "video", codec_name: "h264", height: 1080 },
          { codec_type: "audio", codec_name: "aac" },
        ],
      })
    );
    const registeredIdentity = await statIdentity(registeredPath);
    const now = new Date().toISOString();
    await dbCtx.handle.db
      .insertInto("file_assets")
      .values({
        id: "already-registered-unregistered-media-e2e",
        path: registeredPath,
        size_bytes: registeredIdentity.sizeBytes,
        mtime: registeredIdentity.mtime,
        media_info: null,
        discovered_at: now,
        verified_at: now,
        missing_since: null,
        created_at: now,
        updated_at: now,
        device_id: registeredIdentity.deviceId,
        inode: registeredIdentity.inode,
        link_count: registeredIdentity.linkCount,
        quick_hash: await quickHash(registeredPath),
        import_quality: null,
        post_processing_until: null,
      })
      .execute();
    await replaceIntegrityReport([observedPath, registeredPath]);

    const denied = await app.inject({
      method: "GET",
      url: "/api/v1/workbench/unregistered-media",
    });
    expect(denied.statusCode).toBe(401);

    const listed = await api("GET", "/workbench/unregistered-media");
    expect(listed.statusCode, listed.body).toBe(200);
    const report = listed.json() as {
      summary: { observed: number; available: number; registered: number; stale: number };
      candidates: {
        id: string;
        status: "available" | "registered" | "stale";
        path?: string;
        relativePath: string | null;
      }[];
    };
    const available = report.candidates.find((candidate) => candidate.status === "available");
    const registered = report.candidates.find((candidate) => candidate.status === "registered");
    expect(report.summary).toEqual({
      observed: 2,
      available: 1,
      registered: 1,
      stale: 0,
      interruptedBookImports: 0,
    });
    expect(available).toMatchObject({
      relativePath: "Integrity Discovery (2024)/Integrity.Discovery.2024.mkv",
    });
    expect(registered).toMatchObject({
      relativePath: "Already Registered (2024)/Already.Registered.2024.mkv",
    });
    expect(report.candidates.every((candidate) => candidate.path === undefined)).toBe(true);
    expect(JSON.stringify(report)).not.toContain(movieRoot);
    expect(JSON.stringify(report)).not.toContain(observedPath);

    const [assetsBefore, plansBefore] = await Promise.all([
      dbCtx.handle.db.selectFrom("file_assets").select("id").execute(),
      dbCtx.handle.db.selectFrom("workbench_plans").select("id").execute(),
    ]);
    await api("PUT", "/operations/observe", { enabled: true });
    try {
      const analyzed = await api("POST", "/workbench/unregistered-media/analyze", {
        candidateIds: [available!.id],
      });
      expect(analyzed.statusCode, analyzed.body).toBe(200);
      expect(analyzed.json()).toMatchObject({
        summary: { total: 1 },
        candidates: [
          {
            fileName: "Integrity.Discovery.2024.mkv",
            reason: expect.stringContaining("Discovered by Library Integrity"),
          },
        ],
      });
    } finally {
      await api("PUT", "/operations/observe", { enabled: false });
    }
    expect((await dbCtx.handle.db.selectFrom("file_assets").select("id").execute()).length).toBe(
      assetsBefore.length
    );
    expect(
      (await dbCtx.handle.db.selectFrom("workbench_plans").select("id").execute()).length
    ).toBe(plansBefore.length);
    expect(readFileSync(observedPath)).toEqual(original);
  });

  it("revalidates every file-backed recovery root without creating recovery state", async () => {
    const fixtures = [
      {
        domain: "comic",
        parent: null,
        fileName: "Saga #1.cbz",
        contents: Buffer.from("comic bytes"),
      },
      {
        domain: "book",
        parent: null,
        fileName: "Le Guin - The Dispossessed.epub",
        contents: Buffer.from("book bytes"),
      },
      {
        domain: "audiobook",
        parent: null,
        fileName: "An Audible Story.m4b",
        contents: Buffer.from("audiobook bytes"),
      },
      {
        domain: "music",
        parent: null,
        fileName: "01 - Track.flac",
        contents: Buffer.from("music bytes"),
      },
      {
        domain: "podcast",
        parent: "Reliability Weekly",
        fileName: "2026-09-14 - Recovery Notes.mp3",
        contents: Buffer.from("podcast bytes"),
      },
      {
        domain: "creator",
        parent: "Mediarr Updates",
        fileName: "2026-09-14 - Release Notes [dQw4w9WgXcQ].mp4",
        contents: Buffer.from("creator bytes"),
      },
      {
        domain: "rom",
        parent: null,
        fileName: "Metroid Prime.iso",
        contents: Buffer.from("rom bytes"),
      },
    ] as const;
    const observed = fixtures.map((fixture) => {
      const filePath = path.join(
        libraryRoot(fixture.domain),
        ...(fixture.parent ? [fixture.parent] : []),
        fixture.fileName
      );
      mkdirSync(path.dirname(filePath), { recursive: true });
      if (fixture.domain === "book") writeEpub(filePath, "Le Guin", "The Dispossessed");
      else writeFileSync(filePath, fixture.contents);
      return {
        ...fixture,
        contents: readFileSync(filePath),
        filePath,
        relativePath: fixture.parent ? `${fixture.parent}/${fixture.fileName}` : fixture.fileName,
      };
    });
    probeMap.set(
      "2026-09-14 - Release Notes [dQw4w9WgXcQ].mp4",
      JSON.stringify({
        format: { format_name: "mp4", duration: "600" },
        streams: [
          { codec_type: "video", codec_name: "h264", height: 1080 },
          { codec_type: "audio", codec_name: "aac" },
        ],
      })
    );
    await replaceIntegrityReport(observed.map((fixture) => fixture.filePath));

    const listed = await api("GET", "/workbench/unregistered-media");
    expect(listed.statusCode, listed.body).toBe(200);
    const report = listed.json() as {
      summary: { observed: number; available: number; registered: number; stale: number };
      candidates: {
        id: string;
        domain: string | null;
        status: string;
        relativePath: string | null;
      }[];
    };
    expect(report.summary).toEqual({
      observed: 7,
      available: 7,
      registered: 0,
      stale: 0,
      interruptedBookImports: 0,
    });
    for (const fixture of observed) {
      expect(report.candidates).toContainEqual(
        expect.objectContaining({
          domain: fixture.domain,
          status: "available",
          relativePath: fixture.relativePath,
        })
      );
    }
    expect(JSON.stringify(report)).not.toContain(tmp);
    expect(JSON.stringify(report)).not.toContain(observed[0]!.filePath);

    const candidateIds = report.candidates
      .filter((candidate) => candidate.status === "available")
      .map((candidate) => candidate.id);
    const [assetsBefore, plansBefore] = await Promise.all([
      dbCtx.handle.db.selectFrom("file_assets").select("id").execute(),
      dbCtx.handle.db.selectFrom("workbench_plans").select("id").execute(),
    ]);
    await api("PUT", "/operations/observe", { enabled: true });
    try {
      const analyzed = await api("POST", "/workbench/unregistered-media/analyze", { candidateIds });
      expect(analyzed.statusCode, analyzed.body).toBe(200);
      expect(analyzed.json().summary).toMatchObject({
        total: 7,
        matched: 4,
        review: 3,
        unsupported: 0,
      });
      for (const fixture of observed) {
        expect(analyzed.json().candidates).toContainEqual(
          expect.objectContaining({
            fileName: fixture.fileName,
            match: expect.objectContaining({ domain: fixture.domain }),
          })
        );
      }
      expect(analyzed.json().candidates).toContainEqual(
        expect.objectContaining({
          fileName: "2026-09-14 - Recovery Notes.mp3",
          status: "review",
          destinationPreview: null,
          match: expect.objectContaining({ domain: "podcast" }),
        })
      );
      expect(analyzed.json().candidates).toContainEqual(
        expect.objectContaining({
          fileName: "Metroid Prime.iso",
          status: "review",
          destinationPreview: null,
          match: expect.objectContaining({ domain: "rom" }),
        })
      );
      expect(analyzed.json().candidates).toContainEqual(
        expect.objectContaining({
          fileName: "2026-09-14 - Release Notes [dQw4w9WgXcQ].mp4",
          status: "review",
          destinationPreview: null,
          match: expect.objectContaining({ domain: "creator" }),
        })
      );
    } finally {
      await api("PUT", "/operations/observe", { enabled: false });
    }
    expect((await dbCtx.handle.db.selectFrom("file_assets").select("id").execute()).length).toBe(
      assetsBefore.length
    );
    expect(
      (await dbCtx.handle.db.selectFrom("workbench_plans").select("id").execute()).length
    ).toBe(plansBefore.length);
    for (const fixture of observed)
      expect(readFileSync(fixture.filePath)).toEqual(fixture.contents);
  });

  it("binds review-only podcast, creator and ROM evidence only to explicit existing targets", async () => {
    const podcastRoot = libraryRoot("podcast");
    const creatorRoot = libraryRoot("creator");
    const romRoot = libraryRoot("rom");
    const podcastSource = path.join(
      podcastRoot,
      "Recovery Weekly",
      "2026-09-14 - Recovered episode.mp3"
    );
    const creatorSource = path.join(
      creatorRoot,
      "Mediarr Updates",
      "2026-09-14 - Binding proof [dQw4w9WgXcQ].mp4"
    );
    const romSource = path.join(romRoot, "Metroid Prime.iso");
    const sources = [
      [podcastSource, Buffer.from("podcast-recovery-bytes")],
      [creatorSource, Buffer.from("creator-recovery-bytes")],
      [romSource, Buffer.from("rom-recovery-bytes")],
    ] as const;
    for (const [filePath, contents] of sources) {
      mkdirSync(path.dirname(filePath), { recursive: true });
      writeFileSync(filePath, contents);
    }

    const podcasts = new PodcastRepository(dbCtx.handle.db);
    const showId = await podcasts.createShow({
      feedUrl: `https://example.test/recovery-${randomUUID()}.xml`,
      meta: {
        title: "Recovery Weekly",
        author: "Mediarr",
        description: null,
        imageUrl: null,
        language: "en",
        link: null,
        categories: [],
        explicit: null,
        podcastGuid: null,
        extras: { persons: [], funding: [], liveItems: [] },
      },
    });
    const podcastEpisodeId = await podcasts.upsertEpisode(showId, {
      guid: `recovery-${randomUUID()}`,
      title: "Recovered episode",
      enclosureUrl: "https://example.test/recovered.mp3",
      enclosureType: "audio/mpeg",
      enclosureLength: null,
      publishedAt: "2026-09-14T00:00:00.000Z",
      durationSeconds: 1800,
      season: null,
      episode: null,
      episodeType: "full",
      description: null,
      imageUrl: null,
      link: null,
      chaptersUrl: null,
      transcriptUrl: null,
      extras: { persons: [], alternateEnclosures: [] },
    });

    // This target has historic inventory evidence, but its last Integrity observation proved the old
    // object missing. Binding the new exact source must retain that asset as history and deactivate
    // only its stale library claim.
    const oldPodcastPath = path.join(podcastRoot, "Recovery Weekly", "old-missing.mp3");
    const oldPodcastAssetId = randomUUID();
    mkdirSync(path.dirname(oldPodcastPath), { recursive: true });
    writeFileSync(oldPodcastPath, Buffer.from("old-podcast-bytes"));
    const oldIdentity = await statIdentity(oldPodcastPath);
    const now = new Date().toISOString();
    await dbCtx.handle.db
      .insertInto("file_assets")
      .values({
        id: oldPodcastAssetId,
        path: oldPodcastPath,
        size_bytes: oldIdentity.sizeBytes,
        mtime: oldIdentity.mtime,
        media_info: null,
        discovered_at: now,
        verified_at: now,
        missing_since: now,
        created_at: now,
        updated_at: now,
        device_id: oldIdentity.deviceId,
        inode: oldIdentity.inode,
        link_count: oldIdentity.linkCount,
        quick_hash: null,
        import_quality: null,
        post_processing_until: null,
      })
      .execute();
    await new OwnershipGraph(dbCtx.handle.db).ingestLibraryFile(
      oldPodcastAssetId,
      oldPodcastPath,
      oldIdentity
    );
    retireMissingFixture(oldPodcastPath);
    await dbCtx.handle.db
      .updateTable("podcast_episodes")
      .set({ file_asset_id: oldPodcastAssetId, wanted: 1, last_error: "missing old file" })
      .where("identity_id", "=", podcastEpisodeId)
      .execute();

    const activeEpisodeId = await podcasts.upsertEpisode(showId, {
      guid: `active-${randomUUID()}`,
      title: "Already attached episode",
      enclosureUrl: "https://example.test/active.mp3",
      enclosureType: "audio/mpeg",
      enclosureLength: null,
      publishedAt: "2026-09-13T00:00:00.000Z",
      durationSeconds: 60,
      season: null,
      episode: null,
      episodeType: "full",
      description: null,
      imageUrl: null,
      link: null,
      chaptersUrl: null,
      transcriptUrl: null,
      extras: { persons: [], alternateEnclosures: [] },
    });
    const activeAssetId = randomUUID();
    await dbCtx.handle.db
      .insertInto("file_assets")
      .values({
        id: activeAssetId,
        path: path.join(tmp, "active-podcast.mp3"),
        size_bytes: 1,
        mtime: now,
        media_info: null,
        discovered_at: now,
        verified_at: now,
        missing_since: null,
        created_at: now,
        updated_at: now,
        device_id: "active-device",
        inode: "active-inode",
        link_count: 1,
        quick_hash: null,
        import_quality: null,
        post_processing_until: null,
      })
      .execute();
    await podcasts.linkEpisodeFile(activeEpisodeId, activeAssetId);

    const creators = new CreatorRepository(dbCtx.handle.db);
    const creatorId = await creators.findOrCreateCreator({
      providerChannelId: "UC_recovery_binding",
      name: "Mediarr Updates",
    });
    const creatorMediaId = (
      await creators.upsertMedia({
        providerMediaId: "dQw4w9WgXcQ",
        creatorIdentityId: creatorId,
        title: "Binding proof",
        url: "https://example.test/creator/dQw4w9WgXcQ",
        contentKind: "video",
        publishedAt: "2026-09-14T00:00:00.000Z",
      })
    ).id;
    await dbCtx.handle.db
      .updateTable("creator_media")
      .set({ wanted: 1 })
      .where("identity_id", "=", creatorMediaId)
      .execute();

    const platformId = randomUUID();
    const gameId = await new IdentityRepository(dbCtx.handle.db).create("game");
    const gameEditionId = randomUUID();
    const directoryEditionId = randomUUID();
    await dbCtx.handle.db
      .insertInto("game_platforms")
      .values({ id: platformId, name: "GameCube", maker: "Nintendo" })
      .execute();
    await dbCtx.handle.db
      .insertInto("games")
      .values({
        identity_id: gameId,
        platform_id: platformId,
        title: "Metroid Prime",
        monitored: 1,
      })
      .execute();
    await dbCtx.handle.db
      .insertInto("game_editions")
      .values([
        {
          id: gameEditionId,
          game_identity_id: gameId,
          region: "USA",
          revision: "1.0",
          disc_number: 1,
          file_asset_id: null,
          directory_path: null,
          directory_size_bytes: null,
        },
        {
          id: directoryEditionId,
          game_identity_id: gameId,
          region: "USA",
          revision: null,
          disc_number: null,
          file_asset_id: null,
          directory_path: path.join(romRoot, "directory-edition"),
          directory_size_bytes: 100,
        },
      ])
      .execute();

    await replaceIntegrityReport(sources.map(([filePath]) => filePath));
    const listed = await api("GET", "/workbench/unregistered-media");
    expect(listed.statusCode, listed.body).toBe(200);
    const candidates = listed.json().candidates as {
      id: string;
      domain: "podcast" | "creator" | "rom" | null;
      status: string;
    }[];
    const candidateFor = (domain: "podcast" | "creator" | "rom") =>
      candidates.find(
        (candidate) => candidate.domain === domain && candidate.status === "available"
      )!;
    const podcastCandidate = candidateFor("podcast");
    const creatorCandidate = candidateFor("creator");
    const romCandidate = candidateFor("rom");

    const targetUrl = (candidateId: string, query: string) =>
      `/workbench/unregistered-media/${encodeURIComponent(candidateId)}/targets?query=${encodeURIComponent(query)}`;
    const [podcastTargets, creatorTargets, romTargets] = await Promise.all([
      api("GET", targetUrl(podcastCandidate.id, "recovered")),
      api("GET", targetUrl(creatorCandidate.id, "binding")),
      api("GET", targetUrl(romCandidate.id, "metroid")),
    ]);
    expect(podcastTargets.statusCode, podcastTargets.body).toBe(200);
    expect(creatorTargets.statusCode, creatorTargets.body).toBe(200);
    expect(romTargets.statusCode, romTargets.body).toBe(200);
    expect(podcastTargets.json().targets).toContainEqual(
      expect.objectContaining({ id: podcastEpisodeId, replacesMissingAsset: true })
    );
    expect(podcastTargets.json().targets).not.toContainEqual(
      expect.objectContaining({ id: activeEpisodeId })
    );
    expect(creatorTargets.json().targets).toContainEqual(
      expect.objectContaining({ id: creatorMediaId })
    );
    expect(romTargets.json().targets).toContainEqual(
      expect.objectContaining({ id: gameEditionId })
    );
    expect(romTargets.json().targets).not.toContainEqual(
      expect.objectContaining({ id: directoryEditionId })
    );
    expect(JSON.stringify(podcastTargets.json())).not.toContain(podcastRoot);

    const [identitiesBefore, plansBefore] = await Promise.all([
      dbCtx.handle.db.selectFrom("media_identities").select("id").execute(),
      dbCtx.handle.db.selectFrom("workbench_plans").select("id").execute(),
    ]);
    await api("PUT", "/operations/observe", { enabled: true });
    try {
      const blocked = await api(
        "POST",
        `/workbench/unregistered-media/${encodeURIComponent(podcastCandidate.id)}/bind`,
        { targetId: podcastEpisodeId }
      );
      expect(blocked.statusCode).toBe(503);
      expect(blocked.json().code).toBe("EFFECT_DENIED");
    } finally {
      await api("PUT", "/operations/observe", { enabled: false });
    }

    const [activeTargetRejected, directoryTargetRejected, unknownTargetRejected] =
      await Promise.all([
        api(
          "POST",
          `/workbench/unregistered-media/${encodeURIComponent(podcastCandidate.id)}/bind`,
          { targetId: activeEpisodeId }
        ),
        api("POST", `/workbench/unregistered-media/${encodeURIComponent(romCandidate.id)}/bind`, {
          targetId: directoryEditionId,
        }),
        api(
          "POST",
          `/workbench/unregistered-media/${encodeURIComponent(creatorCandidate.id)}/bind`,
          { targetId: randomUUID() }
        ),
      ]);
    for (const rejected of [activeTargetRejected, directoryTargetRejected, unknownTargetRejected])
      expect(rejected.statusCode, rejected.body).toBe(409);

    const podcastBound = await api(
      "POST",
      `/workbench/unregistered-media/${encodeURIComponent(podcastCandidate.id)}/bind`,
      { targetId: podcastEpisodeId }
    );
    expect(podcastBound.statusCode, podcastBound.body).toBe(200);
    expect(podcastBound.json()).toMatchObject({
      status: "bound",
      domain: "podcast",
      mediaBytesMutated: false,
      replacedMissingAssetId: oldPodcastAssetId,
    });
    const retry = await api(
      "POST",
      `/workbench/unregistered-media/${encodeURIComponent(podcastCandidate.id)}/bind`,
      { targetId: podcastEpisodeId }
    );
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json()).toMatchObject({ status: "already-bound", domain: "podcast" });

    const [creatorBound, romBound] = await Promise.all([
      api("POST", `/workbench/unregistered-media/${encodeURIComponent(creatorCandidate.id)}/bind`, {
        targetId: creatorMediaId,
      }),
      api("POST", `/workbench/unregistered-media/${encodeURIComponent(romCandidate.id)}/bind`, {
        targetId: gameEditionId,
      }),
    ]);
    expect(creatorBound.statusCode, creatorBound.body).toBe(200);
    expect(romBound.statusCode, romBound.body).toBe(200);
    expect(creatorBound.json()).toMatchObject({ status: "bound", domain: "creator" });
    expect(romBound.json()).toMatchObject({ status: "bound", domain: "rom" });

    const [episode, creatorMedia, gameEdition, oldClaim, events] = await Promise.all([
      dbCtx.handle.db
        .selectFrom("podcast_episodes")
        .select(["file_asset_id", "wanted", "last_error"])
        .where("identity_id", "=", podcastEpisodeId)
        .executeTakeFirstOrThrow(),
      dbCtx.handle.db
        .selectFrom("creator_media")
        .select(["file_asset_id", "wanted"])
        .where("identity_id", "=", creatorMediaId)
        .executeTakeFirstOrThrow(),
      dbCtx.handle.db
        .selectFrom("game_editions")
        .select(["file_asset_id", "directory_path"])
        .where("id", "=", gameEditionId)
        .executeTakeFirstOrThrow(),
      dbCtx.handle.db
        .selectFrom("ownership_claims")
        .select("active")
        .where("owner_kind", "=", "library")
        .where("owner_ref", "=", oldPodcastAssetId)
        .executeTakeFirstOrThrow(),
      dbCtx.handle.db
        .selectFrom("events")
        .select(["payload", "type"])
        .where("type", "=", "workbench.unregistered_media.bound")
        .execute(),
    ]);
    expect(episode).toMatchObject({ wanted: 0, last_error: null });
    expect(episode.file_asset_id).not.toBe(oldPodcastAssetId);
    expect(creatorMedia).toMatchObject({ wanted: 0 });
    expect(creatorMedia.file_asset_id).toBeTruthy();
    expect(gameEdition).toMatchObject({ directory_path: null });
    expect(gameEdition.file_asset_id).toBeTruthy();
    expect(oldClaim.active).toBe(0);
    expect(events).toHaveLength(3);
    expect(JSON.stringify(events)).not.toContain(podcastSource);
    expect(JSON.stringify(events)).not.toContain(creatorSource);
    expect(JSON.stringify(events)).not.toContain(romSource);
    expect(
      (await dbCtx.handle.db.selectFrom("media_identities").select("id").execute()).length
    ).toBe(identitiesBefore.length);
    expect(
      (await dbCtx.handle.db.selectFrom("workbench_plans").select("id").execute()).length
    ).toBe(plansBefore.length);
    for (const [filePath, contents] of sources) expect(readFileSync(filePath)).toEqual(contents);
  });

  it("binds available Audiobook evidence only to an explicit eligible part without changing bytes", async () => {
    const root = libraryRoot("audiobook");
    const suffix = randomUUID();
    const source = path.join(root, `Recovery Audiobook ${suffix}`, "Recovered Part 2.mp3");
    const contents = Buffer.from("audiobook-binding-source-bytes");
    mkdirSync(path.dirname(source), { recursive: true });
    writeFileSync(source, contents);

    const audiobooks = new AudiobookRepository(dbCtx.handle.db);
    const authorId = await audiobooks.findOrCreateAuthor({ name: `Recovery Author ${suffix}` });
    const workId = await audiobooks.findOrCreateWork(authorId, {
      title: `Recovery Audiobook ${suffix}`,
    });
    const editionId = await audiobooks.createEdition({
      workIdentityId: workId,
      language: "en",
      narrators: ["Recovery Narrator"],
      expectedPartCount: 3,
    });
    const representationId = await audiobooks.createRepresentation({
      editionIdentityId: editionId,
      kind: "multi-file",
      container: "mp3",
      source: "acquired",
      isDefault: true,
    });
    const activePartId = await audiobooks.addPart({
      representationId,
      part: 1,
      title: "Part One",
      status: "present",
    });
    const recoveryPartId = await audiobooks.addPart({
      representationId,
      part: 2,
      title: "Part Two",
      status: "missing",
    });
    const now = new Date().toISOString();
    const activeAssetId = randomUUID();
    const staleAssetId = randomUUID();
    const stalePartId = await audiobooks.addPart({
      representationId,
      part: 3,
      title: "Part Three",
      status: "present",
      fileAssetId: staleAssetId,
    });
    await dbCtx.handle.db
      .insertInto("file_assets")
      .values([
        {
          id: activeAssetId,
          path: path.join(tmp, `active-audiobook-${activeAssetId}.mp3`),
          size_bytes: 1,
          mtime: now,
          media_info: null,
          discovered_at: now,
          verified_at: now,
          missing_since: null,
          created_at: now,
          updated_at: now,
          device_id: `active-audiobook-device-${activeAssetId}`,
          inode: `active-audiobook-inode-${activeAssetId}`,
          link_count: 1,
          quick_hash: null,
          import_quality: null,
          post_processing_until: null,
        },
        {
          id: staleAssetId,
          path: path.join(tmp, `missing-audiobook-${staleAssetId}.mp3`),
          size_bytes: 1,
          mtime: now,
          media_info: null,
          discovered_at: now,
          verified_at: now,
          missing_since: now,
          created_at: now,
          updated_at: now,
          device_id: `missing-audiobook-device-${staleAssetId}`,
          inode: `missing-audiobook-inode-${staleAssetId}`,
          link_count: 1,
          quick_hash: null,
          import_quality: null,
          post_processing_until: null,
        },
      ])
      .execute();
    await audiobooks.linkPartFile(activePartId, activeAssetId);
    await audiobooks.setRepresentationStatus(representationId, "incomplete", { partCount: 1 });

    await replaceIntegrityReport([source]);
    const listed = await api("GET", "/workbench/unregistered-media");
    expect(listed.statusCode, listed.body).toBe(200);
    const candidate = (
      listed.json().candidates as {
        id: string;
        domain: string | null;
        status: string;
      }[]
    ).find((item) => item.domain === "audiobook" && item.status === "available");
    expect(candidate).toBeTruthy();

    const targets = await api(
      "GET",
      `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/targets?query=${encodeURIComponent(`Recovery Audiobook ${suffix}`)}`
    );
    expect(targets.statusCode, targets.body).toBe(200);
    expect(targets.json().targets).toContainEqual(
      expect.objectContaining({ id: recoveryPartId, replacesMissingAsset: false })
    );
    expect(targets.json().targets).not.toContainEqual(
      expect.objectContaining({ id: activePartId })
    );
    expect(JSON.stringify(targets.json())).not.toContain(root);

    await api("PUT", "/operations/observe", { enabled: true });
    try {
      const blocked = await api(
        "POST",
        `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/bind`,
        { targetId: recoveryPartId }
      );
      expect(blocked.statusCode, blocked.body).toBe(503);
      expect(blocked.json().code).toBe("EFFECT_DENIED");
    } finally {
      await api("PUT", "/operations/observe", { enabled: false });
    }

    const activeRejected = await api(
      "POST",
      `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/bind`,
      { targetId: activePartId }
    );
    expect(activeRejected.statusCode, activeRejected.body).toBe(409);

    const [identitiesBefore, plansBefore] = await Promise.all([
      dbCtx.handle.db.selectFrom("media_identities").select("id").execute(),
      dbCtx.handle.db.selectFrom("workbench_plans").select("id").execute(),
    ]);
    const bound = await api(
      "POST",
      `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/bind`,
      { targetId: recoveryPartId }
    );
    expect(bound.statusCode, bound.body).toBe(200);
    expect(bound.json()).toMatchObject({
      status: "bound",
      domain: "audiobook",
      mediaBytesMutated: false,
      replacedMissingAssetId: null,
    });
    const retry = await api(
      "POST",
      `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/bind`,
      { targetId: recoveryPartId }
    );
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json()).toMatchObject({ status: "already-bound", domain: "audiobook" });

    const [part, representation, activePart, stalePart, claims, events] = await Promise.all([
      dbCtx.handle.db
        .selectFrom("audiobook_parts")
        .select(["file_asset_id", "status"])
        .where("id", "=", recoveryPartId)
        .executeTakeFirstOrThrow(),
      dbCtx.handle.db
        .selectFrom("audiobook_representations")
        .select(["part_count", "status"])
        .where("id", "=", representationId)
        .executeTakeFirstOrThrow(),
      dbCtx.handle.db
        .selectFrom("audiobook_parts")
        .select(["file_asset_id", "status"])
        .where("id", "=", activePartId)
        .executeTakeFirstOrThrow(),
      dbCtx.handle.db
        .selectFrom("audiobook_parts")
        .select(["file_asset_id", "status"])
        .where("id", "=", stalePartId)
        .executeTakeFirstOrThrow(),
      dbCtx.handle.db
        .selectFrom("ownership_claims")
        .select("active")
        .where("owner_kind", "=", "library")
        .execute(),
      dbCtx.handle.db
        .selectFrom("events")
        .select(["payload", "resource_ref", "type"])
        .where("type", "=", "workbench.unregistered_media.bound")
        .where("resource_ref", "=", `audiobook:${recoveryPartId}`)
        .execute(),
    ]);
    expect(part.file_asset_id).toBeTruthy();
    expect(part.status).toBe("present");
    expect(representation).toEqual({ part_count: 2, status: "incomplete" });
    expect(activePart).toEqual({ file_asset_id: activeAssetId, status: "present" });
    expect(stalePart).toEqual({ file_asset_id: staleAssetId, status: "present" });
    expect(claims.some((claim) => claim.active === 1)).toBe(true);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain(source);
    expect(
      (await dbCtx.handle.db.selectFrom("media_identities").select("id").execute()).length
    ).toBe(identitiesBefore.length);
    expect(
      (await dbCtx.handle.db.selectFrom("workbench_plans").select("id").execute()).length
    ).toBe(plansBefore.length);
    expect(readFileSync(source)).toEqual(contents);
  });

  it("does not overwrite an Audiobook part restored after missing eligibility was selected", async () => {
    const root = libraryRoot("audiobook");
    const suffix = randomUUID();
    const source = path.join(root, `Audiobook CAS ${suffix}`, "Recovered Part 1.mp3");
    const contents = Buffer.from("audiobook-cas-source-bytes");
    mkdirSync(path.dirname(source), { recursive: true });
    writeFileSync(source, contents);
    const now = new Date().toISOString();
    const oldAssetId = randomUUID();
    const triggerName = `audiobook_binding_restore_${randomUUID().replaceAll("-", "")}`;

    const audiobooks = new AudiobookRepository(dbCtx.handle.db);
    const authorId = await audiobooks.findOrCreateAuthor({
      name: `Audiobook CAS Author ${suffix}`,
    });
    const workId = await audiobooks.findOrCreateWork(authorId, {
      title: `Audiobook CAS ${suffix}`,
    });
    const editionId = await audiobooks.createEdition({
      workIdentityId: workId,
      expectedPartCount: 1,
    });
    const representationId = await audiobooks.createRepresentation({
      editionIdentityId: editionId,
      kind: "single-file",
      container: "mp3",
      source: "acquired",
    });
    await dbCtx.handle.db
      .insertInto("file_assets")
      .values({
        id: oldAssetId,
        path: path.join(tmp, `missing-audiobook-${oldAssetId}.mp3`),
        size_bytes: 1,
        mtime: now,
        media_info: null,
        discovered_at: now,
        verified_at: now,
        missing_since: now,
        created_at: now,
        updated_at: now,
        device_id: `missing-audiobook-device-${oldAssetId}`,
        inode: `missing-audiobook-inode-${oldAssetId}`,
        link_count: 1,
        quick_hash: null,
        import_quality: null,
        post_processing_until: null,
      })
      .execute();
    const partId = await audiobooks.addPart({
      representationId,
      part: 1,
      title: "Recovered Part",
      status: "missing",
      fileAssetId: oldAssetId,
    });
    await audiobooks.setRepresentationStatus(representationId, "incomplete", { partCount: 0 });

    await replaceIntegrityReport([source]);
    const listed = await api("GET", "/workbench/unregistered-media");
    const candidate = (listed.json().candidates as { id: string; domain: string | null }[]).find(
      (item) => item.domain === "audiobook"
    )!;
    const targets = await api(
      "GET",
      `/workbench/unregistered-media/${encodeURIComponent(candidate.id)}/targets?query=${encodeURIComponent(`Audiobook CAS ${suffix}`)}`
    );
    expect(targets.json().targets).toContainEqual(
      expect.objectContaining({ id: partId, replacesMissingAsset: true })
    );
    const beforeAssets = await dbCtx.handle.db.selectFrom("file_assets").select("id").execute();

    await sql
      .raw(
        `
        create trigger ${triggerName}
        after insert on file_assets
        when new.id <> '${oldAssetId}'
        begin
          update file_assets set missing_since = null where id = '${oldAssetId}';
        end
      `
      )
      .execute(dbCtx.handle.db);
    try {
      const rejected = await api(
        "POST",
        `/workbench/unregistered-media/${encodeURIComponent(candidate.id)}/bind`,
        { targetId: partId }
      );
      expect(rejected.statusCode, rejected.body).toBe(409);
      expect(rejected.json().message ?? rejected.json().error).toMatch(/target changed|conflict/i);
      expect(
        await dbCtx.handle.db
          .selectFrom("audiobook_parts")
          .select(["file_asset_id", "status"])
          .where("id", "=", partId)
          .executeTakeFirstOrThrow()
      ).toEqual({ file_asset_id: oldAssetId, status: "missing" });
      expect(
        await dbCtx.handle.db
          .selectFrom("audiobook_representations")
          .select(["part_count", "status"])
          .where("id", "=", representationId)
          .executeTakeFirstOrThrow()
      ).toEqual({ part_count: 0, status: "incomplete" });
      expect((await dbCtx.handle.db.selectFrom("file_assets").select("id").execute()).length).toBe(
        beforeAssets.length
      );
      expect(readFileSync(source)).toEqual(contents);
    } finally {
      await sql.raw(`drop trigger if exists ${triggerName}`).execute(dbCtx.handle.db);
    }
  });

  it("rolls back an Audiobook part binding when its opaque audit write fails", async () => {
    const root = libraryRoot("audiobook");
    const suffix = randomUUID();
    const source = path.join(root, `Audiobook Audit ${suffix}`, "Recovered Part 1.mp3");
    const contents = Buffer.from("audiobook-audit-source-bytes");
    mkdirSync(path.dirname(source), { recursive: true });
    writeFileSync(source, contents);
    const triggerName = `audiobook_binding_audit_${randomUUID().replaceAll("-", "")}`;

    const audiobooks = new AudiobookRepository(dbCtx.handle.db);
    const authorId = await audiobooks.findOrCreateAuthor({
      name: `Audiobook Audit Author ${suffix}`,
    });
    const workId = await audiobooks.findOrCreateWork(authorId, {
      title: `Audiobook Audit ${suffix}`,
    });
    const editionId = await audiobooks.createEdition({
      workIdentityId: workId,
      expectedPartCount: 1,
    });
    const representationId = await audiobooks.createRepresentation({
      editionIdentityId: editionId,
      kind: "single-file",
      container: "mp3",
      source: "acquired",
    });
    const partId = await audiobooks.addPart({
      representationId,
      part: 1,
      title: "Recovered Part",
      status: "missing",
    });
    await audiobooks.setRepresentationStatus(representationId, "incomplete", { partCount: 0 });
    await replaceIntegrityReport([source]);
    const listed = await api("GET", "/workbench/unregistered-media");
    const candidate = (listed.json().candidates as { id: string; domain: string | null }[]).find(
      (item) => item.domain === "audiobook"
    )!;
    const [beforeAssets, beforeClaims, representationBefore] = await Promise.all([
      dbCtx.handle.db.selectFrom("file_assets").select("id").execute(),
      dbCtx.handle.db.selectFrom("ownership_claims").select("id").execute(),
      dbCtx.handle.db
        .selectFrom("audiobook_representations")
        .select(["part_count", "status", "updated_at"])
        .where("id", "=", representationId)
        .executeTakeFirstOrThrow(),
    ]);

    await sql
      .raw(
        `
        create trigger ${triggerName}
        before insert on events
        when new.type = 'workbench.unregistered_media.bound'
        begin
          select raise(abort, 'audiobook audit refusal');
        end
      `
      )
      .execute(dbCtx.handle.db);
    try {
      const rejected = await api(
        "POST",
        `/workbench/unregistered-media/${encodeURIComponent(candidate.id)}/bind`,
        { targetId: partId }
      );
      expect(rejected.statusCode, rejected.body).toBe(500);
      expect(
        await dbCtx.handle.db
          .selectFrom("audiobook_parts")
          .select(["file_asset_id", "status"])
          .where("id", "=", partId)
          .executeTakeFirstOrThrow()
      ).toEqual({ file_asset_id: null, status: "missing" });
      expect(
        await dbCtx.handle.db
          .selectFrom("audiobook_representations")
          .select(["part_count", "status", "updated_at"])
          .where("id", "=", representationId)
          .executeTakeFirstOrThrow()
      ).toEqual(representationBefore);
      expect((await dbCtx.handle.db.selectFrom("file_assets").select("id").execute()).length).toBe(
        beforeAssets.length
      );
      expect(
        (await dbCtx.handle.db.selectFrom("ownership_claims").select("id").execute()).length
      ).toBe(beforeClaims.length);
      expect(readFileSync(source)).toEqual(contents);
    } finally {
      await sql.raw(`drop trigger if exists ${triggerName}`).execute(dbCtx.handle.db);
    }
  });

  it("lists an explicit unbound Comic Issue for an available Integrity candidate", async () => {
    const root = libraryRoot("comic");
    const source = path.join(root, `Recovered Comics ${randomUUID()}`, "Recovered Issue 1.cbz");
    mkdirSync(path.dirname(source), { recursive: true });
    writeFileSync(source, Buffer.from("comic-recovery-bytes"));

    const comics = new ComicRepository(dbCtx.handle.db);
    const seriesId = await comics.createSeries({
      title: `Recovered Comic ${randomUUID()}`,
      startYear: 2026,
      publisher: null,
      monitored: true,
      monitorNewIssues: false,
    });
    const issueId = await comics.upsertIssue(seriesId, { issueIdentifier: "1", monitored: true });

    await replaceIntegrityReport([source]);
    const listed = await api("GET", "/workbench/unregistered-media");
    expect(listed.statusCode, listed.body).toBe(200);
    const candidate = (
      listed.json().candidates as {
        id: string;
        domain: string | null;
        status: string;
      }[]
    ).find((item) => item.domain === "comic" && item.status === "available");
    expect(candidate).toBeTruthy();

    const targets = await api(
      "GET",
      `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/targets?query=recovered`
    );
    expect(targets.statusCode, targets.body).toBe(200);
    expect(targets.json().targets).toContainEqual(
      expect.objectContaining({ id: issueId, replacesMissingAsset: false })
    );
  });

  it("binds available Comic evidence only to an explicit eligible issue without changing bytes", async () => {
    const root = libraryRoot("comic");
    const source = path.join(root, `Comic Binding ${randomUUID()}`, "Recovered Issue 1.cbz");
    const contents = Buffer.from("comic-binding-source-bytes");
    mkdirSync(path.dirname(source), { recursive: true });
    writeFileSync(source, contents);

    const comics = new ComicRepository(dbCtx.handle.db);
    const seriesId = await comics.createSeries({
      title: `Comic Binding ${randomUUID()}`,
      startYear: 2026,
      publisher: null,
      monitored: true,
      monitorNewIssues: false,
    });
    const issueId = await comics.upsertIssue(seriesId, { issueIdentifier: "1", monitored: true });
    const activeIssueId = await comics.upsertIssue(seriesId, {
      issueIdentifier: "2",
      monitored: true,
    });
    const now = new Date().toISOString();
    const activeAssetId = randomUUID();
    await dbCtx.handle.db
      .insertInto("file_assets")
      .values({
        id: activeAssetId,
        path: path.join(tmp, `active-comic-${activeAssetId}.cbz`),
        size_bytes: 1,
        mtime: now,
        media_info: null,
        discovered_at: now,
        verified_at: now,
        missing_since: null,
        created_at: now,
        updated_at: now,
        device_id: `active-comic-device-${activeAssetId}`,
        inode: `active-comic-inode-${activeAssetId}`,
        link_count: 1,
        quick_hash: null,
        import_quality: null,
        post_processing_until: null,
      })
      .execute();
    await comics.linkIssueFile(activeIssueId, activeAssetId);

    await replaceIntegrityReport([source]);
    const listed = await api("GET", "/workbench/unregistered-media");
    const candidate = (
      listed.json().candidates as {
        id: string;
        domain: string | null;
        status: string;
      }[]
    ).find((item) => item.domain === "comic" && item.status === "available");
    expect(candidate).toBeTruthy();
    const targets = await api(
      "GET",
      `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/targets?query=comic`
    );
    expect(targets.statusCode, targets.body).toBe(200);
    expect(targets.json().targets).toContainEqual(
      expect.objectContaining({ id: issueId, replacesMissingAsset: false })
    );
    expect(targets.json().targets).not.toContainEqual(
      expect.objectContaining({ id: activeIssueId })
    );
    expect(JSON.stringify(targets.json())).not.toContain(root);

    await api("PUT", "/operations/observe", { enabled: true });
    try {
      const blocked = await api(
        "POST",
        `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/bind`,
        { targetId: issueId }
      );
      expect(blocked.statusCode, blocked.body).toBe(503);
      expect(blocked.json().code).toBe("EFFECT_DENIED");
    } finally {
      await api("PUT", "/operations/observe", { enabled: false });
    }

    const activeRejected = await api(
      "POST",
      `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/bind`,
      { targetId: activeIssueId }
    );
    expect(activeRejected.statusCode, activeRejected.body).toBe(409);

    const [identitiesBefore, plansBefore] = await Promise.all([
      dbCtx.handle.db.selectFrom("media_identities").select("id").execute(),
      dbCtx.handle.db.selectFrom("workbench_plans").select("id").execute(),
    ]);
    const bound = await api(
      "POST",
      `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/bind`,
      { targetId: issueId }
    );
    expect(bound.statusCode, bound.body).toBe(200);
    expect(bound.json()).toMatchObject({
      status: "bound",
      domain: "comic",
      mediaBytesMutated: false,
    });
    const retry = await api(
      "POST",
      `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/bind`,
      { targetId: issueId }
    );
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json()).toMatchObject({ status: "already-bound", domain: "comic" });

    const [issue, claims, events] = await Promise.all([
      dbCtx.handle.db
        .selectFrom("comic_issues")
        .select(["file_asset_id", "wanted"])
        .where("identity_id", "=", issueId)
        .executeTakeFirstOrThrow(),
      dbCtx.handle.db
        .selectFrom("ownership_claims")
        .select("active")
        .where("owner_kind", "=", "library")
        .execute(),
      dbCtx.handle.db
        .selectFrom("events")
        .select(["payload", "type"])
        .where("type", "=", "workbench.unregistered_media.bound")
        .execute(),
    ]);
    expect(issue).toMatchObject({ wanted: 0 });
    expect(issue.file_asset_id).toBeTruthy();
    expect(claims.some((claim) => claim.active === 1)).toBe(true);
    expect(JSON.stringify(events)).not.toContain(source);
    expect(
      (await dbCtx.handle.db.selectFrom("media_identities").select("id").execute()).length
    ).toBe(identitiesBefore.length);
    expect(
      (await dbCtx.handle.db.selectFrom("workbench_plans").select("id").execute()).length
    ).toBe(plansBefore.length);
    expect(readFileSync(source)).toEqual(contents);
  });

  it("does not overwrite a Comic Issue restored after missing eligibility was selected", async () => {
    const root = libraryRoot("comic");
    const source = path.join(root, `Comic CAS ${randomUUID()}`, "Recovered Issue 1.cbz");
    const contents = Buffer.from("comic-cas-source-bytes");
    mkdirSync(path.dirname(source), { recursive: true });
    writeFileSync(source, contents);
    const now = new Date().toISOString();
    const oldAssetId = randomUUID();
    const triggerName = `comic_binding_restore_${randomUUID().replaceAll("-", "")}`;
    const comics = new ComicRepository(dbCtx.handle.db);
    const seriesId = await comics.createSeries({
      title: `Comic CAS ${randomUUID()}`,
      startYear: 2026,
      publisher: null,
      monitored: true,
      monitorNewIssues: false,
    });
    const issueId = await comics.upsertIssue(seriesId, { issueIdentifier: "1", monitored: true });
    await dbCtx.handle.db
      .insertInto("file_assets")
      .values({
        id: oldAssetId,
        path: path.join(tmp, `missing-comic-${oldAssetId}.cbz`),
        size_bytes: 1,
        mtime: now,
        media_info: null,
        discovered_at: now,
        verified_at: now,
        missing_since: now,
        created_at: now,
        updated_at: now,
        device_id: `missing-comic-device-${oldAssetId}`,
        inode: `missing-comic-inode-${oldAssetId}`,
        link_count: 1,
        quick_hash: null,
        import_quality: null,
        post_processing_until: null,
      })
      .execute();
    await comics.linkIssueFile(issueId, oldAssetId);
    await replaceIntegrityReport([source]);
    const listed = await api("GET", "/workbench/unregistered-media");
    const candidate = (listed.json().candidates as { id: string; domain: string | null }[]).find(
      (item) => item.domain === "comic"
    )!;
    const targets = await api(
      "GET",
      `/workbench/unregistered-media/${encodeURIComponent(candidate.id)}/targets?query=comic`
    );
    expect(targets.json().targets).toContainEqual(
      expect.objectContaining({ id: issueId, replacesMissingAsset: true })
    );
    const beforeAssets = await dbCtx.handle.db.selectFrom("file_assets").select("id").execute();

    await sql
      .raw(
        `
        create trigger ${triggerName}
        after insert on file_assets
        when new.id <> '${oldAssetId}'
        begin
          update file_assets set missing_since = null where id = '${oldAssetId}';
        end
      `
      )
      .execute(dbCtx.handle.db);
    try {
      const rejected = await api(
        "POST",
        `/workbench/unregistered-media/${encodeURIComponent(candidate.id)}/bind`,
        { targetId: issueId }
      );
      expect(rejected.statusCode, rejected.body).toBe(409);
      expect(rejected.json().message ?? rejected.json().error).toMatch(/target changed|conflict/i);
      expect(
        await dbCtx.handle.db
          .selectFrom("comic_issues")
          .select("file_asset_id")
          .where("identity_id", "=", issueId)
          .executeTakeFirstOrThrow()
      ).toEqual({ file_asset_id: oldAssetId });
      expect((await dbCtx.handle.db.selectFrom("file_assets").select("id").execute()).length).toBe(
        beforeAssets.length
      );
      expect(readFileSync(source)).toEqual(contents);
    } finally {
      await sql.raw(`drop trigger if exists ${triggerName}`).execute(dbCtx.handle.db);
    }
  });

  it("rolls back a Comic binding when its opaque audit write fails", async () => {
    const root = libraryRoot("comic");
    const source = path.join(root, `Comic Audit ${randomUUID()}`, "Recovered Issue 1.cbz");
    const contents = Buffer.from("comic-audit-source-bytes");
    mkdirSync(path.dirname(source), { recursive: true });
    writeFileSync(source, contents);
    const triggerName = `comic_binding_audit_${randomUUID().replaceAll("-", "")}`;
    const comics = new ComicRepository(dbCtx.handle.db);
    const seriesId = await comics.createSeries({
      title: `Comic Audit ${randomUUID()}`,
      startYear: 2026,
      publisher: null,
      monitored: true,
      monitorNewIssues: false,
    });
    const issueId = await comics.upsertIssue(seriesId, { issueIdentifier: "1", monitored: true });
    await replaceIntegrityReport([source]);
    const listed = await api("GET", "/workbench/unregistered-media");
    const candidate = (listed.json().candidates as { id: string; domain: string | null }[]).find(
      (item) => item.domain === "comic"
    )!;
    const beforeAssets = await dbCtx.handle.db.selectFrom("file_assets").select("id").execute();

    await sql
      .raw(
        `
        create trigger ${triggerName}
        before insert on events
        when new.type = 'workbench.unregistered_media.bound'
        begin
          select raise(abort, 'comic audit refusal');
        end
      `
      )
      .execute(dbCtx.handle.db);
    try {
      const rejected = await api(
        "POST",
        `/workbench/unregistered-media/${encodeURIComponent(candidate.id)}/bind`,
        { targetId: issueId }
      );
      expect(rejected.statusCode, rejected.body).toBe(500);
      expect(
        await dbCtx.handle.db
          .selectFrom("comic_issues")
          .select(["file_asset_id", "wanted"])
          .where("identity_id", "=", issueId)
          .executeTakeFirstOrThrow()
      ).toEqual({ file_asset_id: null, wanted: 0 });
      expect((await dbCtx.handle.db.selectFrom("file_assets").select("id").execute()).length).toBe(
        beforeAssets.length
      );
      expect(readFileSync(source)).toEqual(contents);
    } finally {
      await sql.raw(`drop trigger if exists ${triggerName}`).execute(dbCtx.handle.db);
    }
  });

  it("binds Book evidence only to an explicit edition-pinned format target without changing bytes", async () => {
    const root = libraryRoot("book");
    const suffix = randomUUID();
    const source = path.join(root, `Book Binding ${suffix}`, "operator-selected.epub");
    const contents = Buffer.from("book-binding-source-bytes");
    mkdirSync(path.dirname(source), { recursive: true });
    writeFileSync(source, contents);

    const books = new BookRepository(dbCtx.handle.db);
    const authorId = await books.createAuthor({ name: `Book Recovery Author ${suffix}` });
    const workId = await books.addWork(authorId, { title: `Book Binding ${suffix}` });
    const editionId = await books.addEdition(workId, {
      kind: "ebook",
      isbn: "9780306406157",
      language: "en",
      editionName: "Recovery edition",
    });
    const otherEditionId = await books.addEdition(workId, {
      kind: "ebook",
      isbn: "9780000000002",
      language: "nl",
      editionName: "Other edition",
    });
    const wantedTargetId = randomUUID();
    const anyEditionTargetId = randomUUID();
    const activeTargetId = randomUUID();
    const missingTargetId = randomUUID();
    const activeAssetId = randomUUID();
    const missingAssetId = randomUUID();
    const now = new Date().toISOString();
    const missingPath = path.join(root, `Book Binding ${suffix}`, "missing-old.mobi");
    writeFileSync(missingPath, Buffer.from("x"));
    const missingIdentity = await statIdentity(missingPath);
    await insertTestFileAsset({
      id: activeAssetId,
      filePath: path.join(tmp, `active-book-${activeAssetId}.pdf`),
      missingSince: null,
    });
    await insertTestFileAsset({
      id: missingAssetId,
      filePath: missingPath,
      missingSince: null,
      deviceId: missingIdentity.deviceId,
      inode: missingIdentity.inode,
      sizeBytes: missingIdentity.sizeBytes,
      mtime: missingIdentity.mtime,
      linkCount: missingIdentity.linkCount,
    });
    await new OwnershipGraph(dbCtx.handle.db).ingestLibraryFile(
      missingAssetId,
      missingPath,
      missingIdentity
    );
    retireMissingFixture(missingPath);
    await dbCtx.handle.db
      .updateTable("file_assets")
      .set({ missing_since: now })
      .where("id", "=", missingAssetId)
      .execute();
    await dbCtx.handle.db
      .insertInto("edition_format_assets")
      .values([
        { edition_id: editionId, file_asset_id: activeAssetId, format: "pdf", part_number: null },
        {
          edition_id: editionId,
          file_asset_id: missingAssetId,
          format: "mobi",
          part_number: null,
        },
      ])
      .execute();
    await dbCtx.handle.db
      .insertInto("book_format_targets")
      .values([
        {
          id: wantedTargetId,
          work_identity_id: workId,
          edition_id: editionId,
          format: "epub",
          requirement: "required",
          monitored: 1,
          state: "wanted",
          fulfilled_asset_id: null,
          last_evaluated_at: now,
          created_at: now,
          updated_at: now,
        },
        {
          id: anyEditionTargetId,
          work_identity_id: workId,
          edition_id: null,
          format: "epub",
          requirement: "required",
          monitored: 1,
          state: "wanted",
          fulfilled_asset_id: null,
          last_evaluated_at: now,
          created_at: now,
          updated_at: now,
        },
        {
          id: activeTargetId,
          work_identity_id: workId,
          edition_id: editionId,
          format: "pdf",
          requirement: "required",
          monitored: 1,
          state: "fulfilled",
          fulfilled_asset_id: activeAssetId,
          last_evaluated_at: now,
          created_at: now,
          updated_at: now,
        },
        {
          id: missingTargetId,
          work_identity_id: workId,
          edition_id: editionId,
          format: "mobi",
          requirement: "optional",
          monitored: 1,
          state: "fulfilled",
          fulfilled_asset_id: missingAssetId,
          last_evaluated_at: now,
          created_at: now,
          updated_at: now,
        },
      ])
      .execute();
    // A target for another edition proves selection stays edition-pinned rather than Work-wide.
    await dbCtx.handle.db
      .insertInto("book_format_targets")
      .values({
        id: randomUUID(),
        work_identity_id: workId,
        edition_id: otherEditionId,
        format: "azw3",
        requirement: "optional",
        monitored: 1,
        state: "wanted",
        fulfilled_asset_id: null,
        last_evaluated_at: now,
        created_at: now,
        updated_at: now,
      })
      .execute();

    await replaceIntegrityReport([source]);
    const listed = await api("GET", "/workbench/unregistered-media");
    const candidate = (
      listed.json().candidates as { id: string; domain: string | null; status: string }[]
    ).find((item) => item.domain === "book" && item.status === "available");
    expect(candidate).toBeTruthy();
    const targets = await api(
      "GET",
      `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/targets?query=${encodeURIComponent(`Book Binding ${suffix}`)}`
    );
    expect(targets.statusCode, targets.body).toBe(200);
    expect(targets.json().targets).toContainEqual(
      expect.objectContaining({ id: wantedTargetId, replacesMissingAsset: false })
    );
    expect(targets.json().targets).toContainEqual(
      expect.objectContaining({ id: missingTargetId, replacesMissingAsset: true })
    );
    expect(targets.json().targets).not.toContainEqual(
      expect.objectContaining({ id: anyEditionTargetId })
    );
    expect(targets.json().targets).not.toContainEqual(
      expect.objectContaining({ id: activeTargetId })
    );
    expect(JSON.stringify(targets.json())).not.toContain(root);

    await api("PUT", "/operations/observe", { enabled: true });
    try {
      const blocked = await api(
        "POST",
        `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/bind`,
        { targetId: missingTargetId }
      );
      expect(blocked.statusCode, blocked.body).toBe(503);
      expect(blocked.json().code).toBe("EFFECT_DENIED");
    } finally {
      await api("PUT", "/operations/observe", { enabled: false });
    }

    const activeRejected = await api(
      "POST",
      `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/bind`,
      { targetId: activeTargetId }
    );
    expect(activeRejected.statusCode, activeRejected.body).toBe(409);

    const [identitiesBefore, plansBefore] = await Promise.all([
      dbCtx.handle.db.selectFrom("media_identities").select("id").execute(),
      dbCtx.handle.db.selectFrom("workbench_plans").select("id").execute(),
    ]);
    const bound = await api(
      "POST",
      `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/bind`,
      { targetId: missingTargetId }
    );
    expect(bound.statusCode, bound.body).toBe(200);
    expect(bound.json()).toMatchObject({
      status: "bound",
      domain: "book",
      mediaBytesMutated: false,
      replacedMissingAssetId: missingAssetId,
    });
    const retry = await api(
      "POST",
      `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/bind`,
      { targetId: missingTargetId }
    );
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json()).toMatchObject({ status: "already-bound", domain: "book" });

    const resultAssetId = bound.json().fileAssetId as string;
    const [target, formatAsset, oldClaim, newClaim, events] = await Promise.all([
      dbCtx.handle.db
        .selectFrom("book_format_targets")
        .select(["state", "fulfilled_asset_id"])
        .where("id", "=", missingTargetId)
        .executeTakeFirstOrThrow(),
      dbCtx.handle.db
        .selectFrom("edition_format_assets")
        .select(["edition_id", "format", "part_number"])
        .where("file_asset_id", "=", resultAssetId)
        .executeTakeFirstOrThrow(),
      dbCtx.handle.db
        .selectFrom("ownership_claims")
        .select("active")
        .where("owner_kind", "=", "library")
        .where("owner_ref", "=", missingAssetId)
        .executeTakeFirstOrThrow(),
      dbCtx.handle.db
        .selectFrom("ownership_claims")
        .select("active")
        .where("owner_kind", "=", "library")
        .where("owner_ref", "=", resultAssetId)
        .executeTakeFirstOrThrow(),
      dbCtx.handle.db
        .selectFrom("events")
        .select(["payload", "resource_ref"])
        .where("type", "=", "workbench.unregistered_media.bound")
        .where("resource_ref", "=", `book:${missingTargetId}`)
        .execute(),
    ]);
    expect(target).toEqual({ state: "fulfilled", fulfilled_asset_id: resultAssetId });
    expect(formatAsset).toEqual({ edition_id: editionId, format: "mobi", part_number: null });
    expect(oldClaim.active).toBe(0);
    expect(newClaim.active).toBe(1);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain(source);
    expect(
      (await dbCtx.handle.db.selectFrom("media_identities").select("id").execute()).length
    ).toBe(identitiesBefore.length);
    expect(
      (await dbCtx.handle.db.selectFrom("workbench_plans").select("id").execute()).length
    ).toBe(plansBefore.length);
    expect(readFileSync(source)).toEqual(contents);
  });

  it("does not overwrite a Book format target whose missing asset is restored during binding", async () => {
    const root = libraryRoot("book");
    const suffix = randomUUID();
    const source = path.join(root, `Book CAS ${suffix}`, "recovery.epub");
    const contents = Buffer.from("book-cas-source-bytes");
    mkdirSync(path.dirname(source), { recursive: true });
    writeFileSync(source, contents);
    const books = new BookRepository(dbCtx.handle.db);
    const authorId = await books.createAuthor({ name: `Book CAS Author ${suffix}` });
    const workId = await books.addWork(authorId, { title: `Book CAS ${suffix}` });
    const editionId = await books.addEdition(workId, { kind: "ebook", language: "en" });
    const targetId = randomUUID();
    const oldAssetId = randomUUID();
    const now = new Date().toISOString();
    await insertTestFileAsset({
      id: oldAssetId,
      filePath: path.join(tmp, `missing-book-${oldAssetId}.epub`),
      missingSince: now,
    });
    await dbCtx.handle.db
      .insertInto("edition_format_assets")
      .values({
        edition_id: editionId,
        file_asset_id: oldAssetId,
        format: "epub",
        part_number: null,
      })
      .execute();
    await dbCtx.handle.db
      .insertInto("book_format_targets")
      .values({
        id: targetId,
        work_identity_id: workId,
        edition_id: editionId,
        format: "epub",
        requirement: "required",
        monitored: 1,
        state: "fulfilled",
        fulfilled_asset_id: oldAssetId,
        last_evaluated_at: now,
        created_at: now,
        updated_at: now,
      })
      .execute();
    await replaceIntegrityReport([source]);
    const listed = await api("GET", "/workbench/unregistered-media");
    const candidate = (listed.json().candidates as { id: string; domain: string | null }[]).find(
      (item) => item.domain === "book"
    )!;
    const targets = await api(
      "GET",
      `/workbench/unregistered-media/${encodeURIComponent(candidate.id)}/targets?query=${encodeURIComponent(`Book CAS ${suffix}`)}`
    );
    expect(targets.json().targets).toContainEqual(
      expect.objectContaining({ id: targetId, replacesMissingAsset: true })
    );
    const beforeAssets = await dbCtx.handle.db.selectFrom("file_assets").select("id").execute();
    const triggerName = `book_binding_restore_${randomUUID().replaceAll("-", "")}`;
    await sql
      .raw(
        `
        create trigger ${triggerName}
        after insert on file_assets
        when new.id <> '${oldAssetId}'
        begin
          update file_assets set missing_since = null where id = '${oldAssetId}';
        end
      `
      )
      .execute(dbCtx.handle.db);
    try {
      const rejected = await api(
        "POST",
        `/workbench/unregistered-media/${encodeURIComponent(candidate.id)}/bind`,
        { targetId }
      );
      expect(rejected.statusCode, rejected.body).toBe(409);
      expect(rejected.json().message ?? rejected.json().error).toMatch(/target changed|conflict/i);
      expect(
        await dbCtx.handle.db
          .selectFrom("book_format_targets")
          .select(["state", "fulfilled_asset_id"])
          .where("id", "=", targetId)
          .executeTakeFirstOrThrow()
      ).toEqual({ state: "fulfilled", fulfilled_asset_id: oldAssetId });
      expect(
        await dbCtx.handle.db
          .selectFrom("file_assets")
          .select("missing_since")
          .where("id", "=", oldAssetId)
          .executeTakeFirstOrThrow()
      ).toEqual({ missing_since: now });
      expect((await dbCtx.handle.db.selectFrom("file_assets").select("id").execute()).length).toBe(
        beforeAssets.length
      );
      expect(readFileSync(source)).toEqual(contents);
    } finally {
      await sql.raw(`drop trigger if exists ${triggerName}`).execute(dbCtx.handle.db);
    }
  });

  it("rolls back a Book format binding when its opaque audit write fails", async () => {
    const root = libraryRoot("book");
    const suffix = randomUUID();
    const source = path.join(root, `Book Audit ${suffix}`, "recovery.pdf");
    const contents = Buffer.from("book-audit-source-bytes");
    mkdirSync(path.dirname(source), { recursive: true });
    writeFileSync(source, contents);
    const books = new BookRepository(dbCtx.handle.db);
    const authorId = await books.createAuthor({ name: `Book Audit Author ${suffix}` });
    const workId = await books.addWork(authorId, { title: `Book Audit ${suffix}` });
    const editionId = await books.addEdition(workId, { kind: "ebook", language: "en" });
    const targetId = randomUUID();
    const now = new Date().toISOString();
    await dbCtx.handle.db
      .insertInto("book_format_targets")
      .values({
        id: targetId,
        work_identity_id: workId,
        edition_id: editionId,
        format: "pdf",
        requirement: "required",
        monitored: 1,
        state: "wanted",
        fulfilled_asset_id: null,
        last_evaluated_at: now,
        created_at: now,
        updated_at: now,
      })
      .execute();
    await replaceIntegrityReport([source]);
    const listed = await api("GET", "/workbench/unregistered-media");
    const candidate = (listed.json().candidates as { id: string; domain: string | null }[]).find(
      (item) => item.domain === "book"
    )!;
    const beforeAssets = await dbCtx.handle.db.selectFrom("file_assets").select("id").execute();
    const triggerName = `book_binding_audit_${randomUUID().replaceAll("-", "")}`;
    await sql
      .raw(
        `
        create trigger ${triggerName}
        before insert on events
        when new.type = 'workbench.unregistered_media.bound'
        begin
          select raise(abort, 'book audit refusal');
        end
      `
      )
      .execute(dbCtx.handle.db);
    try {
      const rejected = await api(
        "POST",
        `/workbench/unregistered-media/${encodeURIComponent(candidate.id)}/bind`,
        { targetId }
      );
      expect(rejected.statusCode, rejected.body).toBe(500);
      expect(
        await dbCtx.handle.db
          .selectFrom("book_format_targets")
          .select(["state", "fulfilled_asset_id"])
          .where("id", "=", targetId)
          .executeTakeFirstOrThrow()
      ).toEqual({ state: "wanted", fulfilled_asset_id: null });
      expect(
        await dbCtx.handle.db
          .selectFrom("edition_format_assets")
          .select("file_asset_id")
          .where("edition_id", "=", editionId)
          .execute()
      ).toHaveLength(0);
      expect((await dbCtx.handle.db.selectFrom("file_assets").select("id").execute()).length).toBe(
        beforeAssets.length
      );
      expect(readFileSync(source)).toEqual(contents);
    } finally {
      await sql.raw(`drop trigger if exists ${triggerName}`).execute(dbCtx.handle.db);
    }
  });

  it("refuses a changed review-only source before any recovery binding is written", async () => {
    const podcastRoot = libraryRoot("podcast");
    const source = path.join(podcastRoot, "Stale Recovery", "2026-09-14 - stale.mp3");
    mkdirSync(path.dirname(source), { recursive: true });
    writeFileSync(source, Buffer.from("before-binding-evidence"));
    const podcasts = new PodcastRepository(dbCtx.handle.db);
    const showId = await podcasts.createShow({
      feedUrl: `https://example.test/stale-${randomUUID()}.xml`,
      meta: {
        title: "Stale Recovery",
        author: null,
        description: null,
        imageUrl: null,
        language: null,
        link: null,
        categories: [],
        explicit: null,
        podcastGuid: null,
        extras: { persons: [], funding: [], liveItems: [] },
      },
    });
    const episodeId = await podcasts.upsertEpisode(showId, {
      guid: `stale-${randomUUID()}`,
      title: "Stale evidence",
      enclosureUrl: null,
      enclosureType: null,
      enclosureLength: null,
      publishedAt: null,
      durationSeconds: null,
      season: null,
      episode: null,
      episodeType: null,
      description: null,
      imageUrl: null,
      link: null,
      chaptersUrl: null,
      transcriptUrl: null,
      extras: { persons: [], alternateEnclosures: [] },
    });
    await replaceIntegrityReport([source]);
    const listed = await api("GET", "/workbench/unregistered-media");
    const candidate = (listed.json().candidates as { id: string; status: string }[]).find(
      (item) => item.status === "available"
    )!;
    const beforeAssets = await dbCtx.handle.db.selectFrom("file_assets").select("id").execute();
    writeFileSync(source, Buffer.from("after-the-evidence-was-selected-and-is-no-longer-valid"));

    const rejected = await api(
      "POST",
      `/workbench/unregistered-media/${encodeURIComponent(candidate.id)}/bind`,
      { targetId: episodeId }
    );
    expect(rejected.statusCode, rejected.body).toBe(409);
    expect(rejected.json().message ?? rejected.json().error).toMatch(
      /evidence changed|evidence cannot/i
    );
    expect(
      await dbCtx.handle.db
        .selectFrom("podcast_episodes")
        .select("file_asset_id")
        .where("identity_id", "=", episodeId)
        .executeTakeFirstOrThrow()
    ).toEqual({ file_asset_id: null });
    expect((await dbCtx.handle.db.selectFrom("file_assets").select("id").execute()).length).toBe(
      beforeAssets.length
    );
    expect(readFileSync(source)).toEqual(
      Buffer.from("after-the-evidence-was-selected-and-is-no-longer-valid")
    );
  });

  it("rejects an externally redirected hardlink before recovery binding can claim it", async () => {
    const root = runtime.workbench
      .roots()
      .find((item) => item.kind === "library" && item.domain === "podcast")!;
    const sourceDir = path.join(root.path, `Containment Race ${randomUUID()}`);
    const movedDir = `${sourceDir}-moved`;
    const source = path.join(sourceDir, "same-physical-source.mp3");
    const outside = mkdtempSync(path.join(tmpdir(), "mediarr-binding-outside-"));
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(source, Buffer.from("contained-source-bytes"));
    const identity = await statIdentity(source);

    const podcasts = new PodcastRepository(dbCtx.handle.db);
    const showId = await podcasts.createShow({
      feedUrl: `https://example.test/containment-${randomUUID()}.xml`,
      meta: {
        title: "Containment Race",
        author: null,
        description: null,
        imageUrl: null,
        language: null,
        link: null,
        categories: [],
        explicit: null,
        podcastGuid: null,
        extras: { persons: [], funding: [], liveItems: [] },
      },
    });
    const episodeId = await podcasts.upsertEpisode(showId, {
      guid: `containment-${randomUUID()}`,
      title: "Must remain unbound",
      enclosureUrl: null,
      enclosureType: null,
      enclosureLength: null,
      publishedAt: null,
      durationSeconds: null,
      season: null,
      episode: null,
      episodeType: null,
      description: null,
      imageUrl: null,
      link: null,
      chaptersUrl: null,
      transcriptUrl: null,
      extras: { persons: [], alternateEnclosures: [] },
    });
    const candidate = {
      id: randomUUID(),
      status: "available" as const,
      path: source,
      rootId: root.id,
      domain: "podcast" as const,
      relativePath: path.relative(root.path, source).split(path.sep).join("/"),
      sizeBytes: identity.sizeBytes,
      mtime: identity.mtime,
      deviceId: identity.deviceId,
      inode: identity.inode,
      reason: null,
    };
    const beforeAssets = await dbCtx.handle.db.selectFrom("file_assets").select("id").execute();

    try {
      // Preserve the exact physical tuple, so final-component lstat/stat alone would accept the
      // redirected regular file. A junction/symlink to an unregistered directory must still fail.
      linkSync(source, path.join(outside, "same-physical-source.mp3"));
      renameSync(sourceDir, movedDir);
      try {
        symlinkSync(outside, sourceDir, "junction");
      } catch {
        renameSync(movedDir, sourceDir);
        return; // Some Windows test hosts do not permit directory links.
      }

      const binding = new UnregisteredMediaBindingService(dbCtx.handle.db, () =>
        runtime.workbench.roots()
      );
      await expect(binding.bind(candidate, episodeId)).rejects.toMatchObject({
        code: "BINDING_CANDIDATE_STALE",
      });
      expect(
        await dbCtx.handle.db
          .selectFrom("podcast_episodes")
          .select("file_asset_id")
          .where("identity_id", "=", episodeId)
          .executeTakeFirstOrThrow()
      ).toEqual({ file_asset_id: null });
      expect((await dbCtx.handle.db.selectFrom("file_assets").select("id").execute()).length).toBe(
        beforeAssets.length
      );
    } finally {
      try {
        unlinkSync(sourceDir);
      } catch {
        if (existsSync(sourceDir)) rmSync(sourceDir, { recursive: true, force: true });
      }
      if (existsSync(movedDir)) rmSync(movedDir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("does not overwrite a target restored after missing eligibility was selected", async () => {
    const podcastRoot = libraryRoot("podcast");
    const source = path.join(podcastRoot, `CAS Fence ${randomUUID()}`, "recovered.mp3");
    mkdirSync(path.dirname(source), { recursive: true });
    writeFileSync(source, Buffer.from("cas-fence-source"));
    const now = new Date().toISOString();
    const oldAssetId = randomUUID();
    const triggerName = `unregistered_binding_restore_${randomUUID().replaceAll("-", "")}`;

    const podcasts = new PodcastRepository(dbCtx.handle.db);
    const showId = await podcasts.createShow({
      feedUrl: `https://example.test/cas-fence-${randomUUID()}.xml`,
      meta: {
        title: "CAS Fence",
        author: null,
        description: null,
        imageUrl: null,
        language: null,
        link: null,
        categories: [],
        explicit: null,
        podcastGuid: null,
        extras: { persons: [], funding: [], liveItems: [] },
      },
    });
    const episodeId = await podcasts.upsertEpisode(showId, {
      guid: `cas-fence-${randomUUID()}`,
      title: "Restored concurrently",
      enclosureUrl: null,
      enclosureType: null,
      enclosureLength: null,
      publishedAt: null,
      durationSeconds: null,
      season: null,
      episode: null,
      episodeType: null,
      description: null,
      imageUrl: null,
      link: null,
      chaptersUrl: null,
      transcriptUrl: null,
      extras: { persons: [], alternateEnclosures: [] },
    });
    await dbCtx.handle.db
      .insertInto("file_assets")
      .values({
        id: oldAssetId,
        path: path.join(tmp, `missing-cas-fence-${oldAssetId}.mp3`),
        size_bytes: 1,
        mtime: now,
        media_info: null,
        discovered_at: now,
        verified_at: now,
        missing_since: now,
        created_at: now,
        updated_at: now,
        device_id: `missing-device-${oldAssetId}`,
        inode: `missing-inode-${oldAssetId}`,
        link_count: 1,
        quick_hash: null,
        import_quality: null,
        post_processing_until: null,
      })
      .execute();
    await dbCtx.handle.db
      .updateTable("podcast_episodes")
      .set({ file_asset_id: oldAssetId })
      .where("identity_id", "=", episodeId)
      .execute();
    await replaceIntegrityReport([source]);
    const listed = await api("GET", "/workbench/unregistered-media");
    const candidate = (listed.json().candidates as { id: string; status: string }[]).find(
      (item) => item.status === "available"
    )!;
    const beforeAssets = await dbCtx.handle.db.selectFrom("file_assets").select("id").execute();

    // The trigger models the independent repair path that restores the old asset between target
    // selection and the attachment CAS. Its generated name and UUID literal are fixture-only.
    await sql
      .raw(
        `
        create trigger ${triggerName}
        after insert on file_assets
        when new.id <> '${oldAssetId}'
        begin
          update file_assets set missing_since = null where id = '${oldAssetId}';
        end
      `
      )
      .execute(dbCtx.handle.db);
    try {
      const rejected = await api(
        "POST",
        `/workbench/unregistered-media/${encodeURIComponent(candidate.id)}/bind`,
        { targetId: episodeId }
      );
      expect(rejected.statusCode, rejected.body).toBe(409);
      expect(rejected.json().message ?? rejected.json().error).toMatch(/target changed|conflict/i);
      expect(
        await dbCtx.handle.db
          .selectFrom("podcast_episodes")
          .select("file_asset_id")
          .where("identity_id", "=", episodeId)
          .executeTakeFirstOrThrow()
      ).toEqual({ file_asset_id: oldAssetId });
      expect(
        await dbCtx.handle.db
          .selectFrom("file_assets")
          .select("missing_since")
          .where("id", "=", oldAssetId)
          .executeTakeFirstOrThrow()
      ).toMatchObject({ missing_since: now });
      expect((await dbCtx.handle.db.selectFrom("file_assets").select("id").execute()).length).toBe(
        beforeAssets.length
      );
      expect(readFileSync(source)).toEqual(Buffer.from("cas-fence-source"));
    } finally {
      await sql.raw(`drop trigger if exists ${triggerName}`).execute(dbCtx.handle.db);
    }
  });

  it("binds Music evidence to one explicit eligible track while preserving linked siblings and bytes", async () => {
    const root = libraryRoot("music");
    const suffix = randomUUID();
    const source = path.join(root, `Music Recovery ${suffix}`, "03 - Recovered.flac");
    const contents = Buffer.from("music-binding-source-bytes");
    mkdirSync(path.dirname(source), { recursive: true });
    writeFileSync(source, contents);

    const music = new MusicRepository(dbCtx.handle.db);
    const artistId = await music.createArtist({ name: `Recovery Artist ${suffix}` });
    const album = await music.addAlbum(artistId, {
      title: `Music Recovery ${suffix}`,
      releaseYear: 2026,
      editionName: "Recovery edition",
      tracks: [
        { disc: 1, track: 1, title: "Unbound target" },
        { disc: 1, track: 2, title: "Current target" },
        { disc: 1, track: 3, title: "Missing target" },
        { disc: 1, track: 4, title: "Linked sibling" },
        { disc: 1, track: 5, title: "Ambiguous target" },
      ],
    });
    expect(album.trackIds).toHaveLength(5);
    const [unboundTrackId, activeTrackId, recoveryTrackId, siblingTrackId, ambiguousTrackId] =
      album.trackIds as [string, string, string, string, string];
    const now = new Date().toISOString();
    const activeAssetId = randomUUID();
    const missingAssetId = randomUUID();
    const ambiguousAssetIds = [randomUUID(), randomUUID()];
    const missingPath = path.join(root, `Music Recovery ${suffix}`, "missing-shared.flac");
    writeFileSync(missingPath, Buffer.from("shared-missing-bytes"));
    const missingIdentity = await statIdentity(missingPath);
    await insertTestFileAsset({
      id: activeAssetId,
      filePath: path.join(tmp, `active-music-${activeAssetId}.flac`),
      missingSince: null,
    });
    await insertTestFileAsset({
      id: missingAssetId,
      filePath: missingPath,
      missingSince: null,
      deviceId: missingIdentity.deviceId,
      inode: missingIdentity.inode,
      sizeBytes: missingIdentity.sizeBytes,
      mtime: missingIdentity.mtime,
      linkCount: missingIdentity.linkCount,
    });
    for (const assetId of ambiguousAssetIds) {
      await insertTestFileAsset({
        id: assetId,
        filePath: path.join(tmp, `ambiguous-music-${assetId}.flac`),
        missingSince: now,
      });
    }
    await new OwnershipGraph(dbCtx.handle.db).ingestLibraryFile(
      missingAssetId,
      missingPath,
      missingIdentity
    );
    retireMissingFixture(missingPath);
    await dbCtx.handle.db
      .updateTable("file_assets")
      .set({ missing_since: now })
      .where("id", "=", missingAssetId)
      .execute();
    await music.mapFileToTracks(activeAssetId, [activeTrackId]);
    await music.mapFileToTracks(missingAssetId, [recoveryTrackId, siblingTrackId]);
    for (const assetId of ambiguousAssetIds)
      await music.mapFileToTracks(assetId, [ambiguousTrackId]);

    await replaceIntegrityReport([source]);
    const listed = await api("GET", "/workbench/unregistered-media");
    const candidate = (
      listed.json().candidates as { id: string; domain: string | null; status: string }[]
    ).find((item) => item.domain === "music" && item.status === "available");
    expect(candidate).toBeTruthy();
    const targets = await api(
      "GET",
      `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/targets?query=${encodeURIComponent(`Music Recovery ${suffix}`)}`
    );
    expect(targets.statusCode, targets.body).toBe(200);
    expect(targets.json().targets).toContainEqual(
      expect.objectContaining({ id: unboundTrackId, replacesMissingAsset: false })
    );
    expect(targets.json().targets).toContainEqual(
      expect.objectContaining({ id: recoveryTrackId, replacesMissingAsset: true })
    );
    expect(targets.json().targets).not.toContainEqual(
      expect.objectContaining({ id: activeTrackId })
    );
    expect(targets.json().targets).not.toContainEqual(
      expect.objectContaining({ id: ambiguousTrackId })
    );
    expect(JSON.stringify(targets.json())).not.toContain(root);

    await api("PUT", "/operations/observe", { enabled: true });
    try {
      const blocked = await api(
        "POST",
        `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/bind`,
        { targetId: recoveryTrackId }
      );
      expect(blocked.statusCode, blocked.body).toBe(503);
      expect(blocked.json().code).toBe("EFFECT_DENIED");
    } finally {
      await api("PUT", "/operations/observe", { enabled: false });
    }

    for (const ineligibleTrackId of [activeTrackId, ambiguousTrackId]) {
      const rejected = await api(
        "POST",
        `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/bind`,
        { targetId: ineligibleTrackId }
      );
      expect(rejected.statusCode, rejected.body).toBe(409);
    }

    const [identitiesBefore, plansBefore, jobsBefore, assetsBefore] = await Promise.all([
      dbCtx.handle.db.selectFrom("media_identities").select("id").execute(),
      dbCtx.handle.db.selectFrom("workbench_plans").select("id").execute(),
      dbCtx.handle.db.selectFrom("jobs").select("id").execute(),
      dbCtx.handle.db.selectFrom("file_assets").select("id").execute(),
    ]);
    // A historical claim with this tuple must still block binding: fixture isolation
    // must not be confused with permission to ignore recycled/ambiguous identities.
    const sourceIdentity = await statIdentity(source);
    const unexpectedClaims = await dbCtx.handle.db
      .selectFrom("file_assets")
      .select(["id", "path", "missing_since"])
      .where("device_id", "=", sourceIdentity.deviceId)
      .where("inode", "=", sourceIdentity.inode)
      .execute();
    expect(unexpectedClaims, JSON.stringify(unexpectedClaims)).toEqual([]);
    const conflictingAssetId = randomUUID();
    await insertTestFileAsset({
      id: conflictingAssetId,
      filePath: path.join(tmp, `historical-physical-${conflictingAssetId}.flac`),
      missingSince: now,
      deviceId: sourceIdentity.deviceId,
      inode: sourceIdentity.inode,
      sizeBytes: sourceIdentity.sizeBytes,
      mtime: sourceIdentity.mtime,
      linkCount: sourceIdentity.linkCount,
    });
    try {
      const collision = await api(
        "POST",
        `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/bind`,
        { targetId: recoveryTrackId }
      );
      expect(collision.statusCode, collision.body).toBe(409);
      expect(collision.json().message).toContain("BINDING_PHYSICAL_CONFLICT");
      expect(readFileSync(source)).toEqual(contents);
    } finally {
      await dbCtx.handle.db
        .deleteFrom("file_assets")
        .where("id", "=", conflictingAssetId)
        .execute();
    }
    const bound = await api(
      "POST",
      `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/bind`,
      { targetId: recoveryTrackId }
    );
    expect(bound.statusCode, bound.body).toBe(200);
    expect(bound.json()).toMatchObject({
      status: "bound",
      domain: "music",
      mediaBytesMutated: false,
      replacedMissingAssetId: missingAssetId,
    });
    const retry = await api(
      "POST",
      `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/bind`,
      { targetId: recoveryTrackId }
    );
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json()).toMatchObject({ status: "already-bound", domain: "music" });

    const newAssetId = bound.json().fileAssetId as string;
    const [recoveryMappings, siblingMappings, ambiguousMappings, oldClaim, newClaim, events] =
      await Promise.all([
        dbCtx.handle.db
          .selectFrom("track_file_mappings")
          .select("file_asset_id")
          .where("track_id", "=", recoveryTrackId)
          .execute(),
        dbCtx.handle.db
          .selectFrom("track_file_mappings")
          .select("file_asset_id")
          .where("track_id", "=", siblingTrackId)
          .execute(),
        dbCtx.handle.db
          .selectFrom("track_file_mappings")
          .select("file_asset_id")
          .where("track_id", "=", ambiguousTrackId)
          .orderBy("file_asset_id")
          .execute(),
        dbCtx.handle.db
          .selectFrom("ownership_claims")
          .select("active")
          .where("owner_kind", "=", "library")
          .where("owner_ref", "=", missingAssetId)
          .executeTakeFirstOrThrow(),
        dbCtx.handle.db
          .selectFrom("ownership_claims")
          .select("active")
          .where("owner_kind", "=", "library")
          .where("owner_ref", "=", newAssetId)
          .executeTakeFirstOrThrow(),
        dbCtx.handle.db
          .selectFrom("events")
          .select(["payload", "resource_ref"])
          .where("type", "=", "workbench.unregistered_media.bound")
          .where("resource_ref", "=", `music:${recoveryTrackId}`)
          .execute(),
      ]);
    expect(recoveryMappings).toEqual([{ file_asset_id: newAssetId }]);
    expect(siblingMappings).toEqual([{ file_asset_id: missingAssetId }]);
    expect(ambiguousMappings.map((mapping) => mapping.file_asset_id)).toEqual(
      [...ambiguousAssetIds].sort()
    );
    expect(oldClaim.active).toBe(1);
    expect(newClaim.active).toBe(1);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain(source);
    expect((await dbCtx.handle.db.selectFrom("file_assets").select("id").execute()).length).toBe(
      assetsBefore.length + 1
    );
    expect(
      (await dbCtx.handle.db.selectFrom("media_identities").select("id").execute()).length
    ).toBe(identitiesBefore.length);
    expect(
      (await dbCtx.handle.db.selectFrom("workbench_plans").select("id").execute()).length
    ).toBe(plansBefore.length);
    expect((await dbCtx.handle.db.selectFrom("jobs").select("id").execute()).length).toBe(
      jobsBefore.length
    );
    expect(readFileSync(source)).toEqual(contents);
  });

  it("does not overwrite a Music track whose missing mapping becomes current during the binding CAS", async () => {
    const root = libraryRoot("music");
    const suffix = randomUUID();
    const source = path.join(root, `Music CAS ${suffix}`, "recovery.flac");
    const contents = Buffer.from("music-cas-source-bytes");
    mkdirSync(path.dirname(source), { recursive: true });
    writeFileSync(source, contents);
    const music = new MusicRepository(dbCtx.handle.db);
    const artistId = await music.createArtist({ name: `Music CAS Artist ${suffix}` });
    const { trackIds } = await music.addAlbum(artistId, {
      title: `Music CAS ${suffix}`,
      tracks: [{ disc: 1, track: 1, title: "Recovered track" }],
    });
    const trackId = trackIds[0]!;
    const oldAssetId = randomUUID();
    const now = new Date().toISOString();
    await insertTestFileAsset({
      id: oldAssetId,
      filePath: path.join(tmp, `missing-music-${oldAssetId}.flac`),
      missingSince: now,
    });
    await music.mapFileToTracks(oldAssetId, [trackId]);
    await replaceIntegrityReport([source]);
    const listed = await api("GET", "/workbench/unregistered-media");
    const candidate = (listed.json().candidates as { id: string; domain: string | null }[]).find(
      (item) => item.domain === "music"
    )!;
    const beforeAssets = await dbCtx.handle.db.selectFrom("file_assets").select("id").execute();
    const triggerName = `music_binding_restore_${randomUUID().replaceAll("-", "")}`;
    await sql
      .raw(
        `
        create trigger ${triggerName}
        after insert on file_assets
        when new.id <> '${oldAssetId}'
        begin
          update file_assets set missing_since = null where id = '${oldAssetId}';
        end
      `
      )
      .execute(dbCtx.handle.db);
    try {
      const rejected = await api(
        "POST",
        `/workbench/unregistered-media/${encodeURIComponent(candidate.id)}/bind`,
        { targetId: trackId }
      );
      expect(rejected.statusCode, rejected.body).toBe(409);
      expect(rejected.json().message ?? rejected.json().error).toMatch(/target changed|conflict/i);
      expect(
        await dbCtx.handle.db
          .selectFrom("track_file_mappings")
          .select("file_asset_id")
          .where("track_id", "=", trackId)
          .execute()
      ).toEqual([{ file_asset_id: oldAssetId }]);
      expect(
        await dbCtx.handle.db
          .selectFrom("file_assets")
          .select("missing_since")
          .where("id", "=", oldAssetId)
          .executeTakeFirstOrThrow()
      ).toEqual({ missing_since: now });
      expect((await dbCtx.handle.db.selectFrom("file_assets").select("id").execute()).length).toBe(
        beforeAssets.length
      );
      expect(readFileSync(source)).toEqual(contents);
    } finally {
      await sql.raw(`drop trigger if exists ${triggerName}`).execute(dbCtx.handle.db);
    }
  });

  it("rolls back a Music track binding when its opaque audit write fails", async () => {
    const root = libraryRoot("music");
    const suffix = randomUUID();
    const source = path.join(root, `Music Audit ${suffix}`, "recovery.flac");
    const contents = Buffer.from("music-audit-source-bytes");
    mkdirSync(path.dirname(source), { recursive: true });
    writeFileSync(source, contents);
    const music = new MusicRepository(dbCtx.handle.db);
    const artistId = await music.createArtist({ name: `Music Audit Artist ${suffix}` });
    const { trackIds } = await music.addAlbum(artistId, {
      title: `Music Audit ${suffix}`,
      tracks: [{ disc: 1, track: 1, title: "Recovered track" }],
    });
    const trackId = trackIds[0]!;
    await replaceIntegrityReport([source]);
    const listed = await api("GET", "/workbench/unregistered-media");
    const candidate = (listed.json().candidates as { id: string; domain: string | null }[]).find(
      (item) => item.domain === "music"
    )!;
    const reportBeforeBinding = await dbCtx.handle.db
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", "integrity.lastReport")
      .executeTakeFirst();
    const [beforeAssets, beforeClaims] = await Promise.all([
      dbCtx.handle.db.selectFrom("file_assets").select("id").execute(),
      dbCtx.handle.db.selectFrom("ownership_claims").select("id").execute(),
    ]);
    const triggerName = `music_binding_audit_${randomUUID().replaceAll("-", "")}`;
    await sql
      .raw(
        `
        create trigger ${triggerName}
        before insert on events
        when new.type = 'workbench.unregistered_media.bound'
        begin
          select raise(abort, 'music audit refusal');
        end
      `
      )
      .execute(dbCtx.handle.db);
    try {
      const rejected = await api(
        "POST",
        `/workbench/unregistered-media/${encodeURIComponent(candidate.id)}/bind`,
        { targetId: trackId }
      );
      if (rejected.statusCode !== 500) {
        try {
          console.error(
            JSON.stringify({
              diagnostic: "music-binding-audit-candidate",
              expectedRelativePath: path.relative(root, source),
              candidatesBeforeBinding: listed.json(),
              reportBeforeBinding,
              candidatesAfterBinding: (await api("GET", "/workbench/unregistered-media")).json(),
              reportAfterBinding: await dbCtx.handle.db
                .selectFrom("app_settings")
                .select("value")
                .where("key", "=", "integrity.lastReport")
                .executeTakeFirst(),
              sourceIdentity: await statIdentity(source),
            })
          );
        } catch {
          console.error("Music binding diagnostic state unavailable; retaining status assertion");
        }
      }
      expect(rejected.statusCode, rejected.body).toBe(500);
      expect(
        await dbCtx.handle.db
          .selectFrom("track_file_mappings")
          .select("file_asset_id")
          .where("track_id", "=", trackId)
          .execute()
      ).toHaveLength(0);
      expect((await dbCtx.handle.db.selectFrom("file_assets").select("id").execute()).length).toBe(
        beforeAssets.length
      );
      expect(
        (await dbCtx.handle.db.selectFrom("ownership_claims").select("id").execute()).length
      ).toBe(beforeClaims.length);
      expect(readFileSync(source)).toEqual(contents);
    } finally {
      await sql.raw(`drop trigger if exists ${triggerName}`).execute(dbCtx.handle.db);
    }
  });

  it("refuses a previously selected finding after its file identity changes", async () => {
    const movieRoot = movieLibraryRoot();
    const observedPath = path.join(
      movieRoot,
      "Changed Evidence (2024)",
      "Changed.Evidence.2024.mkv"
    );
    mkdirSync(path.dirname(observedPath), { recursive: true });
    writeFileSync(observedPath, Buffer.from("before"));
    await replaceIntegrityReport([observedPath]);

    const listed = await api("GET", "/workbench/unregistered-media");
    expect(listed.statusCode, listed.body).toBe(200);
    const candidate = (listed.json().candidates as { id: string; status: string }[]).find(
      (item) => item.status === "available"
    );
    expect(candidate).toBeTruthy();

    writeFileSync(observedPath, Buffer.from("after-the-evidence-was-selected"));
    const rejected = await api("POST", "/workbench/unregistered-media/analyze", {
      candidateIds: [candidate!.id],
    });
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json().message ?? rejected.json().error).toMatch(/evidence changed/i);
    expect(readFileSync(observedPath)).toEqual(Buffer.from("after-the-evidence-was-selected"));
  });
});

describe("workbench: deterministic DB-only Restore/Rebuild", () => {
  it("dry-runs and then applies a combined presence + ownership repair without touching media bytes", async () => {
    const movieRoot = runtime.workbench
      .roots()
      .find((root) => root.kind === "library" && root.domain === "movie")!.path;
    mkdirSync(movieRoot, { recursive: true });
    const filePath = path.join(movieRoot, "repair-present.mkv");
    const original = Buffer.from("repair-media-bytes");
    writeFileSync(filePath, original);
    const now = new Date().toISOString();
    const identity = await statIdentity(filePath);
    const movies = new MovieRepository(dbCtx.handle.db);
    const movieId = await movies.create({ title: "Registered repair fixture" });
    const edition = await dbCtx.handle.db
      .selectFrom("movie_editions")
      .select("id")
      .where("movie_identity_id", "=", movieId)
      .executeTakeFirstOrThrow();
    await dbCtx.handle.db
      .insertInto("file_assets")
      .values({
        id: "repair-fa-e2e",
        path: filePath,
        size_bytes: identity.sizeBytes,
        mtime: identity.mtime,
        media_info: null,
        discovered_at: now,
        verified_at: null,
        missing_since: now,
        created_at: now,
        updated_at: now,
        device_id: identity.deviceId,
        inode: identity.inode,
        link_count: identity.linkCount,
        quick_hash: await quickHash(filePath),
        import_quality: null,
        post_processing_until: null,
      })
      .execute();
    await movies.attachFile(edition.id, "repair-fa-e2e");

    const listed = await api("GET", "/workbench/repairs?mode=all&limit=100");
    expect(listed.statusCode).toBe(200);
    const candidate = (
      listed.json().candidates as {
        id: string;
        kind: string;
        actionable: boolean;
        mediaBytesMutated: boolean;
      }[]
    ).find((item) => item.kind === "restore_and_rebuild");
    expect(candidate).toMatchObject({
      kind: "restore_and_rebuild",
      actionable: true,
      mediaBytesMutated: false,
    });

    await api("PUT", "/operations/observe", { enabled: true });
    try {
      const preview = await api("POST", "/workbench/repairs/preview", {
        candidateIds: [candidate!.id],
      });
      expect(preview.statusCode, preview.body).toBe(200);
      expect(preview.json()).toMatchObject({
        dryRun: true,
        mediaBytesMutated: false,
        applied: 0,
        planned: 1,
      });

      const blocked = await api("POST", "/workbench/repairs/apply", {
        candidateIds: [candidate!.id],
        dryRun: false,
      });
      expect(blocked.statusCode, blocked.body).toBe(503);
      expect(blocked.json().code ?? blocked.json().error).toMatch(/EFFECT_DENIED/);
      expect(
        (
          await dbCtx.handle.db
            .selectFrom("file_assets")
            .select("missing_since")
            .where("id", "=", "repair-fa-e2e")
            .executeTakeFirstOrThrow()
        ).missing_since
      ).not.toBeNull();
    } finally {
      await api("PUT", "/operations/observe", { enabled: false });
    }

    const dry = await api("POST", "/workbench/repairs/apply", {
      candidateIds: [candidate!.id],
      dryRun: true,
    });
    expect(dry.statusCode).toBe(200);
    expect(dry.json()).toMatchObject({
      dryRun: true,
      mediaBytesMutated: false,
      applied: 0,
      planned: 1,
    });
    expect(
      (
        await dbCtx.handle.db
          .selectFrom("file_assets")
          .select("missing_since")
          .where("id", "=", "repair-fa-e2e")
          .executeTakeFirstOrThrow()
      ).missing_since
    ).not.toBeNull();

    const applied = await api("POST", "/workbench/repairs/apply", {
      candidateIds: [candidate!.id],
      dryRun: false,
    });
    expect(applied.statusCode).toBe(200);
    expect(applied.json()).toMatchObject({ dryRun: false, mediaBytesMutated: false, applied: 1 });
    expect(
      (
        await dbCtx.handle.db
          .selectFrom("file_assets")
          .select("missing_since")
          .where("id", "=", "repair-fa-e2e")
          .executeTakeFirstOrThrow()
      ).missing_since
    ).toBeNull();
    expect(
      await dbCtx.handle.db
        .selectFrom("ownership_claims")
        .select("id")
        .where("owner_kind", "=", "library")
        .where("owner_ref", "=", "repair-fa-e2e")
        .where("active", "=", 1)
        .executeTakeFirst()
    ).toBeTruthy();
    const repairAudit = await dbCtx.handle.db
      .selectFrom("events")
      .selectAll()
      .where("type", "=", "workbench.repair.applied")
      .executeTakeFirst();
    expect(repairAudit).toMatchObject({
      resource_ref: `movie:${movieId}`,
      correlation_id: expect.any(String),
    });
    expect(JSON.parse(repairAudit!.payload)).toMatchObject({
      fileAssetId: "repair-fa-e2e",
      mediaBytesMutated: false,
      bindings: [{ domain: "movie", resourceRef: `movie:${movieId}` }],
    });
    expect(existsSync(filePath)).toBe(true);
    expect((await import("node:fs")).readFileSync(filePath)).toEqual(original);
  });
});

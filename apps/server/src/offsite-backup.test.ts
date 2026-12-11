import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { migrations } from "@mediarr/database";
import { manifestFor, type DrArchive } from "./services/dr.js";
import {
  createLogicalArchiveBackup,
  MAX_LEGACY_LOGICAL_VERIFICATION_BYTES,
  verifyBackup,
} from "./services/backup.js";
import { Secret, type OffsiteBackupConfig } from "@mediarr/config";
import { EMPTY_SHA256, signV4 } from "./services/s3Client.js";
import {
  createOffsiteS3,
  fetchOffsiteBackup,
  listOffsiteBackups,
  offsiteKey,
  uploadOffsiteBackup,
  verifyOffsiteBackup,
} from "./services/offsiteBackup.js";

afterEach(() => vi.restoreAllMocks());

describe("AWS Signature Version 4 (published S3 examples)", () => {
  const credentials = {
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    region: "us-east-1",
  };
  const now = new Date("2013-05-24T00:00:00Z");
  const signature = (headers: Record<string, string>) =>
    /Signature=([0-9a-f]{64})$/.exec(headers.authorization!)![1];

  it("GET Object with a Range header", () => {
    const headers = signV4(
      {
        method: "GET",
        host: "examplebucket.s3.amazonaws.com",
        path: "/test.txt",
        headers: { range: "bytes=0-9" },
        payloadSha256: EMPTY_SHA256,
      },
      credentials,
      now
    );
    expect(signature(headers)).toBe(
      "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
    );
    expect(headers.authorization).toContain(
      "Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date"
    );
  });

  it("GET Bucket lifecycle (empty-valued query parameter)", () => {
    const headers = signV4(
      {
        method: "GET",
        host: "examplebucket.s3.amazonaws.com",
        path: "/",
        query: { lifecycle: "" },
        payloadSha256: EMPTY_SHA256,
      },
      credentials,
      now
    );
    expect(signature(headers)).toBe(
      "fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543"
    );
  });

  it("GET Bucket (list objects) with sorted query parameters", () => {
    const headers = signV4(
      {
        method: "GET",
        host: "examplebucket.s3.amazonaws.com",
        path: "/",
        query: { prefix: "J", "max-keys": "2" },
        payloadSha256: EMPTY_SHA256,
      },
      credentials,
      now
    );
    expect(signature(headers)).toBe(
      "34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7"
    );
  });
});

/** In-memory S3-compatible fixture: objects, multipart uploads, list, and payload-hash checks. */
let server: Server;
let endpoint: string;
const objects = new Map<string, Buffer>();
const uploads = new Map<string, Map<number, Buffer>>();
const requests: { method: string; path: string; query: string }[] = [];
let failPuts = false;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://fixture");
      const body = Buffer.concat(chunks);
      requests.push({ method: req.method!, path: url.pathname, query: url.search });
      const auth = String(req.headers.authorization ?? "");
      if (!auth.startsWith("AWS4-HMAC-SHA256 Credential=AKIDFIXTURE/")) {
        res.writeHead(403).end("<Error><Code>AccessDenied</Code></Error>");
        return;
      }
      if (req.headers["x-amz-content-sha256"] !== createHash("sha256").update(body).digest("hex")) {
        res.writeHead(400).end("<Error><Code>XAmzContentSHA256Mismatch</Code></Error>");
        return;
      }
      const [, bucket, ...rest] = decodeURIComponent(url.pathname).split("/");
      if (bucket !== "fixture-bucket") {
        res.writeHead(404).end("<Error><Code>NoSuchBucket</Code></Error>");
        return;
      }
      const key = rest.join("/");
      if (req.method === "GET" && !key) {
        const prefix = url.searchParams.get("prefix") ?? "";
        const contents = [...objects]
          .filter(([name]) => name.startsWith(prefix))
          .map(
            ([name, value]) =>
              `<Contents><Key>${name}</Key><Size>${value.length}</Size><LastModified>2026-10-23T00:00:00.000Z</LastModified></Contents>`
          )
          .join("");
        res
          .writeHead(200)
          .end(`<ListBucketResult><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`);
        return;
      }
      if (req.method === "POST" && url.searchParams.has("uploads")) {
        const id = `upload-${uploads.size + 1}`;
        uploads.set(id, new Map());
        res
          .writeHead(200)
          .end(
            `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`
          );
        return;
      }
      if (req.method === "PUT" && url.searchParams.has("uploadId")) {
        if (failPuts) {
          res.writeHead(500).end();
          return;
        }
        const parts = uploads.get(url.searchParams.get("uploadId")!)!;
        const number = Number(url.searchParams.get("partNumber"));
        parts.set(number, body);
        res.writeHead(200, { etag: `"etag-${number}"` }).end();
        return;
      }
      if (req.method === "POST" && url.searchParams.has("uploadId")) {
        const parts = uploads.get(url.searchParams.get("uploadId")!)!;
        const numbers = [...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) =>
          Number(m[1])
        );
        objects.set(key, Buffer.concat(numbers.map((n) => parts.get(n)!)));
        uploads.delete(url.searchParams.get("uploadId")!);
        res.writeHead(200).end("<CompleteMultipartUploadResult/>");
        return;
      }
      if (req.method === "DELETE" && url.searchParams.has("uploadId")) {
        uploads.delete(url.searchParams.get("uploadId")!);
        res.writeHead(204).end();
        return;
      }
      if (req.method === "PUT") {
        if (failPuts) {
          res.writeHead(500).end();
          return;
        }
        objects.set(key, body);
        res.writeHead(200, { etag: '"single"' }).end();
        return;
      }
      if (req.method === "GET" || req.method === "HEAD") {
        const value = objects.get(key);
        if (!value) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { "content-length": value.length });
        res.end(req.method === "GET" ? value : undefined);
        return;
      }
      res.writeHead(405).end();
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => new Promise<void>((done) => server.close(() => done())));

const offsite = (passphrase = "correct offsite passphrase"): OffsiteBackupConfig => ({
  endpoint,
  bucket: "fixture-bucket",
  region: "us-east-1",
  prefix: "mediarr/",
  addressing: "path",
  accessKeyId: "AKIDFIXTURE",
  secretAccessKey: new Secret("fixture-secret"),
  passphrase: new Secret(passphrase),
});
// The production factory (8 MiB buffered-response cap) proves large streamed downloads still work.
const s3 = (config = offsite()) =>
  createOffsiteS3({ allowPrivateHosts: ["127.0.0.1"], offsiteBackup: config });

function localBackup(dataDir: string, name: string, bytes: Buffer) {
  const dir = path.join(dataDir, "backups");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${name}.db`), bytes);
  writeFileSync(
    path.join(dir, `${name}.manifest.json`),
    JSON.stringify({
      appVersion: "test",
      schemaVersion: "0108",
      createdAt: "2026-10-23T00:00:00.000Z",
      dbFile: `${name}.db`,
      sizeBytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      keyFingerprint: null,
    })
  );
}

describe("encrypted offsite backup", () => {
  const roots: string[] = [];
  const dataDir = () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mediarr-offsite-"));
    roots.push(dir);
    return dir;
  };
  afterAll(() => roots.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  it.each(["file-bytes", "legacy"])(
    "verifies and fetches a synthetic PostgreSQL archive using %s checksums",
    async (format) => {
      const dir = dataDir(),
        body: DrArchive = {
          schemaVersion: Object.keys(migrations).sort().at(-1)!,
          createdAt: "2026-11-16T10:00:00.000Z",
          dialect: "postgres",
          tables: { app_settings: [], users: [{ id: "synthetic" }] },
        };
      if (format === "file-bytes")
        body.tables["events"] = [
          { id: "large-synthetic", payload: "x".repeat(MAX_LEGACY_LOGICAL_VERIFICATION_BYTES + 1) },
        ];
      const backup = await createLogicalArchiveBackup({ dataDir: dir }, body),
        manifestPath = path.join(dir, "backups", `${backup.name}.manifest.json`);
      if (format === "legacy") {
        const legacy = { ...backup, sha256: manifestFor(body).sha256 };
        delete legacy.checksumSource;
        writeFileSync(manifestPath, JSON.stringify(legacy));
      }
      const uploaded = await uploadOffsiteBackup(
        s3(),
        { dataDir: dir, offsiteBackup: offsite() },
        backup.name
      );
      expect(
        (await verifyOffsiteBackup(s3(), { dataDir: dir, offsiteBackup: offsite() }, uploaded.key))
          .name
      ).toBe(backup.name);
      const fetchedDir = dataDir();
      const fetched = await fetchOffsiteBackup(
        s3(),
        { dataDir: fetchedDir, offsiteBackup: offsite() },
        uploaded.key
      );
      expect((await verifyBackup({ dataDir: fetchedDir }, fetched.name)).ok).toBe(true);
    }
  );
  it.each(["changed legacy payload", "unknown checksum format"])(
    "never promotes %s as verified offsite evidence",
    async (mode) => {
      const dir = dataDir(),
        body: DrArchive = {
          schemaVersion: Object.keys(migrations).sort().at(-1)!,
          createdAt: "2026-11-16T10:00:00.000Z",
          dialect: "postgres",
          tables: { app_settings: [], users: [{ id: "synthetic" }] },
        };
      const backup = await createLogicalArchiveBackup({ dataDir: dir }, body),
        manifestPath = path.join(dir, "backups", `${backup.name}.manifest.json`);
      if (mode === "changed legacy payload") {
        const legacy = { ...backup, sha256: manifestFor(body).sha256 };
        delete legacy.checksumSource;
        writeFileSync(manifestPath, JSON.stringify(legacy));
        writeFileSync(
          path.join(dir, "backups", backup.dbFile),
          JSON.stringify({ ...body, tables: { ...body.tables, users: [{ id: "changed" }] } })
        );
      } else writeFileSync(manifestPath, JSON.stringify({ ...backup, checksumSource: "unknown" }));
      const uploaded = await uploadOffsiteBackup(
          s3(),
          { dataDir: dir, offsiteBackup: offsite() },
          backup.name
        ),
        fetchedDir = dataDir();
      await expect(
        verifyOffsiteBackup(s3(), { dataDir: dir, offsiteBackup: offsite() }, uploaded.key)
      ).rejects.toThrow(/Legacy logical|Unknown backup checksum/);
      await expect(
        fetchOffsiteBackup(s3(), { dataDir: fetchedDir, offsiteBackup: offsite() }, uploaded.key)
      ).rejects.toThrow(/Legacy logical|Unknown backup checksum/);
      expect(existsSync(path.join(fetchedDir, "backups", backup.dbFile))).toBe(false);
    }
  );
  it("does not replace a backup appearing between the existence check and exclusive creation", async () => {
    const dir = dataDir(),
      name = "backup-concurrent-promotion",
      targetDir = dataDir(),
      target = path.join(targetDir, "backups", `${name}.db`);
    localBackup(dir, name, Buffer.from("synthetic backed up content"));
    const uploaded = await uploadOffsiteBackup(
        s3(),
        { dataDir: dir, offsiteBackup: offsite() },
        name
      ),
      open = fsp.open;
    vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
      if (args[0] === target && args[1] === "wx") writeFileSync(target, "existing backup wins");
      return open(...args);
    });
    await expect(
      fetchOffsiteBackup(s3(), { dataDir: targetDir, offsiteBackup: offsite() }, uploaded.key)
    ).rejects.toThrow("already exists");
    expect(readFileSync(target, "utf8")).toBe("existing backup wins");
    expect(existsSync(path.join(targetDir, "backups", `${name}.manifest.json`))).toBe(false);
  });
  it.each(["publication failure", "successor replacement"])(
    "preserves ownership during %s of a fetched manifest",
    async (mode) => {
      const dir = dataDir(),
        name = `backup-promotion-${mode.replace(/ /g, "-")}`,
        targetDir = dataDir(),
        target = path.join(targetDir, "backups", `${name}.db`);
      localBackup(dir, name, Buffer.from("synthetic backed up content"));
      const uploaded = await uploadOffsiteBackup(
        s3(),
        { dataDir: dir, offsiteBackup: offsite() },
        name
      );
      vi.spyOn(fsp, "link").mockImplementationOnce(async () => {
        if (mode === "successor replacement") {
          await fsp.rename(target, `${target}.owned-original`);
          writeFileSync(target, "successor bytes survive");
        }
        throw new Error("synthetic manifest publication failure");
      });
      await expect(
        fetchOffsiteBackup(s3(), { dataDir: targetDir, offsiteBackup: offsite() }, uploaded.key)
      ).rejects.toThrow("publication failure");
      if (mode === "successor replacement")
        expect(readFileSync(target, "utf8")).toBe("successor bytes survive");
      else expect(existsSync(target)).toBe(false);
      expect(existsSync(path.join(targetDir, "backups", `${name}.manifest.json`))).toBe(false);
    }
  );
  it("rejects unbounded multipart sizes before any offsite upload", async () => {
    const dir = dataDir(),
      name = "backup-part-size-bound";
    localBackup(dir, name, Buffer.from("disposable fixture"));
    const count = objects.size;
    for (const partBytes of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      -1,
      0,
      1.5,
      64 * 1024 * 1024 + 1,
    ])
      await expect(
        uploadOffsiteBackup(s3(), { dataDir: dir, offsiteBackup: offsite() }, name, { partBytes })
      ).rejects.toThrow("Multipart size");
    expect(objects.size).toBe(count);
  });
  it("uploads a small backup in one encrypted object that never contains the plaintext", async () => {
    const dir = dataDir();
    const name = "backup-small-1";
    const plaintext = Buffer.from(
      "SQLite format 3\0 synthetic database with a marker MEDIARR-PLAIN"
    );
    localBackup(dir, name, plaintext);
    const result = await uploadOffsiteBackup(
      s3(),
      { dataDir: dir, offsiteBackup: offsite() },
      name
    );
    expect(result).toMatchObject({ key: "mediarr/backup-small-1.mbak", parts: 1 });
    const stored = objects.get("mediarr/backup-small-1.mbak")!;
    expect(stored.subarray(0, 8).toString()).toBe("MDROFF01");
    expect(stored.includes(Buffer.from("MEDIARR-PLAIN"))).toBe(false);
    expect(stored.includes(Buffer.from("correct offsite passphrase"))).toBe(false);
    expect(createHash("sha256").update(stored).digest("hex")).toBe(result.sha256);
  });

  it("streams a large backup as a multipart upload and verifies it by download + decrypt", async () => {
    const dir = dataDir();
    const name = "backup-large-1";
    const plaintext = randomBytes(12 * 1024 * 1024 + 123);
    localBackup(dir, name, plaintext);
    requests.length = 0;
    const config = { dataDir: dir, offsiteBackup: offsite() };
    const result = await uploadOffsiteBackup(s3(), config, name, { partBytes: 5 * 1024 * 1024 });
    expect(result.parts).toBe(3);
    expect(
      requests.filter((r) => r.method === "PUT" && r.query.includes("partNumber"))
    ).toHaveLength(3);
    const verified = await verifyOffsiteBackup(s3(), config, result.key);
    expect(verified).toMatchObject({ name, sizeBytes: plaintext.length });
    expect(verified.sha256).toBe(createHash("sha256").update(plaintext).digest("hex"));
    const listed = await listOffsiteBackups(s3(), config);
    expect(listed.map((o) => o.key)).toContain(result.key);

    // A fresh deployment fetches it back as an ordinary local backup.
    const restored = dataDir();
    const fetched = await fetchOffsiteBackup(
      s3(),
      { dataDir: restored, offsiteBackup: offsite() },
      result.key
    );
    expect(fetched.name).toBe(name);
    expect(readFileSync(path.join(restored, "backups", `${name}.db`)).equals(plaintext)).toBe(true);
    await expect(
      fetchOffsiteBackup(s3(), { dataDir: restored, offsiteBackup: offsite() }, result.key)
    ).rejects.toThrow(/already exists/);
  });

  it("refuses a wrong passphrase, an altered object and keys outside the prefix", async () => {
    const dir = dataDir();
    const name = "backup-tamper-1";
    localBackup(dir, name, randomBytes(4096));
    const key = (await uploadOffsiteBackup(s3(), { dataDir: dir, offsiteBackup: offsite() }, name))
      .key;
    await expect(
      verifyOffsiteBackup(
        s3(offsite("a different passphrase!")),
        { dataDir: dataDir(), offsiteBackup: offsite("a different passphrase!") },
        key
      )
    ).rejects.toThrow(/wrong passphrase or the object was altered/);
    const stored = Buffer.from(objects.get(key)!);
    stored[stored.length - 100] = stored[stored.length - 100]! ^ 0xff;
    objects.set(key, stored);
    await expect(
      verifyOffsiteBackup(s3(), { dataDir: dataDir(), offsiteBackup: offsite() }, key)
    ).rejects.toThrow(/wrong passphrase or the object was altered/);
    await expect(
      verifyOffsiteBackup(
        s3(),
        { dataDir: dataDir(), offsiteBackup: offsite() },
        "other/backup-x.mbak"
      )
    ).rejects.toThrow(/outside the configured offsite prefix/);
    // An object renamed to another backup's key is caught by the authenticated header.
    objects.set(
      "mediarr/backup-renamed-1.mbak",
      objects.get(offsiteKey(offsite(), "backup-small-1"))!
    );
    await expect(
      verifyOffsiteBackup(
        s3(),
        { dataDir: dataDir(), offsiteBackup: offsite() },
        "mediarr/backup-renamed-1.mbak"
      )
    ).rejects.toThrow(/does not match its authenticated header/);
  });

  it("aborts a multipart upload when a part fails", async () => {
    const dir = dataDir();
    const name = "backup-fail-1";
    localBackup(dir, name, randomBytes(11 * 1024 * 1024));
    failPuts = true;
    try {
      await expect(
        uploadOffsiteBackup(s3(), { dataDir: dir, offsiteBackup: offsite() }, name, {
          partBytes: 5 * 1024 * 1024,
        })
      ).rejects.toThrow(/HTTP 500/);
    } finally {
      failPuts = false;
    }
    expect(objects.has("mediarr/backup-fail-1.mbak")).toBe(false);
    expect(uploads.size).toBe(0);
  });
});

describe("offsite backup routes", { timeout: 120_000 }, () => {
  it("uploads, verifies and fetches through admin routes without exposing secrets", async () => {
    const { loadConfig } = await import("@mediarr/config");
    const { createSqliteTestDb } = await import("@mediarr/database/testing");
    const { buildApp } = await import("./app.js");
    const { createRuntime } = await import("./services/runtime.js");
    const dir = mkdtempSync(path.join(tmpdir(), "mediarr-offsite-routes-"));
    const dbCtx = await createSqliteTestDb();
    const config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: dir,
      MEDIARR_LOG_LEVEL: "error",
      MEDIARR_ALLOW_PRIVATE_HOSTS: "127.0.0.1",
      MEDIARR_OFFSITE_S3_ENDPOINT: endpoint,
      MEDIARR_OFFSITE_S3_ALLOW_HTTP: "1",
      MEDIARR_OFFSITE_S3_BUCKET: "fixture-bucket",
      MEDIARR_OFFSITE_S3_PREFIX: "routes/",
      MEDIARR_OFFSITE_S3_ACCESS_KEY_ID: "AKIDFIXTURE",
      MEDIARR_OFFSITE_S3_SECRET_ACCESS_KEY: "route-secret-value",
      MEDIARR_OFFSITE_PASSPHRASE: "route offsite passphrase",
    });
    const runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: dir });
    const app = await buildApp({
      config,
      dbHandle: dbCtx.handle,
      runtime,
      webDistDir: path.join(dir, "no-dist"),
    });
    await app.ready();
    try {
      const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "correct-horse-battery" },
      });
      const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
      const call = (method: "GET" | "POST", url: string, payload?: unknown) =>
        app.inject({
          method,
          url: `/api/v1${url}`,
          headers: { cookie },
          ...(payload ? { payload } : {}),
        });
      const created = (await call("POST", "/system/backups")).json() as { name: string };
      const uploaded = await call("POST", `/system/backups/${created.name}/offsite`);
      expect(uploaded.statusCode).toBe(200);
      expect(uploaded.json().key).toBe(`routes/${created.name}.mbak`);
      const verified = await call("POST", "/system/backups/offsite/verify", {});
      expect(verified.statusCode).toBe(200);
      expect(verified.json().name).toBe(created.name);
      const inventory = await call("GET", "/system/backups");
      const text = inventory.body;
      expect(inventory.json().offsite).toMatchObject({
        configured: true,
        target: { bucket: "fixture-bucket", prefix: "routes/" },
        status: { lastUpload: { ok: true }, lastVerify: { ok: true } },
      });
      expect(text).not.toContain("route-secret-value");
      expect(text).not.toContain("route offsite passphrase");
      expect(text).not.toContain("AKIDFIXTURE");
      const listed = await call("GET", "/system/backups/offsite");
      expect(listed.json().objects.map((o: { key: string }) => o.key)).toContain(
        `routes/${created.name}.mbak`
      );
      // the local copy exists, so fetching the same backup back must refuse to replace it
      const refused = await call("POST", "/system/backups/offsite/fetch", {
        key: `routes/${created.name}.mbak`,
      });
      expect(refused.statusCode).toBe(422);
      const bad = await call("POST", "/system/backups/offsite/fetch", { key: "../x.mbak" });
      expect(bad.statusCode).toBe(400);
      failPuts = true;
      try {
        const failed = await call("POST", `/system/backups/${created.name}/offsite`);
        expect(failed.statusCode).toBe(502);
      } finally {
        failPuts = false;
      }
      expect((await call("GET", "/system/backups")).json().offsite.status.lastUpload).toMatchObject(
        {
          ok: false,
        }
      );
    } finally {
      await runtime.stop();
      await app.close();
      await dbCtx.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

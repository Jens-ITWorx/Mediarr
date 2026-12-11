import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { mintTestCapability } from "@mediarr/effects/testing";
import { RealDebridAdapter, safeDebridFileName } from "./realdebrid.js";
import type { ClientConfig } from "./types.js";

/** Master TODO 99 — Real-Debrid adapter against a mock API and file host. */

const HASH = "a".repeat(40);
let server: Server;
let base: string;
let dir: string;
let status: string;
let files: { id: number; path: string; bytes: number; selected: number; body: string; filename?: string }[];
let linkCount: number | null;
let selectionFails: boolean;
const seen: { method: string; url: string; body: string; auth: string | undefined }[] = [];

const config = (): ClientConfig => ({
  id: "rd",
  name: "RD",
  kind: "realdebrid",
  host: null,
  port: null,
  useSsl: true,
  urlBase: null,
  username: null,
  password: null,
  apiKey: "rd-test-token",
  category: null,
  settings: { downloadDir: dir },
});

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "mediarr-rd-"));
  status = "downloaded";
  files = [{ id: 1, path: "/Film.2020/film.mkv", bytes: 10, selected: 1, body: "0123456789", filename: "../film.mkv" }];
  linkCount = null;
  selectionFails = false;
  seen.length = 0;
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      const url = req.url ?? "";
      seen.push({ method: req.method ?? "", url, body, auth: req.headers.authorization });
      const json = (value: unknown, code = 200) =>
        res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(value));
      if (url.startsWith("/rest/user")) return json({ username: "me", type: "premium" });
      if (url === "/rest/torrents/addMagnet") return json({ id: "T1", uri: "x" }, 201);
      if (url.startsWith("/rest/torrents/selectFiles/")) return res.writeHead(selectionFails ? 503 : 204).end();
      if (url.startsWith("/rest/torrents?"))
        return json([
          { id: "T1", filename: "Film.2020", hash: HASH, bytes: files.reduce((sum, file) => sum + file.bytes, 0), progress: 100, status },
        ]);
      if (url === "/rest/torrents/info/T1")
        return json({
          id: "T1",
          links: files.filter((file) => file.selected === 1).slice(0, linkCount ?? files.length).map((file) => `${base}/rest/hoster/${file.id}`),
          files: files.map(({ body: _body, filename: _filename, ...file }) => file),
          progress: 100,
        });
      if (url === "/rest/unrestrict/link") {
        const id = Number(new URL(new URLSearchParams(body).get("link")!).pathname.split("/").at(-1));
        const file = files.find((file) => file.id === id)!;
        return json({ download: `${base}/dl/${id}`, filename: file.filename ?? path.posix.basename(file.path), filesize: file.bytes });
      }
      if (url.startsWith("/dl/")) {
        const file = files.find((file) => String(file.id) === url.split("/").at(-1))!;
        return res.writeHead(200, { "content-type": "application/octet-stream" }).end(file.body);
      }
      if (url === "/rest/torrents/delete/T1") return res.writeHead(204).end();
      json({}, 404);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

const http = () => new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 });
const until = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
};

async function settled(adapter: RealDebridAdapter) {
  for (let i = 0; i < 100; i++) {
    const job = (await adapter.getJobs(config()))[0]!;
    if (job.state === "completed" || job.state === "failed") return job;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("fixture fetch did not settle");
}

describe("Real-Debrid adapter", () => {
  it("preserves selected nested directories with identical basenames and revalidates completion", async () => {
    files = [
      { id: 1, path: "/Album/CD1/01.flac", bytes: 3, selected: 1, body: "one" },
      { id: 2, path: "/Album/CD2/01.flac", bytes: 3, selected: 1, body: "two" },
      { id: 3, path: "/Album/unused.txt", bytes: 6, selected: 0, body: "unused" },
    ];
    const adapter = new RealDebridAdapter(http(), async () => true, `${base}/rest`);
    expect(await settled(adapter)).toMatchObject({ state: "completed", downloadedBytes: 6 });
    expect(readFileSync(path.join(dir, HASH, "Album/CD1/01.flac"), "utf8")).toBe("one");
    const second = path.join(dir, HASH, "Album/CD2/01.flac");
    expect(readFileSync(second, "utf8")).toBe("two");
    expect(await adapter.getFiles(config(), HASH)).toMatchObject([
      { path: "Album/CD1/01.flac", progress: 1 }, { path: "Album/CD2/01.flac", progress: 1 },
    ]);
    const readsOnly = new RealDebridAdapter(http(), async () => false, `${base}/rest`);
    writeFileSync(second, "x");
    expect((await readsOnly.getJobs(config()))[0]?.state).toBe("downloading");
    expect((await readsOnly.getFiles(config(), HASH)).every((file) => file.progress === 0)).toBe(true);
  });

  it.each(["collision", "traversal", "association"])("refuses ambiguous %s file evidence before downloads", async (mode) => {
    files = [
      { id: 1, path: "/Album/CD:1/01.flac", bytes: 3, selected: 1, body: "one" },
      { id: 2, path: "/Album/CD?1/01.flac", bytes: 3, selected: 1, body: "two" },
    ];
    if (mode === "traversal") files[1]!.path = "/Album/../outside.flac";
    if (mode === "association") { files[1]!.path = "/Album/CD2/01.flac"; linkCount = 1; }
    const adapter = new RealDebridAdapter(http(), async () => true, `${base}/rest`);
    expect(await settled(adapter)).toMatchObject({ state: "failed", contentPath: null });
    expect(seen.some((request) => request.url.startsWith("/dl/"))).toBe(false);
    expect(existsSync(path.join(dir, HASH, ".mediarr-complete"))).toBe(false);
  });

  it("reuses only exact-sized files, upgrades a proven legacy marker and rejects truncated targets", async () => {
    const folder = path.join(dir, HASH, "Film.2020");
    mkdirSync(folder, { recursive: true });
    const target = path.join(folder, "film.mkv");
    writeFileSync(target, "0123456789");
    const marker = path.join(dir, HASH, ".mediarr-complete");
    writeFileSync(marker, new Date().toISOString());
    const adapter = new RealDebridAdapter(http(), async () => true, `${base}/rest`);
    expect((await adapter.getJobs(config()))[0]?.state).toBe("downloading");
    expect(await settled(adapter)).toMatchObject({ state: "completed" });
    expect(JSON.parse(readFileSync(marker, "utf8")).version).toBe(2);
    expect(seen.some((request) => request.url.startsWith("/dl/"))).toBe(false);
    rmSync(marker);
    writeFileSync(target, "short");
    const retry = new RealDebridAdapter(http(), async () => true, `${base}/rest`);
    expect(await settled(retry)).toMatchObject({ state: "failed", contentPath: null });
    expect(readFileSync(target, "utf8")).toBe("short");
    expect(existsSync(marker)).toBe(false);
  });

  it.each(["short-body", "symlink", "unknown-marker", "legacy-layout"])("does not publish completion for %s", async (mode) => {
    if (mode === "short-body") files[0]!.body = "short";
    if (mode === "symlink") {
      const outside = path.join(dir, "outside");
      mkdirSync(outside);
      symlinkSync(outside, path.join(dir, HASH), process.platform === "win32" ? "junction" : "dir");
    }
    if (mode === "unknown-marker") {
      mkdirSync(path.join(dir, HASH));
      writeFileSync(path.join(dir, HASH, ".mediarr-complete"), "unknown receipt");
    }
    if (mode === "legacy-layout") {
      mkdirSync(path.join(dir, HASH));
      writeFileSync(path.join(dir, HASH, "film.mkv"), "0123456789");
      writeFileSync(path.join(dir, HASH, ".mediarr-complete"), new Date().toISOString());
    }
    const adapter = new RealDebridAdapter(http(), async () => true, `${base}/rest`);
    expect(await settled(adapter)).toMatchObject({ state: "failed", contentPath: null });
    if (mode !== "unknown-marker" && mode !== "legacy-layout") expect(existsSync(path.join(dir, HASH, ".mediarr-complete"))).toBe(false);
    expect(seen.some((request) => request.url.startsWith("/dl/"))).toBe(mode === "short-body");
  });

  it("adds a magnet with the bearer token and selects every file", async () => {
    const adapter = new RealDebridAdapter(http(), async () => true, `${base}/rest`);
    const result = await adapter.add(
      await mintTestCapability("ACQUISITION", "download.add"),
      config(),
      {
        url: `magnet:?xt=urn:btih:${HASH.toUpperCase()}&dn=Film`,
      }
    );
    expect(result).toEqual({ externalId: HASH });
    expect(seen.find((r) => r.url === "/rest/torrents/addMagnet")).toMatchObject({
      method: "POST",
      auth: "Bearer rd-test-token",
    });
    expect(seen.find((r) => r.url.startsWith("/rest/torrents/selectFiles/T1"))?.body).toBe(
      "files=all"
    );
  });

  it("fetches finished files locally and reports completion only after the marker", async () => {
    const adapter = new RealDebridAdapter(http(), async () => true, `${base}/rest`);
    const first = await adapter.getJobs(config());
    expect(first[0]).toMatchObject({ externalId: HASH, state: "downloading", contentPath: null });
    const target = path.join(dir, HASH, "Film.2020", "film.mkv");
    await until(() => existsSync(path.join(dir, HASH, ".mediarr-complete")));
    // the hostile "../" name stays inside the torrent's folder
    expect(readFileSync(target, "utf8")).toBe("0123456789");
    const done = await adapter.getJobs(config());
    expect(done[0]).toMatchObject({
      state: "completed",
      progress: 1,
      contentPath: path.join(dir, HASH),
    });
  });

  it("holds the local fetch while downloads are not allowed", async () => {
    const adapter = new RealDebridAdapter(http(), async () => false, `${base}/rest`);
    const jobs = await adapter.getJobs(config());
    expect(jobs[0]).toMatchObject({ state: "downloading" });
    expect(jobs[0]!.errorMessage).toMatch(/waits until downloads are allowed/);
    expect(seen.some((r) => r.url === "/rest/unrestrict/link")).toBe(false);
  });

  it("retries waiting selection only with current authorization, preserving transient failure as unknown", async () => {
    status = "waiting_files_selection";
    let allowed = false;
    const adapter = new RealDebridAdapter(http(), async () => allowed, `${base}/rest`);
    expect((await adapter.getJobs(config()))[0]).toMatchObject({ state: "queued", contentPath: null });
    expect(seen.some((request) => request.url.includes("selectFiles"))).toBe(false);
    allowed = true;
    await adapter.getJobs(config()); // unscoped observation cannot mutate a remote selection
    expect(seen.some((request) => request.url.includes("selectFiles"))).toBe(false);
    selectionFails = true;
    await expect(adapter.getJobs(config(), { externalIds: [HASH] })).rejects.toThrow("HTTP 503");
    selectionFails = false;
    expect((await adapter.getJobs(config(), { externalIds: [HASH] }))[0]).toMatchObject({ state: "queued", contentPath: null });
    expect(seen.filter((request) => request.url.includes("selectFiles"))).toHaveLength(2);
    expect(seen.at(-1)).toMatchObject({ method: "POST", url: "/rest/torrents/selectFiles/T1", body: "files=all" });
    expect(seen.some((request) => request.url.includes("addMagnet"))).toBe(false);
  });

  it("maps remote states and never deletes local data on remove", async () => {
    status = "magnet_error";
    const adapter = new RealDebridAdapter(http(), async () => true, `${base}/rest`);
    expect((await adapter.getJobs(config()))[0]).toMatchObject({ state: "failed" });
    await expect(
      adapter.remove(
        await mintTestCapability("EXTERNAL_MUTATION", "download.remove"),
        config(),
        HASH,
        { deleteData: true }
      )
    ).rejects.toThrow(/never deletes local data/);
    await adapter.remove(
      await mintTestCapability("EXTERNAL_MUTATION", "download.remove"),
      config(),
      HASH,
      {
        deleteData: false,
      }
    );
    expect(seen.some((r) => r.method === "DELETE" && r.url === "/rest/torrents/delete/T1")).toBe(
      true
    );
  });

  it("tests the connection and needs premium plus an absolute download dir", async () => {
    const adapter = new RealDebridAdapter(http(), async () => true, `${base}/rest`);
    expect(await adapter.testConnection(config())).toMatchObject({ ok: true });
    expect(
      await adapter.testConnection({ ...config(), settings: { downloadDir: "relative/dir" } })
    ).toMatchObject({ ok: false });
  });

  it("reduces debrid file names to one safe segment", () => {
    expect(safeDebridFileName("../../etc/passwd")).toBe("passwd");
    expect(safeDebridFileName("a\\b\\c:d.mkv")).toBe("c_d.mkv");
    expect(() => safeDebridFileName("..")).toThrow();
  });
});

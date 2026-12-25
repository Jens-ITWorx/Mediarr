import http from "node:http";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { SafeHttpClient } from "./client.js";

/** Master TODO 296 — an interrupted download resumes with Range/If-Range, never splicing uploads. */

const payload = Buffer.from(Array.from({ length: 256 * 1024 }, (_, index) => index % 251));
const changed = Buffer.from(Array.from({ length: 200 * 1024 }, (_, index) => (index * 7) % 253));
let server: http.Server;
let base: string;
let dir: string;
const hits = new Map<
  string,
  { count: number; ranges: (string | undefined)[]; ifRange: (string | undefined)[] }
>();
const client = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 });

// Disconnect only once the intended prefix has actually reached the destination.
// A server-side write callback alone does not establish a client-side file offset.
async function disconnectAt(res: http.ServerResponse, target: string, bytes: number) {
  const deadline = Date.now() + 5000;
  while (!res.destroyed && Date.now() < deadline) {
    if ((await stat(target).catch(() => undefined))?.size === bytes) break;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  res.destroy();
}

function cutAfter(
  res: http.ServerResponse,
  target: string,
  body: Buffer,
  bytes: number,
  headers: http.OutgoingHttpHeaders
) {
  res.writeHead(200, {
    "content-type": "audio/mpeg",
    "content-length": String(body.length),
    ...headers,
  });
  if (bytes) res.write(body.subarray(0, bytes));
  else res.flushHeaders();
  void disconnectAt(res, target, bytes);
}

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "mediarr-http-resume-"));
  server = http.createServer((req, res) => {
    const route = req.url!;
    const target = path.join(dir, route.slice(1) + ".mp3");
    const hit = hits.get(route) ?? { count: 0, ranges: [], ifRange: [] };
    hit.count++;
    hit.ranges.push(req.headers.range);
    hit.ifRange.push(req.headers["if-range"] as string | undefined);
    hits.set(route, hit);
    const etag = route === "/weak" ? 'W/"v1"' : '"v1"';
    const range = /^bytes=(\d+)-$/.exec(req.headers.range ?? "");
    if (hit.count === 1 || (route === "/twice" && hit.count === 2)) {
      const from = range ? Number(range[1]) : 0;
      if (from) {
        res.writeHead(206, {
          etag,
          "content-range": `bytes ${from}-${payload.length - 1}/${payload.length}`,
          "content-length": String(payload.length - from),
        });
        res.write(payload.subarray(from, from + 40 * 1024));
        void disconnectAt(res, target, from + 40 * 1024);
        return;
      }
      cutAfter(res, target, payload, route === "/empty" ? 0 : 100 * 1024, { etag });
      return;
    }
    if (route === "/changed") {
      // the upload was replaced: If-Range no longer matches, so the server answers the whole new file
      res.writeHead(200, { etag: '"v2"', "content-length": String(changed.length) });
      res.end(changed);
      return;
    }
    if (route === "/ignores-if-range") {
      // a proxy that honours Range but ignores If-Range serves bytes of a different upload
      const from = range ? Number(range[1]) : 0;
      res.writeHead(206, {
        etag: '"v2"',
        "content-range": `bytes ${from}-${changed.length - 1}/${changed.length}`,
      });
      res.end(changed.subarray(from));
      return;
    }
    if (route === "/badrange") {
      res.writeHead(206, {
        etag,
        "content-range": `bytes 0-${payload.length - 1}/${payload.length}`,
      });
      res.end(payload);
      return;
    }
    if (range && req.headers["if-range"] === etag) {
      const from = Number(range[1]);
      res.writeHead(206, {
        etag,
        "content-range": `bytes ${from}-${payload.length - 1}/${payload.length}`,
        "content-length": String(payload.length - from),
      });
      res.end(payload.subarray(from));
      return;
    }
    res.writeHead(200, { etag, "content-length": String(payload.length) });
    res.end(payload);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await client.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});

it("appends the remaining range after a mid-body failure", async () => {
  const target = path.join(dir, "resume.mp3");
  const result = await client.downloadToFile(`${base}/resume`, target, { resumeAttempts: 2 });
  expect(result).toMatchObject({ statusCode: 200, bytesWritten: payload.length, resumed: 1 });
  expect((await readFile(target)).equals(payload)).toBe(true);
  expect(hits.get("/resume")!.ranges).toEqual([undefined, "bytes=102400-"]);
  expect(hits.get("/resume")!.ifRange).toEqual([undefined, '"v1"']);
});

it("restarts without Range or If-Range if the first response left an empty file", async () => {
  const target = path.join(dir, "empty.mp3");
  const result = await client.downloadToFile(`${base}/empty`, target, { resumeAttempts: 1 });
  expect(result.bytesWritten).toBe(payload.length);
  expect((await readFile(target)).equals(payload)).toBe(true);
  expect(hits.get("/empty")!.ranges).toEqual([undefined, undefined]);
  expect(hits.get("/empty")!.ifRange).toEqual([undefined, undefined]);
});

it("resumes repeatedly from each new offset", async () => {
  const target = path.join(dir, "twice.mp3");
  const result = await client.downloadToFile(`${base}/twice`, target, { resumeAttempts: 3 });
  expect(result).toMatchObject({ bytesWritten: payload.length, resumed: 2 });
  expect((await readFile(target)).equals(payload)).toBe(true);
  expect(hits.get("/twice")!.ranges).toEqual([undefined, "bytes=102400-", `bytes=${143360}-`]);
});

it("restarts instead of splicing when the upload changed", async () => {
  const target = path.join(dir, "changed.mp3");
  const result = await client.downloadToFile(`${base}/changed`, target, { resumeAttempts: 1 });
  expect(result.bytesWritten).toBe(changed.length);
  expect((await readFile(target)).equals(changed)).toBe(true);
});

it("never sends a range on a weak validator", async () => {
  const target = path.join(dir, "weak.mp3");
  await client.downloadToFile(`${base}/weak`, target, { resumeAttempts: 1 });
  expect((await readFile(target)).equals(payload)).toBe(true);
  expect(hits.get("/weak")!.ranges).toEqual([undefined, undefined]);
});

it("rejects a mismatched range and removes the partial file", async () => {
  const target = path.join(dir, "badrange.mp3");
  await expect(
    client.downloadToFile(`${base}/badrange`, target, { resumeAttempts: 1 })
  ).rejects.toThrow(/partial content/);
  await expect(stat(target)).rejects.toThrow(/ENOENT/);
});

it("without resume attempts, a failed body still leaves nothing behind", async () => {
  const target = path.join(dir, "noresume.mp3");
  await expect(client.downloadToFile(`${base}/noresume`, target)).rejects.toThrow(/Reading body/);
  await expect(stat(target)).rejects.toThrow(/ENOENT/);
});

it("refuses a 206 whose validator no longer matches, even when If-Range was ignored", async () => {
  const target = path.join(dir, "ignores-if-range.mp3");
  await expect(
    client.downloadToFile(`${base}/ignores-if-range`, target, { resumeAttempts: 2 })
  ).rejects.toThrow(/changed upstream/);
  await expect(stat(target)).rejects.toThrow(/ENOENT/);
});

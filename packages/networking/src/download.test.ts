import http from "node:http";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { SafeHttpClient } from "./client.js";

let server: http.Server;
let base: string;
let dir: string;
let retryHits = 0;
const size = 33 * 1024 * 1024;
const client = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 });
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "mediarr-http-download-"));
  server = http.createServer((req, res) => {
    if (req.url === "/retry") {
      retryHits++;
      res.writeHead(retryHits === 1 ? 503 : 200);
      res.end(retryHits === 1 ? "unavailable" : "audio-bytes");
      return;
    }
    if (req.url === "/redirect") { res.writeHead(302, { location: "/audio" }); res.end(); return; }
    if (req.url === "/private") { res.writeHead(302, { location: "http://169.254.169.254/" }); res.end(); return; }
    res.writeHead(200, { "content-type": "audio/mpeg" });
    void (async () => {
      const chunk = Buffer.alloc(64 * 1024, 97);
      for (let sent = 0; sent < size && !res.destroyed; sent += chunk.length) {
        if (req.url === "/slow") await new Promise((resolve) => setTimeout(resolve, 5));
        if (!res.write(chunk)) await new Promise<void>((resolve) => {
          const done = () => { res.off("drain", done); res.off("close", done); resolve(); };
          res.once("drain", done);
          res.once("close", done);
        });
      }
      res.end();
    })().catch(() => res.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await client.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});

it("streams a redirected enclosure larger than the normal 32 MiB buffer limit", async () => {
  const target = path.join(dir, "large.mp3");
  const result = await client.downloadToFile(`${base}/redirect`, target, { maxResponseBytes: 40 * 1024 * 1024 });
  expect(result.bytesWritten).toBe(size);
  expect(result.url).toBe(`${base}/audio`);
  expect((await stat(target)).size).toBe(size);
  expect(result).not.toHaveProperty("body");
});

it("removes a partial file when chunked bytes exceed the configured limit", async () => {
  const target = path.join(dir, "limited.mp3");
  await expect(client.downloadToFile(`${base}/audio`, target, { maxResponseBytes: 1024 })).rejects.toThrow(/exceeded/);
  await expect(stat(target)).rejects.toThrow(/ENOENT/);
});

it("preserves an existing destination and still blocks redirects to private targets", async () => {
  const target = path.join(dir, "existing.mp3");
  await writeFile(target, "keep");
  await expect(client.downloadToFile(`${base}/audio`, target)).rejects.toThrow(/EEXIST/);
  expect(await readFile(target, "utf8")).toBe("keep");
  await expect(client.downloadToFile(`${base}/private`, path.join(dir, "private.mp3"))).rejects.toThrow(/blocked|private/i);
});

it("cancels an in-progress transfer and removes its scratch file", async () => {
  const controller = new AbortController();
  const target = path.join(dir, "cancelled.mp3");
  const pending = client.downloadToFile(`${base}/slow`, target, { signal: controller.signal });
  for (let attempt = 0; attempt < 100; attempt++) {
    if ((await stat(target).catch(() => null))?.size) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect((await stat(target)).size).toBeGreaterThan(0);
  controller.abort(new Error("job cancelled"));
  await expect(pending).rejects.toThrow(/cancelled/);
  await expect(stat(target)).rejects.toThrow(/ENOENT/);
});

it("retries transient HTTP failures without writing error bodies into the destination", async () => {
  const retryClient = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 1 });
  try {
    const target = path.join(dir, "retry.mp3");
    expect((await retryClient.downloadToFile(`${base}/retry`, target)).bytesWritten).toBe(11);
    expect(await readFile(target, "utf8")).toBe("audio-bytes");
    expect(retryHits).toBe(2);
  } finally {
    await retryClient.close();
  }
});

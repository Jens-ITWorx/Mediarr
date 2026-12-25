import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { RommClient } from "./romm.js";

const TOKEN = "rmm_disposable_unit_token";
let server: Server, base: string;
let scanStatus: number;
let calls: { method: string; path: string; auth: string | undefined; body: unknown }[];
beforeEach(async () => {
  scanStatus = 202;
  calls = [];
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (part) => (body += String(part)));
    request.on("end", () => {
      const path = request.url ?? "";
      const auth = request.headers.authorization;
      calls.push({ method: request.method ?? "", path, auth, body: body ? JSON.parse(body) : undefined });
      const send = (status: number, value: unknown) =>
        response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      if (path === "/api/heartbeat") return send(200, { SYSTEM: { VERSION: "4.4.0" } });
      const basic = `Basic ${Buffer.from("player:secret-pass").toString("base64")}`;
      if (auth !== `Bearer ${TOKEN}` && auth !== basic) return send(403, { detail: "Forbidden" });
      if (path === "/api/platforms")
        return send(200, [
          { id: 3, fs_slug: "ps", slug: "ps", name: "PlayStation" },
          { id: 7, fs_slug: "gba", slug: "gba", name: "Game Boy Advance" },
          { id: "bad" },
        ]);
      if (path === "/api/tasks/scan" && request.method === "POST")
        return scanStatus === 202 ? send(202, { task_id: "job-1", status: "queued" }) : send(scanStatus, {});
      send(404, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(
  () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
);
const http = () => new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 });

it("tests reachability and credentials, and reads the RomM version", async () => {
  expect(await new RommClient(http(), { url: base, apiKey: TOKEN }).test()).toMatchObject({ ok: true, version: "4.4.0" });
  const refused = await new RommClient(http(), { url: base, apiKey: "rmm_wrong" }).test();
  expect(refused).toMatchObject({ ok: false, version: "4.4.0" });
  expect(refused.detail).toContain("rejected");
  expect(JSON.stringify(refused)).not.toContain("rmm_wrong");
});

it("authenticates with HTTP Basic when no token is set, and reads platforms tolerantly", async () => {
  const platforms = await new RommClient(http(), { url: `${base}/`, username: "player", password: "secret-pass" }).platforms();
  expect(platforms).toEqual([
    { id: 3, fsSlug: "ps", name: "PlayStation" },
    { id: 7, fsSlug: "gba", name: "Game Boy Advance" },
  ]);
  await expect(new RommClient(http(), { url: base }).platforms()).rejects.toThrow("API token");
});

it("starts a quick scan of the named platforms only and reports RomM's answer", async () => {
  const client = new RommClient(http(), { url: base, apiKey: TOKEN });
  expect(await client.scanPlatforms([3, 7])).toEqual({ state: "started", taskId: "job-1" });
  expect(calls.at(-1)).toMatchObject({ method: "POST", path: "/api/tasks/scan", body: { platforms: [3, 7] } });
  scanStatus = 409;
  expect(await client.scanPlatforms([3])).toEqual({ state: "busy" });
  scanStatus = 503;
  expect(await client.scanPlatforms([3])).toEqual({ state: "no-worker" });
  scanStatus = 404;
  expect(await client.scanPlatforms([3])).toEqual({ state: "unsupported" });
  scanStatus = 500;
  await expect(client.scanPlatforms([3])).rejects.toThrow();
  await expect(client.scanPlatforms([])).rejects.toThrow("at least one platform");
});

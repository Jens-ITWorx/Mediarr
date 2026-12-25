import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { CrossSeedClient } from "./crossseed.js";

let server: Server, base: string, status: number;
let calls: { method: string | undefined; path: string; key: string | undefined; body: string }[];
beforeEach(async () => {
  calls = [];
  status = 204;
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (part) => (body += String(part)));
    request.on("end", () => {
      calls.push({ method: request.method, path: request.url ?? "", key: request.headers["x-api-key"] as string | undefined, body });
      if (request.url === "/api/ping") return response.writeHead(200).end("OK");
      response.writeHead(status).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
});
afterEach(() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))));

const client = (apiKey?: string) =>
  new CrossSeedClient(new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 }), {
    url: base,
    ...(apiKey === undefined ? {} : { apiKey }),
  });

it("tests reachability through the unauthenticated ping", async () => {
  expect(await client("k").test()).toMatchObject({ ok: true });
  expect(calls).toEqual([{ method: "GET", path: "/api/ping", key: undefined, body: "" }]);
  expect((await client().test()).detail).toMatch(/no API key/);
});

it("posts only the lower-case infohash as a form field with the API key header", async () => {
  expect(await client("k").notifyCompleted("ABCDEF0123456789ABCDEF0123456789ABCDEF01")).toBe("queued");
  expect(calls).toEqual([
    { method: "POST", path: "/api/webhook", key: "k", body: "infoHash=abcdef0123456789abcdef0123456789abcdef01" },
  ]);
});

it("classifies refusals and lets server errors retry", async () => {
  const hash = "a".repeat(40);
  status = 401;
  expect(await client("k").notifyCompleted(hash)).toBe("unauthorized");
  status = 400;
  expect(await client("k").notifyCompleted(hash)).toBe("rejected");
  status = 500;
  await expect(client("k").notifyCompleted(hash)).rejects.toThrow();
  await expect(client("k").notifyCompleted("/data/library/movie.mkv")).rejects.toThrow(/infohash/);
  expect(calls.filter((call) => call.body.includes("/data/"))).toEqual([]);
});

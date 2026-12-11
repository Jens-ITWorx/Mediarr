import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { TdarrClient } from "./tdarr.js";
let server: Server, base: string;
let required: string | null, statisticsStatus: number;
let calls: { path: string; key: string | undefined; body: unknown }[];
beforeEach(async () => {
  required = "tapi_disposable_unit_key";
  statisticsStatus = 200;
  calls = [];
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (part) => (body += String(part)));
    request.on("end", () => {
      const parsed = body ? JSON.parse(body) : undefined;
      const path = request.url ?? "";
      const key = request.headers["x-api-key"] as string | undefined;
      calls.push({ path, key, body: parsed });
      const send = (status: number, value: unknown) =>
        response
          .writeHead(status, { "content-type": "application/json" })
          .end(JSON.stringify(value));
      if (path === "/api/v2/status") return send(200, { status: "good" });
      if (required && key !== required) return send(401, {});
      if (path === "/api/v2/cruddb")
        return parsed.data.collection === "StatisticsJSONDB"
          ? send(statisticsStatus, { tdarrVersion: "3.04.00" })
          : send(200, [
              {
                _id: "owned",
                name: "Owned",
                folder: "/stage",
                output: "/output",
                folderToFolderConversion: true,
              },
            ]);
      if (path === "/api/v2/get-nodes")
        return send(200, { node: { nodeName: "CPU", workers: { one: {} } } });
      response.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(
  () =>
    new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    )
);
const client = (apiKey?: string) =>
  new TdarrClient(new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 }), {
    url: base,
    libraryId: "default",
    ...(apiKey === undefined ? {} : { apiKey }),
  });

it("authenticates every actual HTTP capability with the configured API key", async () => {
  const adapter = client(required!);
  expect(await adapter.test()).toMatchObject({ ok: true, version: "3.04.00" });
  expect(await adapter.nodes()).toEqual([{ id: "node", name: "CPU", workers: 1 }]);
  expect(await adapter.libraries()).toEqual([
    {
      id: "owned",
      name: "Owned",
      folder: "/stage",
      output: "/output",
      folderToFolderConversion: true,
    },
  ]);
  await adapter.requestScan(["/stage/one.mkv"]);
  await adapter.requestScanIn("secondary", ["/stage/two.mkv"]);
  expect(calls).toHaveLength(6);
  expect(calls.every((call) => call.key === required)).toBe(true);
  expect(
    calls.slice(-2).map((call) => (call.body as { data: { scanConfig: unknown } }).data.scanConfig)
  ).toEqual([
    { dbID: "default", arrayOrPath: ["/stage/one.mkv"], mode: "scanFolderWatcher" },
    { dbID: "secondary", arrayOrPath: ["/stage/two.mkv"], mode: "scanFolderWatcher" },
  ]);
});

it.each([undefined, "wrong-fixture-key"])(
  "does not report public status as authenticated when protected reads reject %#",
  async (key) => {
    const health = await client(key).test();
    expect(health).toMatchObject({
      ok: false,
      detail: "reachable but API key required or rejected",
    });
    expect(calls.map((call) => call.path)).toEqual(["/api/v2/status", "/api/v2/cruddb"]);
    expect(JSON.stringify(health)).not.toContain("wrong-fixture-key");
  }
);

it("does not swallow a forbidden protected-read response", async () => {
  statisticsStatus = 403;
  expect(await client(required!).test()).toMatchObject({
    ok: false,
    detail: "reachable but API key required or rejected",
  });
});

it.each([undefined, ""])(
  "keeps genuinely accepted anonymous servers compatible %#",
  async (key) => {
    required = null;
    expect(await client(key).test()).toMatchObject({ ok: true, version: "3.04.00" });
    expect(calls.every((call) => call.key === undefined)).toBe(true);
  }
);

it("keeps version unknown for a legacy server without the optional statistics endpoint", async () => {
  required = null;
  statisticsStatus = 404;
  expect(await client().test()).toMatchObject({ ok: true });
  expect((await client().test()).version).toBeUndefined();
});

it("rejects control characters before dispatch without disclosing the key", async () => {
  const health = await client("private-fixture-key\r\nInjected: value").test();
  expect(health.ok).toBe(false);
  expect(health.detail).toContain("invalid characters");
  expect(JSON.stringify(health)).not.toContain("private-fixture-key");
  expect(calls).toEqual([]);
});

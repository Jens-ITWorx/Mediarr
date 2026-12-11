import http from "node:http";
import type dns from "node:dns";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SafeHttpClient } from "./client.js";

/**
 * DNS-rebinding controlled-resolver test (M01 review finding, closed in M15). The attack:
 * a hostname resolves to a public address during "validation", then to a private address for
 * the actual connection. Mediarr's defense is structural — filtering happens inside the
 * connector's OWN lookup, so the address that is validated IS the address that is dialed.
 * This test drives that lookup with a hostile resolver directly.
 */

let server: http.Server;
let port: number;

beforeAll(async () => {
  server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end('{"private":"content"}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
});

afterAll(() => server.close());

function resolverReturning(sequence: string[][]): typeof dns.lookup {
  let call = 0;
  return ((hostname: string, _opts: unknown, callback: (err: Error | null, addrs: unknown) => void) => {
    const addresses = sequence[Math.min(call, sequence.length - 1)]!;
    call++;
    callback(
      null,
      addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }))
    );
  }) as unknown as typeof dns.lookup;
}

describe("DNS rebinding", () => {
  it.each([
    ["recovers an allowlisted RPC endpoint", ["deluge.internal"], "EAI_AGAIN", 1, 2, 1],
    ["still refuses a private answer on retry", [], "EAI_AGAIN", 1, 2, 0],
    ["does not repeat a permanent lookup failure", ["deluge.internal"], "ENOTFOUND", 1, 1, 0],
    ["stops after one transient lookup retry", ["deluge.internal"], "EAI_AGAIN", 2, 2, 0],
  ] as const)("%s", async (_scenario, allowPrivateHosts, code, failures, lookups, requests) => {
    let lookupCount = 0;
    let requestCount = 0;
    const countRpc = (request: http.IncomingMessage) => {
      if (request.method === "POST" && request.url === "/deluge-rpc") requestCount++;
    };
    server.on("request", countRpc);
    const lookup = ((
      _hostname: string,
      _options: unknown,
      callback: (error: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void
    ) => {
      lookupCount++;
      if (lookupCount <= failures) {
        callback(Object.assign(new Error(`getaddrinfo ${code}`), { code }), []);
      } else {
        callback(null, [{ address: "127.0.0.1", family: 4 }]);
      }
    }) as typeof dns.lookup;
    const client = new SafeHttpClient({ allowPrivateHosts: [...allowPrivateHosts], retries: 0, lookup });
    try {
      const request = client.request(`http://deluge.internal:${port}/deluge-rpc`, {
        method: "POST",
        redirect: "manual",
        body: JSON.stringify({ method: "core.add_torrent_file" }),
      });
      if (requests) await expect(request).resolves.toMatchObject({ statusCode: 200 });
      else await expect(request).rejects.toThrow(allowPrivateHosts.length ? code : /private|blocked/i);
      expect(lookupCount).toBe(lookups);
      expect(requestCount).toBe(requests);
    } finally {
      server.off("request", countRpc);
      await client.close();
    }
  });

  it("blocks a hostname that rebinds to a private address at connect time", async () => {
    // resolver answers loopback for the connection attempt — must be refused even though the
    // hostname LOOKS public, because the dialed address is what gets validated
    const client = new SafeHttpClient({
      allowPrivateHosts: [],
      retries: 0,
      lookup: resolverReturning([["127.0.0.1"]]),
    });
    await expect(client.request(`http://public-looking.example:${port}/steal`)).rejects.toThrow(
      /private|blocked/i
    );
  });

  it("blocks when the resolver alternates public→private (classic rebinding)", async () => {
    const client = new SafeHttpClient({
      allowPrivateHosts: [],
      retries: 1,
      lookup: resolverReturning([["93.184.216.34"], ["127.0.0.1"]]),
    });
    // first answer is a public address nothing listens on (connect fails fast), the rebound
    // second answer is private and must be filtered — never reaching the local server
    let leaked = false;
    server.once("request", () => {
      leaked = true;
    });
    await expect(
      client.request(`http://rebinder.example:${port}/steal`, { timeoutMs: 1_500 })
    ).rejects.toThrow();
    expect(leaked).toBe(false);
  });

  it("filters private addresses OUT of mixed answers instead of using them", async () => {
    const client = new SafeHttpClient({
      allowPrivateHosts: [],
      retries: 0,
      lookup: resolverReturning([["127.0.0.1", "93.184.216.34"]]),
    });
    let leaked = false;
    server.once("request", () => {
      leaked = true;
    });
    await expect(
      client.request(`http://mixed.example:${port}/steal`, { timeoutMs: 1_500 })
    ).rejects.toThrow(); // public addr unreachable → error, but the private one was never dialed
    expect(leaked).toBe(false);
  });

  it("explicitly allowlisted hosts may resolve private (self-hosted services)", async () => {
    const client = new SafeHttpClient({
      allowPrivateHosts: ["homelab.internal"],
      retries: 0,
      lookup: resolverReturning([["127.0.0.1"]]),
    });
    const res = await client.request(`http://homelab.internal:${port}/ok`);
    expect(res.statusCode).toBe(200);
  });
});

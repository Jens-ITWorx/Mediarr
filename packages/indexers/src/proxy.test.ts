import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HttpRequestError, SafeHttpClient } from "@mediarr/networking";
import { FlareSolverrHttp, parseProxyConfig } from "./proxy.js";

const CAPS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<caps>
  <searching>
    <search available="yes" supportedParams="q"/>
    <tv-search available="yes" supportedParams="q,season,ep"/>
    <movie-search available="yes" supportedParams="q,imdbid"/>
  </searching>
  <categories>
    <category id="2000" name="Movies"/>
  </categories>
</caps>`;

describe("parseProxyConfig", () => {
  it("accepts flaresolverr with an http(s) url, falls back to none otherwise", () => {
    expect(parseProxyConfig(null)).toEqual({ kind: "none" });
    expect(parseProxyConfig("not json")).toEqual({ kind: "none" });
    expect(parseProxyConfig('{"kind":"flaresolverr"}')).toEqual({ kind: "none" }); // url required
    expect(parseProxyConfig('{"kind":"flaresolverr","url":"file:///solver"}')).toEqual({ kind: "none" });
    expect(parseProxyConfig('{"kind":"flaresolverr","url":"http://solver:8191"}')).toEqual({
      kind: "flaresolverr",
      url: "http://solver:8191",
    });
    expect(parseProxyConfig('{"kind":"flaresolverr","url":"http://solver:8191","acknowledgeRisk":true}')).toEqual({
      kind: "flaresolverr",
      url: "http://solver:8191",
      acknowledgeRisk: true,
    });
    // only a literal true counts as an acknowledgement
    expect(parseProxyConfig('{"kind":"flaresolverr","url":"http://solver:8191","acknowledgeRisk":"yes"}')).toEqual({
      kind: "flaresolverr",
      url: "http://solver:8191",
    });
  });
});

const INDEXER = "tracker.example";
const publicLookup = async () => [{ address: "93.184.216.34" }];

describe("FlareSolverrHttp", () => {
  let solver: http.Server;
  let base: string;
  const solverRequests: { url: string; method: string; body: { cmd?: string; url?: string; maxTimeout?: number } }[] = [];

  beforeAll(async () => {
    // Mock FlareSolverr v1: envelope {status, solution:{url, status, headers, response}}
    solver = http.createServer((req, res) => {
      let data = "";
      req.on("data", (c: Buffer) => (data += c.toString()));
      req.on("end", () => {
        const body = JSON.parse(data) as { cmd: string; url: string };
        solverRequests.push({ url: req.url ?? "", method: req.method ?? "", body });
        const target = new URL(body.url);
        const reply = (envelope: unknown) =>
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(envelope));
        const solved = (extra: Record<string, unknown>) =>
          reply({ status: "ok", solution: { url: body.url, status: 200, headers: {}, response: CAPS_XML, ...extra } });
        switch (target.searchParams.get("t")) {
          case "caps":
            return solved({ headers: { "Content-Type": "application/xml" } });
          case "blocked":
            return reply({ status: "error", message: "challenge not solved" });
          case "nosolution":
            return reply({ status: "ok" });
          case "loopback":
            return solved({ url: "http://127.0.0.1:9117/admin" });
          case "lan":
            return solved({ url: "http://192.168.1.10/" });
          case "scheme":
            return solved({ url: `ftp://${INDEXER}/caps` });
          case "big":
            return solved({ response: "x".repeat(4096) });
          case "forbidden":
            return solved({ status: 403, response: "" });
          default:
            return reply({ status: "ok", solution: { url: body.url, status: 200, headers: {}, response: "" } });
        }
      });
    });
    await new Promise<void>((resolve) => solver.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(solver.address() as { port: number }).port}`;
  });

  afterAll(() => solver.close());

  // The solver is a loopback/LAN host: it is reachable only because it is explicitly allowlisted,
  // exactly like any other operator-configured LAN integration.
  const inner = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 });
  const acknowledged = () => new FlareSolverrHttp(inner, base, INDEXER, { acknowledgeRisk: true, lookup: publicLookup, maxTimeoutMs: 5_000 });

  it("fails closed before contacting the solver when the risk is not acknowledged", async () => {
    const before = solverRequests.length;
    await expect(new FlareSolverrHttp(inner, base, INDEXER).request(`http://${INDEXER}/api?t=caps`))
      .rejects.toThrow(/Chromium can bypass configured proxies/);
    await expect(new FlareSolverrHttp(inner, base, INDEXER, { acknowledgeRisk: false }).request(`http://${INDEXER}/api?t=caps`))
      .rejects.toThrow(/requests are disabled/);
    expect(solverRequests).toHaveLength(before);
  });

  it("delegates an acknowledged GET to the indexer host as FlareSolverr v1 request.get", async () => {
    const response = await acknowledged().request(`https://${INDEXER}/api?t=caps&apikey=secret`);
    expect(response.statusCode).toBe(200);
    expect(response.text()).toBe(CAPS_XML);
    expect(response.body.equals(Buffer.from(CAPS_XML))).toBe(true);
    expect(response.headers["content-type"]).toBe("application/xml");
    expect(response.url).toBe(`https://${INDEXER}/api?t=caps&apikey=secret`);
    expect(solverRequests.at(-1)).toMatchObject({
      url: "/v1",
      method: "POST",
      body: { cmd: "request.get", url: `https://${INDEXER}/api?t=caps&apikey=secret`, maxTimeout: 5_000 },
    });
  });

  it("does not double the /v1 suffix when the operator already supplied it", async () => {
    await new FlareSolverrHttp(inner, `${base}/v1/`, INDEXER, { acknowledgeRisk: true, lookup: publicLookup }).request(`http://${INDEXER}/api?t=caps`);
    expect(solverRequests.at(-1)?.url).toBe("/v1");
  });

  it("refuses targets outside the indexer host before contacting the solver", async () => {
    const before = solverRequests.length;
    await expect(acknowledged().request("http://other.example/api?t=caps")).rejects.toThrow(/indexer's own host/);
    await expect(acknowledged().request(`http://${INDEXER}:8080/api?t=caps`)).rejects.toThrow(/indexer's own host/);
    await expect(acknowledged().request("http://127.0.0.1/api?t=caps")).rejects.toThrow(/private address/);
    await expect(acknowledged().request("http://192.168.1.10/api?t=caps")).rejects.toThrow(/private address/);
    await expect(new FlareSolverrHttp(inner, base, "localhost", { acknowledgeRisk: true, lookup: publicLookup }).request("http://localhost/api?t=caps"))
      .rejects.toThrow(/localhost/);
    expect(solverRequests).toHaveLength(before);
  });

  it("refuses an indexer name that resolves to a private address unless allowlisted", async () => {
    const before = solverRequests.length;
    const rebound = (address: string) =>
      new FlareSolverrHttp(inner, base, INDEXER, {
        acknowledgeRisk: true,
        lookup: async () => [{ address: "93.184.216.34" }, { address }],
      });
    await expect(rebound("192.168.1.10").request(`http://${INDEXER}/api?t=caps`)).rejects.toThrow(/resolves to a private address/);
    await expect(rebound("127.0.0.1").request(`http://${INDEXER}/api?t=caps`)).rejects.toThrow(/resolves to a private address/);
    await expect(
      new FlareSolverrHttp(inner, base, INDEXER, {
        acknowledgeRisk: true,
        lookup: async () => {
          throw new Error("ENOTFOUND");
        },
      }).request(`http://${INDEXER}/api?t=caps`)
    ).rejects.toThrow(/could not be resolved/);
    expect(solverRequests).toHaveLength(before);
    // An operator-allowlisted LAN indexer is delegated without the lookup.
    const lan = new FlareSolverrHttp(inner, base, INDEXER, {
      acknowledgeRisk: true,
      targetPolicy: { allowPrivateHosts: [INDEXER] },
      lookup: async () => [{ address: "192.168.1.10" }],
    });
    await lan.request(`http://${INDEXER}/api?t=caps`);
    expect(solverRequests).toHaveLength(before + 1);
  });

  it("refuses a solution that ended on another host or scheme", async () => {
    await expect(acknowledged().request(`http://${INDEXER}/api?t=loopback`)).rejects.toThrow(/left the indexer host \(127\.0\.0\.1:9117\)/);
    await expect(acknowledged().request(`http://${INDEXER}/api?t=lan`)).rejects.toThrow(/left the indexer host \(192\.168\.1\.10\)/);
    await expect(acknowledged().request(`http://${INDEXER}/api?t=scheme`)).rejects.toThrow(/disallowed scheme ftp:/);
  });

  it("treats a non-ok status or a missing solution as an error", async () => {
    await expect(acknowledged().request(`http://${INDEXER}/api?t=blocked`)).rejects.toThrow(/could not solve the request: challenge not solved/);
    await expect(acknowledged().request(`http://${INDEXER}/api?t=nosolution`)).rejects.toThrow(/no usable solution/);
  });

  it("maps solved HTTP errors to HttpRequestError and enforces the response size cap", async () => {
    const forbidden = await acknowledged().request(`http://${INDEXER}/api?t=forbidden`).catch((err: unknown) => err);
    expect(forbidden).toBeInstanceOf(HttpRequestError);
    expect((forbidden as HttpRequestError).statusCode).toBe(403);
    await expect(acknowledged().request(`http://${INDEXER}/api?t=big`, { maxResponseBytes: 1024 })).rejects.toThrow(/exceeded 1024 bytes/);
    const fits = await acknowledged().request(`http://${INDEXER}/api?t=big`, { maxResponseBytes: 8192 });
    expect(fits.body).toHaveLength(4096);
  });

  it("redacts credentials from refusal errors", async () => {
    const err = (await acknowledged().request("http://other.example/api?apikey=topsecret").catch((e: unknown) => e)) as HttpRequestError;
    expect(err).toBeInstanceOf(HttpRequestError);
    expect(err.url).not.toContain("topsecret");
  });

  it("calls FlareSolverr through its own client when one is given", async () => {
    const wrapped = { request: () => Promise.reject(new Error("the site's client must not be used")) };
    const own = new FlareSolverrHttp(wrapped, base, INDEXER, { acknowledgeRisk: true, lookup: publicLookup, solver: inner });
    expect((await own.request(`https://${INDEXER}/api?t=caps`)).text()).toBe(CAPS_XML);
  });

  it("keeps non-GET traffic on the wrapped SafeHttpClient", async () => {
    const response = await new FlareSolverrHttp(inner, "http://unused.invalid", INDEXER, { acknowledgeRisk: true, lookup: publicLookup }).request(base, {
      method: "POST",
      body: JSON.stringify({ cmd: "noop", url: "http://example.test" }),
    });
    expect(response.statusCode).toBe(200);
    expect(solverRequests.at(-1)?.url).toBe("/");
    expect(solverRequests.at(-1)?.method).toBe("POST");
  });
});

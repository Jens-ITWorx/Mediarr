import type dns from "node:dns";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BlockedTargetError,
  HttpRequestError,
  ProxyConfigError,
  SafeHttpClient,
  detectChallenge,
  parseOutboundProxy,
} from "./index.js";

/** Master TODO 186 — per-provider HTTP(S)/SOCKS5 proxy routing keeps the destination policy. */

let target: http.Server;
let targetPort: number;
let httpProxy: http.Server;
let httpProxyPort: number;
let socksProxy: net.Server;
let socksProxyPort: number;
const connectLog: { target: string; auth: string | undefined }[] = [];
const socksLog: { host: string; port: number; user: string | null; pass: string | null }[] = [];
let challengeHits = 0;

/** the test resolver: every provider name is "public", private.example maps to the LAN */
const fakeLookup = ((hostname: string, options: unknown, callback: unknown) => {
  const cb = (typeof options === "function" ? options : callback) as (
    err: NodeJS.ErrnoException | null,
    addresses: dns.LookupAddress[] | string,
    family?: number
  ) => void;
  const address =
    hostname === "private.example"
      ? "10.0.0.5"
      : hostname === "127.0.0.1"
        ? "127.0.0.1"
        : "93.184.216.34";
  cb(null, [{ address, family: 4 }]);
}) as unknown as typeof dns.lookup;

beforeAll(async () => {
  target = http.createServer((req, res) => {
    if (req.url === "/challenge") {
      challengeHits++;
      res.writeHead(503, {
        "content-type": "text/html",
        "cf-mitigated": "challenge",
        server: "cloudflare",
      });
      res.end(
        "<html><head><title>Just a moment...</title></head><body>cf-chl-widget</body></html>"
      );
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ host: req.headers.host, cookie: req.headers.cookie ?? null }));
  });
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  targetPort = (target.address() as AddressInfo).port;

  // HTTP CONNECT proxy: tunnels every target to the local fixture server
  httpProxy = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  httpProxy.on("connect", (req, socket: net.Socket, head) => {
    connectLog.push({ target: req.url ?? "", auth: req.headers["proxy-authorization"] });
    const upstream = net.connect(targetPort, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  await new Promise<void>((resolve) => httpProxy.listen(0, "127.0.0.1", resolve));
  httpProxyPort = (httpProxy.address() as AddressInfo).port;

  // Minimal SOCKS5 (RFC 1928/1929) proxy with username/password auth
  socksProxy = net.createServer((socket) => {
    let stage = 0;
    let buffer = Buffer.alloc(0);
    let user: string | null = null;
    let pass: string | null = null;
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === 0 && buffer.length >= 2 && buffer.length >= 2 + buffer[1]!) {
        const methods = [...buffer.subarray(2, 2 + buffer[1]!)];
        buffer = buffer.subarray(2 + buffer[1]!);
        if (methods.includes(2)) {
          socket.write(Buffer.from([5, 2]));
          stage = 1;
        } else {
          socket.write(Buffer.from([5, 0]));
          stage = 2;
        }
      }
      if (stage === 1 && buffer.length >= 2) {
        const ulen = buffer[1]!;
        if (buffer.length < 3 + ulen) return;
        const plen = buffer[2 + ulen]!;
        if (buffer.length < 3 + ulen + plen) return;
        user = buffer.subarray(2, 2 + ulen).toString();
        pass = buffer.subarray(3 + ulen, 3 + ulen + plen).toString();
        buffer = buffer.subarray(3 + ulen + plen);
        socket.write(Buffer.from([1, 0]));
        stage = 2;
      }
      if (stage === 2 && buffer.length >= 5) {
        const atyp = buffer[3]!;
        let host = "";
        let offset = 4;
        if (atyp === 3) {
          const len = buffer[4]!;
          if (buffer.length < 5 + len + 2) return;
          host = buffer.subarray(5, 5 + len).toString();
          offset = 5 + len;
        } else if (atyp === 1) {
          if (buffer.length < 10) return;
          host = [...buffer.subarray(4, 8)].join(".");
          offset = 8;
        }
        const port = buffer.readUInt16BE(offset);
        socksLog.push({ host, port, user, pass });
        socket.off("data", onData);
        stage = 3;
        const upstream = net.connect(targetPort, "127.0.0.1", () => {
          socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
          upstream.pipe(socket);
          socket.pipe(upstream);
        });
        upstream.on("error", () => socket.destroy());
        socket.on("error", () => upstream.destroy());
      }
    };
    socket.on("data", onData);
  });
  await new Promise<void>((resolve) => socksProxy.listen(0, "127.0.0.1", resolve));
  socksProxyPort = (socksProxy.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise((r) => target.close(r));
  await new Promise((r) => httpProxy.close(r));
  await new Promise((r) => socksProxy.close(r));
});

const proxyPolicy = { allowPrivateHosts: ["127.0.0.1"] };

describe("parseOutboundProxy", () => {
  it("normalises schemes and splits credentials off the stored URL", () => {
    expect(parseOutboundProxy("socks5h://alice:s%40cret@Proxy.Example:9050")).toEqual({
      url: "socks5://proxy.example:9050",
      scheme: "socks5",
      hostname: "proxy.example",
      port: 9050,
      username: "alice",
      password: "s@cret",
    });
    expect(parseOutboundProxy("http://10.0.0.2").url).toBe("http://10.0.0.2:80");
    expect(parseOutboundProxy("socks://proxy.example").url).toBe("socks5://proxy.example:1080");
  });

  it("rejects unsupported or ambiguous proxy URLs", () => {
    for (const bad of [
      "ftp://proxy.example",
      "socks4://proxy.example",
      "http://proxy.example/path",
      "http://proxy.example?x=1",
      "not a url",
      "",
    ])
      expect(() => parseOutboundProxy(bad), bad).toThrow(ProxyConfigError);
  });
});

describe("SafeHttpClient through a proxy", () => {
  it("tunnels through an HTTP CONNECT proxy with credentials and reports a credential-free URL", async () => {
    const client = new SafeHttpClient({
      allowPrivateHosts: [],
      lookup: fakeLookup,
      retries: 0,
      proxy: {
        url: `http://127.0.0.1:${httpProxyPort}`,
        username: "u1",
        password: "p1",
        proxyPolicy,
      },
    });
    try {
      expect(client.proxyUrl).toBe(`http://127.0.0.1:${httpProxyPort}`);
      const res = await client.request(`http://provider.example:${targetPort}/ok`);
      expect((res.json() as { host: string }).host).toBe(`provider.example:${targetPort}`);
      const entry = connectLog.at(-1)!;
      expect(entry.target).toBe(`provider.example:${targetPort}`);
      expect(entry.auth).toBe(`Basic ${Buffer.from("u1:p1").toString("base64")}`);
    } finally {
      await client.close();
    }
  });

  it("tunnels through a SOCKS5 proxy with username/password auth", async () => {
    const client = new SafeHttpClient({
      allowPrivateHosts: [],
      lookup: fakeLookup,
      retries: 0,
      proxy: {
        url: `socks5://127.0.0.1:${socksProxyPort}`,
        username: "sockuser",
        password: "sockpass",
        proxyPolicy,
      },
    });
    try {
      const res = await client.request(`http://provider.example:${targetPort}/ok`);
      expect((res.json() as { host: string }).host).toBe(`provider.example:${targetPort}`);
      expect(socksLog.at(-1)).toEqual({
        host: "provider.example",
        port: targetPort,
        user: "sockuser",
        pass: "sockpass",
      });
    } finally {
      await client.close();
    }
  });

  it("still refuses destinations that resolve to a private address", async () => {
    const client = new SafeHttpClient({
      allowPrivateHosts: [],
      lookup: fakeLookup,
      retries: 0,
      proxy: { url: `http://127.0.0.1:${httpProxyPort}`, proxyPolicy },
    });
    const before = connectLog.length;
    try {
      await expect(
        client.request(`http://private.example:${targetPort}/ok`)
      ).rejects.toBeInstanceOf(BlockedTargetError);
      await expect(client.request(`http://localhost:${targetPort}/ok`)).rejects.toBeInstanceOf(
        BlockedTargetError
      );
      await expect(client.request(`http://10.1.2.3:${targetPort}/ok`)).rejects.toBeInstanceOf(
        BlockedTargetError
      );
      expect(connectLog.length).toBe(before); // the proxy was never asked
    } finally {
      await client.close();
    }
  });

  it("refuses a private proxy host that the proxy policy does not allowlist", async () => {
    const client = new SafeHttpClient({
      allowPrivateHosts: [],
      lookup: fakeLookup,
      retries: 0,
      proxy: { url: `http://127.0.0.1:${httpProxyPort}`, proxyPolicy: { allowPrivateHosts: [] } },
    });
    try {
      await expect(
        client.request(`http://provider.example:${targetPort}/ok`)
      ).rejects.toBeInstanceOf(BlockedTargetError);
    } finally {
      await client.close();
    }
  });

  it("never retries a browser-check page and keeps the page out of enumerable error fields", async () => {
    const client = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 2 });
    try {
      challengeHits = 0;
      const err = (await client
        .request(`http://127.0.0.1:${targetPort}/challenge`)
        .catch((e: unknown) => e)) as HttpRequestError;
      expect(err).toBeInstanceOf(HttpRequestError);
      expect(err.statusCode).toBe(503);
      expect(challengeHits).toBe(1);
      expect(err.bodyExcerpt).toContain("Just a moment");
      expect(Object.keys(err)).not.toContain("bodyExcerpt");
      expect(JSON.stringify(err)).not.toContain("Just a moment");
      expect(
        detectChallenge({ status: err.statusCode, headers: err.headers, body: err.bodyExcerpt })
      ).toBe("cloudflare");
    } finally {
      await client.close();
    }
  });
});

describe("detectChallenge", () => {
  const jsd = '<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>';
  const cfChallenge =
    '<html><head><title>Just a moment...</title></head><body><script>window._cf_chl_opt={cvId:"3"};</script>' +
    '<script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script></body></html>';

  it("recognises challenge markers but not ordinary error pages", () => {
    expect(detectChallenge({ status: 403, body: cfChallenge })).toBe("cloudflare");
    expect(
      detectChallenge({
        status: 403,
        body: '<title>Just a moment...</title><script src="/cdn-cgi/challenge-platform/h/b"></script>',
      })
    ).toBe("cloudflare");
    expect(detectChallenge({ status: 503, body: "<html><title>Just a moment...</title>" })).toBe(
      "cloudflare"
    );
    expect(detectChallenge({ status: 200, body: cfChallenge })).toBe("cloudflare");
    expect(detectChallenge({ status: 200, headers: { "cf-mitigated": "challenge" } })).toBe(
      "cloudflare"
    );
    expect(
      detectChallenge({
        status: 403,
        headers: { server: "ddos-guard" },
        body: '<html><title>DDoS-Guard</title><script src="/.well-known/ddos-guard/check?context=free_splash"></script></html>',
      })
    ).toBe("ddos-guard");
    expect(
      detectChallenge({ status: 403, body: "<html><title>Please solve the CAPTCHA</title>" })
    ).toBe("captcha");
    expect(detectChallenge({ status: 429, body: '<div class="g-recaptcha"></div>' })).toBe(
      "captcha"
    );
    expect(
      detectChallenge({ status: 403, body: "<html><title>Forbidden</title></html>" })
    ).toBeNull();
    expect(detectChallenge({ status: 503, body: "Service Unavailable" })).toBeNull();
    expect(detectChallenge({ status: 200, body: '{"data":[]}' })).toBeNull();
    expect(detectChallenge({ status: 200, body: "<title>captcha fan site</title>" })).toBeNull();
  });

  it("does not treat Cloudflare's injected JavaScript detections as a challenge", () => {
    const maintenance = `<html><head><title>Down for maintenance</title></head><body>Back soon${jsd}</body></html>`;
    for (const status of [503, 429, 403, 200])
      expect(detectChallenge({ status, body: maintenance }), String(status)).toBeNull();
    // the orchestration path alone, without the challenge object or title, is not enough
    expect(
      detectChallenge({ status: 503, body: '<script src="/cdn-cgi/challenge-platform/h/b"></script>' })
    ).toBeNull();
  });

  it("ignores bare body markers on non-challenge statuses and weak markers on 2xx", () => {
    expect(detectChallenge({ status: 500, body: cfChallenge })).toBeNull();
    expect(detectChallenge({ status: 404, body: '<div class="h-captcha"></div>' })).toBeNull();
    expect(detectChallenge({ status: 200, body: "<html><title>Just a moment...</title>" })).toBeNull();
    expect(detectChallenge({ status: 200, body: '<div class="g-recaptcha"></div>' })).toBeNull();
    expect(
      detectChallenge({ status: 503, headers: { server: "ddos-guard" }, body: "<html>origin down, ddos-guard</html>" })
    ).toBeNull();
  });
});

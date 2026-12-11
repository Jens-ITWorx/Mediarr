import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { openSearchDescription, openSearchOrigin, registerOpenSearchRoute } from "./opensearch.js";

describe("OpenSearch description (SN052)", () => {
  it("names only a plain http(s) origin", () => {
    expect(openSearchOrigin("https", "mediarr.example.lan")).toBe("https://mediarr.example.lan");
    expect(openSearchOrigin("http", "192.168.50.10:8787")).toBe("http://192.168.50.10:8787");
    expect(openSearchOrigin("http", "[::1]:3000")).toBe("http://[::1]:3000");
    expect(openSearchOrigin("http", 'evil"><x')).toBeNull();
    expect(openSearchOrigin("http", "a/b")).toBeNull();
    expect(openSearchOrigin("http", undefined)).toBeNull();
    expect(openSearchOrigin("ftp", "host")).toBeNull();
  });

  it("opens the palette with the search terms", () => {
    const doc = openSearchDescription("https://mediarr.example.lan");
    expect(doc).toContain('template="https://mediarr.example.lan/?palette={searchTerms}"');
    expect(doc).toContain("<ShortName>Mediarr</ShortName>");
    expect(openSearchDescription("http://a&b")).toContain("http://a&amp;b/?palette=");
  });

  it("is served with its own content type and refuses a forged host", async () => {
    const app = Fastify();
    registerOpenSearchRoute(app);
    await app.ready();
    const ok = await app.inject({ method: "GET", url: "/opensearch.xml", headers: { host: "tower.lan:8787" } });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["content-type"]).toContain("application/opensearchdescription+xml");
    expect(ok.body).toContain('template="http://tower.lan:8787/?palette={searchTerms}"');
    const forged = await app.inject({ method: "GET", url: "/opensearch.xml", headers: { host: "x\"/><a" } });
    expect(forged.statusCode).toBe(404);
    await app.close();
  });
});
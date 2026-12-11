import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { contentSecurityPolicy, serializeCsp } from "./plugins/securityHeaders.js";

/**
 * Security headers (§22–§24). A CSP is only worth having if the dangerous escapes are actually
 * absent, so these assert the ABSENCE of `unsafe-inline`/`unsafe-eval` in script-src and of wildcard
 * sources — a policy that merely exists proves nothing.
 */

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-sec-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 10_000, dataDir: tmp });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
});
afterAll(async () => {
  await app?.close();
  await dbCtx?.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

async function headers(url = "/api/v1/system/health"): Promise<Record<string, string>> {
  const res = await app.inject({ method: "GET", url });
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(res.headers)) {
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
  }
  return out;
}

function directive(csp: string, name: string): string[] {
  const part = csp
    .split(";")
    .map((p) => p.trim())
    .find((p) => p === name || p.startsWith(`${name} `));
  if (!part) return [];
  return part.split(/\s+/).slice(1);
}

describe("the policy is present on every response", () => {
  it("sets a Content-Security-Policy", async () => {
    expect((await headers())["content-security-policy"]).toBeTruthy();
  });

  it("sets it on static/SPA responses too, not only the API", async () => {
    const h = await headers("/");
    expect(h["content-security-policy"]).toBeTruthy();
  });

  it("sets it on an error response", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/does-not-exist" });
    expect(res.headers["content-security-policy"]).toBeTruthy();
  });
});

describe("the dangerous escapes are ABSENT", () => {
  it("script-src allows no unsafe-inline and no unsafe-eval", async () => {
    const csp = (await headers())["content-security-policy"]!;
    const script = directive(csp, "script-src");
    expect(script).toEqual(["'self'"]);
    expect(script).not.toContain("'unsafe-inline'");
    expect(script).not.toContain("'unsafe-eval'");
  });

  it("default-src is 'none' so every capability must be granted explicitly", async () => {
    expect(directive((await headers())["content-security-policy"]!, "default-src")).toEqual([
      "'none'",
    ]);
  });

  it("object-src is 'none'", async () => {
    expect(directive((await headers())["content-security-policy"]!, "object-src")).toEqual([
      "'none'",
    ]);
  });

  it("frame-ancestors is 'none' — the app cannot be framed", async () => {
    expect(directive((await headers())["content-security-policy"]!, "frame-ancestors")).toEqual([
      "'none'",
    ]);
  });

  it("base-uri and form-action are locked to this origin", async () => {
    const csp = (await headers())["content-security-policy"]!;
    expect(directive(csp, "base-uri")).toEqual(["'self'"]);
    expect(directive(csp, "form-action")).toEqual(["'self'"]);
  });

  it("no directive uses a bare wildcard or an http: scheme source", async () => {
    const csp = (await headers())["content-security-policy"]!;
    expect(csp).not.toMatch(/(^|\s)\*(\s|;|$)/);
    expect(csp).not.toContain("http:");
    expect(csp).not.toContain("https://*");
  });

  it("connect-src stays same-origin — integrations run server-side", async () => {
    expect(directive((await headers())["content-security-policy"]!, "connect-src")).toEqual([
      "'self'",
    ]);
  });

  it("relaxes inline STYLE ATTRIBUTES only, keeping inline <style> elements blocked", async () => {
    const csp = (await headers())["content-security-policy"]!;
    // React renders style={{…}} as an attribute; that is the narrowest relaxation CSP offers
    expect(directive(csp, "style-src-attr")).toEqual(["'unsafe-inline'"]);
    expect(directive(csp, "style-src")).toEqual(["'self'"]);
  });
});

describe("the other security headers", () => {
  it("blocks MIME sniffing", async () => {
    expect((await headers())["x-content-type-options"]).toBe("nosniff");
  });

  it("never leaks a URL through Referer", async () => {
    expect((await headers())["referrer-policy"]).toBe("no-referrer");
  });

  it("disables device capabilities the app does not use", async () => {
    const pp = (await headers())["permissions-policy"]!;
    for (const feature of ["microphone", "geolocation", "payment"]) {
      expect(pp).toContain(`${feature}=()`);
    }
    // MA075: the camera only for Mediarr's own pages (ISBN scanning), never for another origin
    expect(pp).toContain("camera=(self)");
    expect(pp).not.toMatch(/camera=\([^)]*(\*|https?:)/);
  });

  it("keeps a legacy frame guard as defence in depth", async () => {
    expect((await headers())["x-frame-options"]).toBe("DENY");
  });

  it("does NOT send HSTS over plain HTTP — that would be wrong for a LAN deployment", async () => {
    // this app is built with secureCookies unset, i.e. the default plain-HTTP deployment
    expect((await headers())["strict-transport-security"]).toBeUndefined();
  });

  it("does NOT upgrade same-origin assets when the deployment only serves plain HTTP", async () => {
    const csp = (await headers("/"))["content-security-policy"]!;
    expect(csp).not.toContain("upgrade-insecure-requests");
  });

  it("marks API responses no-store so a shared cache cannot retain library or account state", async () => {
    expect((await headers("/api/v1/system/health"))["cache-control"]).toBe("no-store");
  });
});

describe("policy serialization", () => {
  it("emits valueless directives without a trailing space", () => {
    const csp = serializeCsp({ "upgrade-insecure-requests": [], "object-src": ["'none'"] });
    expect(csp).toBe("upgrade-insecure-requests; object-src 'none'");
  });

  it("keeps the directive set stable so a change is a deliberate, reviewed edit", () => {
    expect(Object.keys(contentSecurityPolicy({ https: true })).sort()).toEqual(
      [
        "base-uri",
        "connect-src",
        "default-src",
        "font-src",
        "form-action",
        "frame-ancestors",
        "frame-src",
        "img-src",
        "manifest-src",
        "media-src",
        "object-src",
        "script-src",
        "style-src",
        "style-src-attr",
        "upgrade-insecure-requests",
        "worker-src",
      ].sort()
    );

    expect(Object.keys(contentSecurityPolicy({ https: false })).sort()).toEqual(
      [
        "base-uri",
        "connect-src",
        "default-src",
        "font-src",
        "form-action",
        "frame-ancestors",
        "frame-src",
        "img-src",
        "manifest-src",
        "media-src",
        "object-src",
        "script-src",
        "style-src",
        "style-src-attr",
        "worker-src",
      ].sort()
    );
  });

  it("only upgrades insecure requests when HTTPS is actually configured", () => {
    expect(contentSecurityPolicy({ https: true })["upgrade-insecure-requests"]).toEqual([]);
    expect(contentSecurityPolicy({ https: false })["upgrade-insecure-requests"]).toBeUndefined();
  });
});

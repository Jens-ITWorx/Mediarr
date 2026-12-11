import { describe, expect, it } from "vitest";
import {
  EXTENSION_API_VERSION,
  ExtensionRegistry,
  type BuiltinExtension,
  type JsonValue,
  validateConfig,
  validateManifest,
} from "./index.js";

const manifest = {
  id: "mediarr.test-provider",
  displayName: "Test provider",
  version: "1.0.0",
  apiVersion: EXTENSION_API_VERSION,
  kinds: ["metadata-provider"] as const,
  capabilities: ["title-lookup"],
  permissions: ["network", "secrets"] as const,
  secretKeys: ["TEST_PROVIDER_TOKEN"],
  configSchema: {
    type: "object" as const,
    required: ["endpoint"],
    additionalProperties: false,
    properties: { endpoint: { type: "string" as const }, enabled: { type: "boolean" as const } },
  },
};

function extension(health?: BuiltinExtension["health"]): BuiltinExtension {
  return { manifest, ...(health ? { health } : {}) };
}

describe("ExtensionRegistry", () => {
  it("accepts only a versioned, declarative manifest with structural config", () => {
    expect(validateManifest(manifest)).toEqual({ ok: true });
    expect(
      validateConfig(manifest.configSchema, {
        endpoint: "https://provider.example",
        enabled: true,
      } as JsonValue)
    ).toEqual({ ok: true });
    expect(
      validateConfig(manifest.configSchema, {
        endpoint: "https://provider.example",
        extra: true,
      } as JsonValue)
    ).toMatchObject({ ok: false });
  });

  it("rejects mismatched APIs, executable-looking permissions, and undeclared secret access", () => {
    expect(validateManifest({ ...manifest, apiVersion: 2 as 1 })).toMatchObject({ ok: false });
    expect(validateManifest({ ...manifest, permissions: ["process"] as const })).toMatchObject({
      ok: false,
    });
    expect(validateManifest({ ...manifest, secretKeys: ["lowercase"] })).toMatchObject({
      ok: false,
    });
  });

  it("contains registration and health failures without destabilizing other adapters", async () => {
    const registry = new ExtensionRegistry({
      healthTimeoutMs: 5,
      now: () => new Date("2026-09-01T00:00:00.000Z"),
    });
    expect(
      registry.register(extension(async () => ({ state: "healthy", detail: "connected" })))
    ).toEqual({ ok: true });
    expect(registry.register(extension())).toMatchObject({ ok: false });
    expect(await registry.checkHealth(manifest.id)).toMatchObject({
      state: "healthy",
      failures: 0,
    });

    const failing = { ...manifest, id: "mediarr.failing-provider" };
    expect(
      registry.register({
        manifest: failing,
        health: async () => {
          throw new Error("upstream unavailable");
        },
      })
    ).toEqual({ ok: true });
    expect(await registry.checkHealth(failing.id)).toMatchObject({
      state: "unavailable",
      detail: "upstream unavailable",
      failures: 1,
    });
    expect(await registry.checkHealth(manifest.id)).toMatchObject({ state: "healthy" });
  });

  it("bounds a hung health check and refuses permission escalation", async () => {
    const registry = new ExtensionRegistry({ healthTimeoutMs: 5 });
    expect(registry.register(extension(async () => await new Promise(() => undefined)))).toEqual({
      ok: true,
    });
    expect(await registry.checkHealth(manifest.id)).toMatchObject({
      state: "degraded",
      detail: "health check timed out after 5ms",
    });
    expect(registry.authorize(manifest.id, ["network", "process"])).toMatchObject({ ok: false });
    expect(registry.authorize(manifest.id, ["network"])).toEqual({ ok: true });
  });

  it("reports a statically linked extension without a separate probe as registered and healthy", () => {
    const registry = new ExtensionRegistry();
    expect(registry.register(extension())).toEqual({ ok: true });
    expect(registry.statuses()).toEqual([
      expect.objectContaining({
        id: manifest.id,
        state: "healthy",
        detail: "registered built-in; instance health is reported by its owning subsystem",
      }),
    ]);
  });
});

describe("Mediarr version compatibility (TODO 264)", () => {
  it("checks a manifest's Mediarr version range at registration", async () => {
    const { satisfiesMediarrVersions } = await import("./registry.js");
    expect(satisfiesMediarrVersions(">=0.2.0 <1.0.0", "0.4.1")).toBe(true);
    expect(satisfiesMediarrVersions(">=0.2.0 <1.0.0", "1.0.0")).toBe(false);
    expect(satisfiesMediarrVersions("<0.0.1", "0.0.0-dev+abc")).toBe(true);
    expect(satisfiesMediarrVersions(">=1.2.3", "1.2.3-rc.1")).toBe(false);
    expect(satisfiesMediarrVersions("<1.2.3", "1.2.3-rc.1")).toBe(true);
    expect(satisfiesMediarrVersions("~1", "1.0.0")).toBe(false); // unreadable fails closed
    const { ExtensionRegistry } = await import("./registry.js");
    const registry = new ExtensionRegistry({ mediarrVersion: "0.4.1" });
    const base = {
      id: "test.versioned",
      displayName: "Versioned",
      version: "1.0.0",
      apiVersion: 1 as const,
      kinds: ["list-provider" as const],
      capabilities: [],
      configSchema: { type: "object" as const, properties: {} },
      permissions: [],
    };
    expect(registry.register({ manifest: { ...base, mediarrVersions: ">=0.5.0" } }).ok).toBe(false);
    expect(registry.register({ manifest: { ...base, mediarrVersions: ">=0.4.0 <0.5.0" } }).ok).toBe(
      true
    );
  });
});

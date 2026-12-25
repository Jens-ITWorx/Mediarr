import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

/**
 * ADR 0002 guard: Mediarr ships ZERO third-party indexer definitions. Operators import YAML from a
 * source they choose. Definitions used by tests are written by hand inside the test files, so no
 * tracked YAML file in the repository may have the shape of an indexer definition, and no
 * definition catalog directory may exist.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function trackedFiles(): string[] {
  return execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\0")
    .filter(Boolean);
}

function looksLikeDefinition(text: string): boolean {
  let parsed: unknown;
  try {
    parsed = parseYaml(text, { maxAliasCount: 20 });
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const doc = parsed as Record<string, unknown>;
  // the keys every Cardigann-style definition carries
  return "links" in doc && "search" in doc && ("caps" in doc || "settings" in doc);
}

describe("no bundled indexer definitions (ADR 0002)", () => {
  const files = trackedFiles();

  it("tracks no YAML file shaped like an indexer definition", () => {
    const offenders = files
      .filter((file) => /\.ya?ml$/i.test(file) && !file.endsWith("pnpm-lock.yaml"))
      .filter((file) => looksLikeDefinition(readFileSync(path.join(root, file), "utf8")));
    expect(offenders).toEqual([]);
  });

  it("tracks no definition catalog directory", () => {
    const catalogs = files.filter((file) =>
      /(^|\/)(definitions|indexer-definitions|cardigann)\/[^/]+\.(ya?ml|json)$/i.test(file)
    );
    expect(catalogs).toEqual([]);
  });

  it("recognises a definition-shaped document (guard self-check)", () => {
    expect(looksLikeDefinition("id: x\nlinks: [https://a.example/]\ncaps: {}\nsearch: {}\n")).toBe(true);
    expect(looksLikeDefinition("services:\n  app:\n    image: x\n")).toBe(false);
  });
});

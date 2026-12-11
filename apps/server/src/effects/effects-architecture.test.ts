import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * V3-C1 structural gate (Sections 3 / 16). The "you must intentionally defeat a package/type/architecture
 * boundary to bypass the effect boundary" rule — a STATIC scan of the WHOLE production source tree
 * (apps + packages), not docs. This scan is IMPORT-SPECIFIC: it parses actual import/export-from
 * specifiers out of comment-stripped source, so a mention of a symbol in a doc comment never trips or
 * launders a rule (unlike a raw-text grep).
 *
 * Rule 1 — capability minting is private: ONLY `apps/server/src/effects/broker.ts` imports the minter
 *          subpath (`@mediarr/effects/capability`). Everyone else obtains a capability from the broker.
 * Rule 2 — the test-only helpers (`@mediarr/storage/testing`, which mint capabilities directly) are
 *          imported by NO production file.
 * Rule 3 — no route imports the minter (cannot forge a capability).
 * Rule 4 — the server effects index does not re-export the minter.
 * Rule 5 — package-export restriction: the raw filesystem WRITE primitives are NOT on the public
 *          `@mediarr/storage` surface (the index does not wildcard-export fsops), so no external
 *          package can even import them.
 * Rule 6 — chokepoint confinement: the raw fsops write primitives (copyToPartial/hardlink/reflink/
 *          placePartial) are imported ONLY by the capability-gated chokepoints in the storage
 *          package: executor.ts (writes), recycle.ts (restores) and quarantine.ts (containment).
 *          `quarantine.ts` was reviewed and admitted deliberately: it is the same class of thing as
 *          the recycle bin — it relocates real files into a dedicated contained root and REQUIRES a
 *          broker-minted FILESYSTEM_DESTRUCTIVE capability (`assertCapability(...)` on entry), using
 *          copy→verify→place so a crash cannot leave a half-file at the destination. It is NOT folded
 *          into recycle.ts because conflating "deleted media" with "contained unsafe payload" would
 *          break both the operator's mental model and quarantine's separate retention semantics.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..", "..", "..");
const serverSrc = path.resolve(here, "..");

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = path.join(dir, entry);
    if (statSync(p).isDirectory()) {
      if (entry === "node_modules" || entry === "dist") continue;
      out.push(...walk(p));
    } else if (entry.endsWith(".ts")) {
      out.push(p);
    }
  }
  return out;
}

/** Remove block and line comments so a symbol named in a comment is never mistaken for code. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/** Every module specifier this file imports (static `from`, side-effect, and dynamic `import()`). */
function importSpecifiers(src: string): string[] {
  const s = stripComments(src);
  const out: string[] = [];
  for (const re of [/\bfrom\s*["']([^"']+)["']/g, /\bimport\s*["']([^"']+)["']/g, /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g]) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(s))) out.push(m[1]!);
  }
  return out;
}

const WRITE_PRIMITIVES = ["copyToPartial", "hardlink", "reflink", "placePartial", "verifiedMove"];
/** True iff this file imports one of the raw fsops write primitives from a fsops module. */
function importsFsopsWritePrimitive(src: string): boolean {
  const s = stripComments(src);
  const re = /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["'][^"']*fsops[^"']*["']/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const names = m[1]!.split(",").map((x) => x.trim().split(/\s+as\s+/)[0]!.trim());
    if (names.some((n) => WRITE_PRIMITIVES.includes(n))) return true;
  }
  return false;
}

// production source across apps/server + every package (exclude tests + the storage test-utils file)
const roots = [serverSrc, ...readdirSync(path.join(repoRoot, "packages")).map((d) => path.join(repoRoot, "packages", d, "src")).filter((d) => existsSync(d))];
const allProd = roots.flatMap((r) => walk(r)).filter((p) => !p.endsWith(".test.ts") && !p.replace(/\\/g, "/").endsWith("/testing.ts"));
const relRepo = (p: string) => path.relative(repoRoot, p).replace(/\\/g, "/");
const srcOf = (p: string) => readFileSync(p, "utf8");

describe("effect architecture is mechanically enforced (whole tree)", () => {
  it("V4-C1d — the raw minter is PACKAGE-PRIVATE: no file outside @mediarr/effects can reach it", () => {
    // module-resolution enforcement: the effects package exposes NO `./capability` subpath, so the raw
    // minter cannot be imported by name from anywhere. This scan is the backstop: no file outside
    // packages/effects/src imports the minter (by the removed subpath OR by identifier).
    const offenders = allProd.filter((p) => {
      if (relRepo(p).startsWith("packages/effects/src/")) return false; // the definition package (broker.ts)
      const specs = importSpecifiers(srcOf(p));
      const importsMinterModule = specs.includes("@mediarr/effects/capability");
      const importsMinterName = /import[^;]*\bmintCapabilityUnsafe\b[^;]*from/.test(stripComments(srcOf(p)));
      return importsMinterModule || importsMinterName;
    });
    expect(offenders.map(relRepo)).toEqual([]);
  });

  it("V4-C1d — the effects package.json exposes NO `./capability` export (module resolution blocks it)", () => {
    const pkg = JSON.parse(srcOf(path.join(repoRoot, "packages", "effects", "package.json"))) as { exports?: Record<string, unknown> };
    expect(Object.keys(pkg.exports ?? {})).not.toContain("./capability");
  });

  it("no PRODUCTION file imports the test-only helpers (@mediarr/storage/testing or @mediarr/effects/testing)", () => {
    const offenders = allProd.filter((p) => importSpecifiers(srcOf(p)).some((s) => s === "@mediarr/storage/testing" || s === "@mediarr/effects/testing" || s.replace(/\\/g, "/").endsWith("/testing.js")));
    expect(offenders.map(relRepo)).toEqual([]);
  });

  it("no route file imports the capability minter (must obtain one from the EffectBroker)", () => {
    const routes = allProd.filter((p) => relRepo(p).includes("apps/server/src/routes/"));
    expect(routes.length).toBeGreaterThan(0); // sanity: the scan found the routes
    const offenders = routes.filter((p) => importSpecifiers(srcOf(p)).includes("@mediarr/effects/capability") || /\bmintCapabilityUnsafe\b/.test(stripComments(srcOf(p))));
    expect(offenders.map(relRepo)).toEqual([]);
  });

  it("the server effects index does not re-export the minter", () => {
    const index = srcOf(path.join(serverSrc, "effects", "index.ts"));
    expect(index).not.toMatch(/mintCapabilityUnsafe/);
  });

  it("Rule 5 — the public @mediarr/storage surface does NOT wildcard-export the raw fs primitives", () => {
    const index = stripComments(srcOf(path.join(repoRoot, "packages", "storage", "src", "index.ts")));
    // a `export * from "./fsops"` would leak the write primitives back onto the public surface
    expect(index).not.toMatch(/export\s*\*\s*from\s*["'][^"']*fsops[^"']*["']/);
    // and the explicit re-export must not name any write primitive
    for (const prim of WRITE_PRIMITIVES) {
      expect(index.includes(prim), `storage index must not re-export ${prim}`).toBe(false);
    }
  });

  it("Rule 6 — the raw fsops write primitives are imported ONLY by the storage chokepoints", () => {
    const importers = allProd.filter((p) => importsFsopsWritePrimitive(srcOf(p))).map(relRepo).sort();
    expect(importers).toEqual([
      "packages/storage/src/executor.ts",
      "packages/storage/src/quarantine.ts",
      "packages/storage/src/recycle.ts",
    ]);
  });
});

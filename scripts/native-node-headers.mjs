import {
  existsSync,
  readFileSync,
  realpathSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";

// node-gyp --nodedir expects the installation prefix, not include/node itself.
export function matchingHeaders(prefix, version, required = false) {
  const include = path.join(prefix, "include", "node");
  if (!existsSync(include)) {
    if (required) throw new Error(`Node headers missing under ${prefix}`);
    return "";
  }
  for (const file of ["node.h", "config.gypi", "node_version.h"]) {
    if (!existsSync(path.join(include, file))) throw new Error(`Incomplete Node headers: ${file}`);
  }
  const header = readFileSync(path.join(include, "node_version.h"), "utf8");
  const actual = ["MAJOR", "MINOR", "PATCH"]
    .map((part) => {
      const value = new RegExp(`^#define\\s+NODE_${part}_VERSION\\s+(\\d+)\\s*$`, "m").exec(
        header
      )?.[1];
      if (!value) throw new Error(`Cannot identify Node ${part} header version`);
      return value;
    })
    .join(".");
  if (actual !== version)
    throw new Error(`Node header/runtime mismatch: ${actual} versus ${version}`);
  return realpathSync(prefix);
}

if (process.argv.includes("--self-test")) {
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-node-headers-"));
  try {
    assert.equal(matchingHeaders(dir, "24.18.1"), "");
    assert.throws(() => matchingHeaders(dir, "24.18.1", true), /missing/);
    const include = path.join(dir, "include", "node");
    mkdirSync(include, { recursive: true });
    assert.throws(() => matchingHeaders(dir, "24.18.1"), /Incomplete/);
    writeFileSync(path.join(include, "node.h"), "fixture");
    writeFileSync(path.join(include, "config.gypi"), "{}");
    writeFileSync(
      path.join(include, "node_version.h"),
      "#define NODE_MAJOR_VERSION 24\n#define NODE_MINOR_VERSION 18\n#define NODE_PATCH_VERSION 1\n"
    );
    assert.equal(matchingHeaders(dir, "24.18.1", true), realpathSync(dir));
    assert.throws(() => matchingHeaders(dir, "24.17.0", true), /mismatch/);
    console.log(
      "Node headers: matching, missing, incomplete and mismatched fixture checks passed."
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
} else {
  const modern = process.env.npm_package_config_node_gyp_nodedir;
  const legacy = process.env.npm_config_nodedir;
  if (modern && legacy && path.resolve(modern) !== path.resolve(legacy))
    throw new Error("Conflicting node-gyp header prefixes");
  const explicit = modern || legacy;
  // Windows distributions do not bundle the Unix include/node layout. Preserve normal setup.
  const prefix =
    explicit ||
    (process.platform === "win32"
      ? null
      : path.dirname(path.dirname(realpathSync(process.execPath))));
  const required = Boolean(explicit) || process.argv.includes("--required");
  if (!prefix && required) throw new Error("No bundled Node header prefix on this platform");
  const result = prefix ? matchingHeaders(prefix, process.versions.node, required) : "";
  if (result) console.log(result);
}

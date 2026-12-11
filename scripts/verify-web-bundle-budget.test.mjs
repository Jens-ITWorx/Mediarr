import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, copyFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import test from "node:test";
import { measureWebBundle, webBundleSummary } from "./verify-web-bundle-budget.mjs";

const limits = { initialJsGzipBytes: 1000000, initialCssGzipBytes: 1000000, initialTotalGzipBytes: 1000000, dynamicAdditionalGzipBytes: 1000000, chunkGzipBytes: 1000000 };
const config = extra => ({ schemaVersion: 1, limits: { ...limits, ...extra } });
async function fixture(t, manifest, assets) {
  const root = await mkdtemp(path.join(tmpdir(), "mediarr-bundle-budget-"));
  t.after(async () => { const resolved = await realpath(root); assert.equal(path.dirname(resolved), await realpath(tmpdir())); assert.ok(path.basename(resolved).startsWith("mediarr-bundle-budget-")); await rm(resolved, { recursive: true, force: true }); });
  const dist = path.join(root, "apps/web/dist"); await mkdir(path.join(dist, ".vite"), { recursive: true });
  await writeFile(path.join(dist, ".vite/manifest.json"), JSON.stringify(manifest));
  for (const [name, text] of Object.entries(assets)) { await mkdir(path.dirname(path.join(dist, name)), { recursive: true }); await writeFile(path.join(dist, name), text); }
  return { root, dist };
}
const source = name => `export const ${name} = ${JSON.stringify(name.repeat(20))};`;
const assets = { "assets/main.js": source("entry"), "assets/shared.js": source("shared"), "assets/lazy.js": source("lazy"), "assets/route.js": source("route"), "assets/app.css": "body{color:red}", "assets/route.css": ".route{display:grid}" };
const graph = {
  "index.html": { file: "assets/main.js", isEntry: true, imports: ["shared"], css: ["assets/app.css"], dynamicImports: ["route"] },
  shared: { file: "assets/shared.js", imports: ["index.html"], css: ["assets/app.css"] },
  route: { file: "assets/route.js", isDynamicEntry: true, imports: ["shared", "lazy", "lazy"], css: ["assets/route.css"] },
  lazy: { file: "assets/lazy.js", imports: ["shared"] },
};
const gz = value => gzipSync(Buffer.from(value), { level: 9 }).byteLength;

test("actual static graph deduplicates cycles/shared CSS and lazy additions include their own dependencies", async t => {
  const f = await fixture(t, graph, assets), report = await measureWebBundle(f.dist, config());
  assert.equal(report.passed, true); assert.deepEqual(report.initial.files, ["assets/app.css", "assets/main.js", "assets/shared.js"]);
  assert.equal(report.initial.jsGzipBytes, gz(assets["assets/main.js"]) + gz(assets["assets/shared.js"]));
  assert.equal(report.initial.cssGzipBytes, gz(assets["assets/app.css"]));
  assert.equal(report.routes.length, 1); assert.deepEqual(report.routes[0].files, ["assets/lazy.js", "assets/route.css", "assets/route.js"]);
  assert.equal(report.routes[0].additionalGzipBytes, gz(assets["assets/lazy.js"]) + gz(assets["assets/route.css"]) + gz(assets["assets/route.js"]));
});
test("each fixed startup, route and individual chunk cap independently fails one byte over", async t => {
  const f = await fixture(t, graph, assets), measured = await measureWebBundle(f.dist, config());
  const values = { initialJsGzipBytes: measured.initial.jsGzipBytes, initialCssGzipBytes: measured.initial.cssGzipBytes, initialTotalGzipBytes: measured.initial.totalGzipBytes, dynamicAdditionalGzipBytes: measured.routes[0].additionalGzipBytes, chunkGzipBytes: Math.max(...measured.chunks.filter(c => c.file.endsWith(".js")).map(c => c.gzipBytes)) };
  for (const [metric, value] of Object.entries(values)) { const report = await measureWebBundle(f.dist, config({ [metric]: value - 1 })); assert.equal(report.passed, false); assert.ok(report.violations.some(v => v.metric === metric && v.actual === value && v.maximum === value - 1)); }
});
test("new dynamic entries automatically receive the same fixed budget without a path waiver", async t => {
  const f = await fixture(t, { ...graph, "new-route": { file: "assets/lazy.js", isDynamicEntry: true } }, assets);
  const report = await measureWebBundle(f.dist, config({ dynamicAdditionalGzipBytes: 1 }));
  assert.ok(report.violations.some(v => v.source === "new-route"));
});
for (const [name, manifest, files] of [
  ["empty manifest", {}, {}], ["missing entry", { route: graph.route, shared: graph.shared, lazy: graph.lazy }, assets],
  ["missing dependency", { ...graph, route: { ...graph.route, imports: ["absent"] } }, assets],
  ["missing emitted CSS", graph, Object.fromEntries(Object.entries(assets).filter(([key]) => key !== "assets/app.css"))],
  ["empty emitted JS", graph, { ...assets, "assets/main.js": "" }],
]) test(`malformed build cannot pass as zero: ${name}`, async t => {
  const f = await fixture(t, manifest, files); await assert.rejects(measureWebBundle(f.dist, config()));
});
test("relative and symlinked asset escapes are refused without reading outside the build", async t => {
  const f = await fixture(t, { entry: { file: "../outside.js", isEntry: true } }, {});
  await assert.rejects(measureWebBundle(f.dist, config()), /Invalid emitted asset path/);
  const outside = path.join(f.root, "outside"); await mkdir(outside); await writeFile(path.join(outside, "bad.js"), source("outside"));
  await mkdir(path.join(f.dist, "assets")); await symlink(outside, path.join(f.dist, "assets/linked"), process.platform === "win32" ? "junction" : "dir");
  await writeFile(path.join(f.dist, ".vite/manifest.json"), JSON.stringify({ entry: { file: "assets/linked/bad.js", isEntry: true } }));
  await assert.rejects(measureWebBundle(f.dist, config()), /escapes the build/);
});
test("missing, nonfinite or nonpositive limits cannot silently recalibrate a build", async t => {
  const f = await fixture(t, graph, assets);
  for (const value of [0, -1, Infinity, "1000", undefined]) await assert.rejects(measureWebBundle(f.dist, config({ initialJsGzipBytes: value })), /fixed positive byte budgets/);
});
test("CLI writes measured PR summary/report and returns failure for a real over-budget build", async t => {
  const f = await fixture(t, graph, assets), script = path.join(f.root, "scripts/verify-web-bundle-budget.mjs"), summary = path.join(f.root, "summary.md");
  await mkdir(path.dirname(script)); await copyFile(new URL("./verify-web-bundle-budget.mjs", import.meta.url), script);
  await writeFile(path.join(f.root, "apps/web/bundle-budget.json"), JSON.stringify(config({ initialJsGzipBytes: 1 })));
  const result = spawnSync(process.execPath, [script], { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: summary } });
  assert.equal(result.status, 1, result.stderr); assert.match(result.stdout, /Result: FAIL/); assert.match(result.stdout, /Initial JavaScript/); assert.match(result.stdout, /bytes/);
  const report = JSON.parse(await readFile(path.join(f.root, ".tmp/web-bundle-budget/report.json"), "utf8"));
  assert.equal(report.passed, false); assert.ok(report.initial.jsGzipBytes > 1); assert.equal(await readFile(summary, "utf8"), webBundleSummary(report));
});

test("normal web builds and canonical CI cannot bypass the fixed budget checker", async () => {
  const root = new URL("../", import.meta.url);
  const pkg = JSON.parse(await readFile(new URL("apps/web/package.json", root), "utf8"));
  const ci = await readFile(new URL("scripts/ci.sh", root), "utf8");
  const vite = await readFile(new URL("apps/web/vite.config.ts", root), "utf8");
  assert.equal(pkg.scripts.build, "node ../../scripts/generate-pwa-assets.mjs --check && vite build && node ../../scripts/verify-web-bundle-budget.mjs");
  assert.ok(ci.includes("pnpm_run --filter @mediarr/web run build"));
  assert.equal(ci.includes("pnpm_run --filter @mediarr/web exec vite build"), false);
  assert.ok(ci.includes("node_run --test scripts/verify-web-bundle-budget.test.mjs"));
  assert.match(vite, /manifest: true/);
});

test("Vite module variants and standalone CSS entries are measured in their real load graph", async t => {
  const f = await fixture(t, { entry: { file: "assets/main.mjs", isEntry: true, imports: ["shared"], dynamicImports: ["lazy"] }, shared: { file: "assets/shared.cjs" }, styles: { file: "assets/theme.css", isEntry: true }, lazy: { file: "assets/lazy.mjs", isDynamicEntry: true } }, { "assets/main.mjs": source("entry"), "assets/shared.cjs": source("shared"), "assets/theme.css": "body{color:blue}", "assets/lazy.mjs": source("lazy") });
  const report = await measureWebBundle(f.dist, config());
  assert.equal(report.initial.jsGzipBytes, gz(source("entry")) + gz(source("shared")));
  assert.equal(report.initial.cssGzipBytes, gz("body{color:blue}"));
  assert.equal(report.routes[0].additionalGzipBytes, gz(source("lazy")));
  assert.ok((await measureWebBundle(f.dist, config({ chunkGzipBytes: 1 }))).violations.some(v => v.source === "assets/lazy.mjs"));
});
for (const target of [{ file: "assets/missing.mjs" }, { file: "assets/not-script.svg" }, { file: "assets/lazy.js", isDynamicEntry: "true" }]) test(`unsupported or missing lazy loads cannot become zero: ${JSON.stringify(target)}`, async t => {
  const f = await fixture(t, { entry: { file: "assets/main.js", isEntry: true, dynamicImports: ["lazy"] }, lazy: target }, { "assets/main.js": source("entry"), "assets/not-script.svg": "<svg/>", "assets/lazy.js": source("lazy") });
  await assert.rejects(measureWebBundle(f.dist, config()));
});

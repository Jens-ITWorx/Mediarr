#!/usr/bin/env node
/** MA046: fixed transfer budgets for the actual Vite entry/static graph and each lazy load. */
import { readFile, realpath, mkdir, writeFile, appendFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

const METRICS = ["initialJsGzipBytes", "initialCssGzipBytes", "initialTotalGzipBytes", "dynamicAdditionalGzipBytes", "chunkGzipBytes"];
const js = file => typeof file === "string" && /\.[cm]?js$/.test(file);
const css = file => typeof file === "string" && file.endsWith(".css");
const load = file => js(file) || css(file);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const strings = value => value === undefined ? [] : Array.isArray(value) && value.every(item => typeof item === "string") ? value : (() => { throw new Error("Malformed Vite manifest dependency list"); })();
const inside = (root, candidate) => { const relative = path.relative(root, candidate); return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative); };

export async function measureWebBundle(distDirectory, configuration) {
  if (!object(configuration) || configuration.schemaVersion !== 1 || !object(configuration.limits) || METRICS.some(key => !Number.isSafeInteger(configuration.limits[key]) || configuration.limits[key] < 1)) throw new Error("Bundle limits must contain fixed positive byte budgets");
  const limits = configuration.limits, directory = await realpath(distDirectory);
  const manifest = JSON.parse(await readFile(path.join(directory, ".vite/manifest.json"), "utf8"));
  if (!object(manifest) || !Object.keys(manifest).length) throw new Error("A nonempty Vite manifest is required for bundle qualification");
  const sizes = new Map(), entries = [], dynamic = new Set();
  async function size(file) {
    if (typeof file !== "string" || !/\.(?:[cm]?js|css)$/.test(file) || file.includes("\\") || file.split("/").includes("..") || path.isAbsolute(file) || /^[a-z]:/i.test(file)) throw new Error(`Invalid emitted asset path: ${String(file)}`);
    if (sizes.has(file)) return sizes.get(file);
    const target = await realpath(path.resolve(directory, file));
    if (!inside(directory, target)) throw new Error(`Emitted asset escapes the build directory: ${file}`);
    const bytes = await readFile(target);
    if (bytes.byteLength === 0 || bytes.byteLength > 16 * 1024 * 1024) throw new Error(`Invalid emitted asset size: ${file}`);
    const value = { file, bytes: bytes.byteLength, gzipBytes: gzipSync(bytes, { level: 9 }).byteLength };
    sizes.set(file, value); return value;
  }
  for (const [key, chunk] of Object.entries(manifest)) {
    if (!object(chunk) || typeof chunk.file !== "string" || ["isEntry", "isDynamicEntry"].some(flag => Object.hasOwn(chunk, flag) && typeof chunk[flag] !== "boolean")) throw new Error(`Malformed Vite chunk: ${key}`);
    // Non-JS assets may be manifest members; they are not executable chunks.
    if (load(chunk.file)) await size(chunk.file);
    for (const style of strings(chunk.css)) { if (!css(style)) throw new Error(`Invalid CSS dependency: ${style}`); await size(style); }
    if (chunk.isEntry === true) { if (!load(chunk.file)) throw new Error("Entry must be a JavaScript or CSS chunk"); entries.push(key); }
    if (chunk.isDynamicEntry === true) { if (!load(chunk.file)) throw new Error("Lazy entry must be a JavaScript or CSS chunk"); dynamic.add(key); }
    for (const dependency of [...strings(chunk.imports), ...strings(chunk.dynamicImports)]) {
      if (!Object.hasOwn(manifest, dependency)) throw new Error(`Manifest dependency is missing: ${key} -> ${dependency}`);
      if (!object(manifest[dependency]) || !load(manifest[dependency].file)) throw new Error(`Unsupported manifest dependency: ${key} -> ${dependency}`);
    }
    for (const dependency of strings(chunk.dynamicImports)) dynamic.add(dependency);
  }
  if (!entries.some(key => js(manifest[key].file))) throw new Error("Vite manifest has no JavaScript entrypoint; no zero-sized success is permitted");
  function closure(roots) {
    const visited = new Set(), files = new Set();
    function visit(key) {
      if (visited.has(key)) return;
      visited.add(key); const chunk = manifest[key];
      if (load(chunk.file)) files.add(chunk.file);
      for (const css of strings(chunk.css)) files.add(css);
      for (const imported of strings(chunk.imports)) visit(imported);
    }
    for (const key of roots) visit(key);
    return files;
  }
  const sum = files => [...files].reduce((total, file) => {
    const value = sizes.get(file); if (!value) throw new Error(`Unmeasured graph member ${file}`);
    const type = file.endsWith(".css") ? "css" : "js";
    total[`${type}Bytes`] += value.bytes; total[`${type}GzipBytes`] += value.gzipBytes; return total;
  }, { jsBytes: 0, jsGzipBytes: 0, cssBytes: 0, cssGzipBytes: 0 });
  const initialFiles = closure(entries), initial = { ...sum(initialFiles), files: [...initialFiles].sort() };
  initial.totalGzipBytes = initial.jsGzipBytes + initial.cssGzipBytes;
  const routes = [...dynamic].sort().map(entry => {
    const files = [...closure([entry])].filter(file => !initialFiles.has(file));
    const totals = sum(files);
    return { entry, ...totals, additionalGzipBytes: totals.jsGzipBytes + totals.cssGzipBytes, files: files.sort() };
  });
  const violations = [];
  const check = (metric, source, actual) => { if (actual > limits[metric]) violations.push({ metric, source, actual, maximum: limits[metric] }); };
  check("initialJsGzipBytes", "initial", initial.jsGzipBytes);
  check("initialCssGzipBytes", "initial", initial.cssGzipBytes);
  check("initialTotalGzipBytes", "initial", initial.totalGzipBytes);
  for (const route of routes) check("dynamicAdditionalGzipBytes", route.entry, route.additionalGzipBytes);
  for (const value of sizes.values()) if (js(value.file)) check("chunkGzipBytes", value.file, value.gzipBytes);
  return { schemaVersion: 1, compression: "gzip-level9", entries: entries.sort(), limits, initial, routes, chunks: [...sizes.values()].sort((a, b) => a.file.localeCompare(b.file)), violations, passed: violations.length === 0 };
}

export function webBundleSummary(report) {
  const kib = value => `${(value / 1024).toFixed(1)} KiB`;
  const escape = value => String(value).replace(/[|\r\n`]/g, " ");
  return ["## Web bundle budget", "", `Result: ${report.passed ? "PASS" : "FAIL"}; gzip level9, bytes summed once per requested resource.`, "", "| Load | Gzip | Fixed maximum |", "| --- | ---: | ---: |", `| Initial JavaScript | ${kib(report.initial.jsGzipBytes)} | ${kib(report.limits.initialJsGzipBytes)} |`, `| Initial CSS | ${kib(report.initial.cssGzipBytes)} | ${kib(report.limits.initialCssGzipBytes)} |`, `| Initial JS + CSS | ${kib(report.initial.totalGzipBytes)} | ${kib(report.limits.initialTotalGzipBytes)} |`, ...report.routes.map(route => `| Additional ${escape(route.entry)} | ${kib(route.additionalGzipBytes)} | ${kib(report.limits.dynamicAdditionalGzipBytes)} |`), ...report.violations.map(value => `\nFAIL ${escape(value.source)}: ${value.metric} ${value.actual} > ${value.maximum} bytes`), "", "Static dependencies and CSS are included; shared initial resources are excluded from additional lazy loads. Fonts, images, source maps and runtime API data are outside this transfer budget.", ""].join("\n");
}

async function main() {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const configuration = JSON.parse(await readFile(path.join(root, "apps/web/bundle-budget.json"), "utf8"));
  const report = await measureWebBundle(path.join(root, "apps/web/dist"), configuration);
  const directory = path.join(root, ".tmp/web-bundle-budget"); await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  const summary = webBundleSummary(report); process.stdout.write(summary);
  const summaryPath = process.env.GITHUB_STEP_SUMMARY || process.env.GITEA_STEP_SUMMARY;
  if (summaryPath) await appendFile(summaryPath, summary);
  if (!report.passed) process.exitCode = 1;
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) main().catch(error => { process.stderr.write(`Web bundle budget failed: ${error.message}\n`); process.exitCode = 1; });

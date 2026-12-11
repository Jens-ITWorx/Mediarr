import { expect, it } from "vitest";
import assert from "node:assert/strict";
import { readFile, writeFile, mkdir, mkdtemp, realpath, rm, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PWA_VIEWPORTS, pwaAssetSpecs, startupLinks, verifyPwaAssets } from "./generate-pwa-assets.mjs";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
it("defines exact portrait/landscape matches without a catch-all stretched bitmap", () => {
  const assets = pwaAssetSpecs(), launches = assets.filter(asset => asset.kind === "startup");
  expect(launches).toHaveLength(40); expect(PWA_VIEWPORTS).toHaveLength(20); expect(new Set(assets.map(asset => asset.url)).size).toBe(45);
  for (const [width, height, dpr] of PWA_VIEWPORTS) {
    const matches = launches.filter(asset => JSON.stringify(asset.viewport) === JSON.stringify([width, height, dpr])); expect(matches).toHaveLength(2);
    expect(matches.map(asset => [asset.width, asset.height])).toEqual([[width * dpr, height * dpr], [height * dpr, width * dpr]]);
    for (const asset of matches) expect(asset.media).toContain(`(-webkit-device-pixel-ratio: ${dpr})`);
  }
  expect(startupLinks().match(/rel="apple-touch-startup-image"/g)).toHaveLength(40); expect(startupLinks()).not.toContain('href="/launch.png"');
});
it("verifies the shipped PNG dimensions, source/token hashes, manifest and generated HTML with built-ins only", async () => {
  const result = await verifyPwaAssets(root); expect(result.assets).toBe(45); expect(result.bytes).toBeLessThan(2 * 1024 * 1024);
  expect(await readFile(path.join(root, "apps/web/public/icon.svg"), "utf8")).toContain("TEMPORARY PLACEHOLDER");
});
it("rejects broken startup links, corrupted assets and unregenerated source changes", async () => {
  const fixture = await mkdtemp(path.join(tmpdir(), "mediarr-pwa-assets-"));
  try {
    const files = ["apps/web/src/styles.css", "apps/web/index.html", "apps/web/public/icon.svg", "apps/web/public/manifest.webmanifest", "apps/web/public/pwa/startup-matrix.json", ...pwaAssetSpecs().map(asset => `apps/web/public${asset.url}`)];
    await Promise.all(files.map(async file => { const target = path.join(fixture, file); await mkdir(path.dirname(target), { recursive: true }); await copyFile(path.join(root, file), target); }));
    const index = path.join(fixture, "apps/web/index.html"), original = await readFile(index, "utf8"); await writeFile(index, original.replace("launch-640x1136.png", "launch-missing.png")); await expect(verifyPwaAssets(fixture)).rejects.toThrow("Startup media links"); await writeFile(index, original);
    const pngPath = path.join(fixture, "apps/web/public/pwa/icon-192.png"), png = await readFile(pngPath); await writeFile(pngPath, Buffer.concat([png, Buffer.from([0])])); await expect(verifyPwaAssets(fixture)).rejects.toThrow("content changed"); await writeFile(pngPath, png);
    const mark = path.join(fixture, "apps/web/public/icon.svg"); await writeFile(mark, (await readFile(mark, "utf8")) + "\n"); await expect(verifyPwaAssets(fixture)).rejects.toThrow("Brand source changed");
  } finally {
    const target = await realpath(fixture); assert.equal(path.dirname(target), await realpath(tmpdir())); assert.ok(path.basename(target).startsWith("mediarr-pwa-assets-")); await rm(target, { recursive: true, force: true });
  }
});

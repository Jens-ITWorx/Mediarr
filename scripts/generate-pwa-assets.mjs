import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const PWA_VIEWPORTS = [
  [320, 568, 2], [375, 667, 2], [375, 812, 3], [390, 844, 3], [393, 852, 3],
  [402, 874, 3], [414, 736, 3], [414, 896, 2], [414, 896, 3], [428, 926, 3],
  [430, 932, 3], [440, 956, 3], [744, 1133, 2], [768, 1024, 2], [810, 1080, 2],
  [820, 1180, 2], [834, 1112, 2], [834, 1194, 2], [834, 1210, 2], [1024, 1366, 2],
];
const START = "    <!-- Generated PWA startup assets: node scripts/generate-pwa-assets.mjs -->";
const END = "    <!-- End generated PWA startup assets -->";
const sha256 = value => createHash("sha256").update(value).digest("hex");
const publicPath = root => path.join(root, "apps/web/public");
const assetFile = (root, url) => path.join(publicPath(root), url.slice(1));

export function pwaAssetSpecs() {
  const icons = [192, 512].flatMap(size => [
    { url: `/pwa/icon-${size}.png`, width: size, height: size, kind: "icon" },
    { url: `/pwa/icon-maskable-${size}.png`, width: size, height: size, kind: "maskable" },
  ]);
  return [...icons, { url: "/apple-touch-icon.png", width: 180, height: 180, kind: "apple-touch" },
    ...PWA_VIEWPORTS.flatMap(([width, height, dpr]) => ["portrait", "landscape"].map(orientation => {
      const pixels = orientation === "portrait" ? [width * dpr, height * dpr] : [height * dpr, width * dpr];
      return { url: `/pwa/launch-${pixels[0]}x${pixels[1]}.png`, width: pixels[0], height: pixels[1], kind: "startup", viewport: [width, height, dpr], orientation,
        media: `screen and (device-width: ${width}px) and (device-height: ${height}px) and (-webkit-device-pixel-ratio: ${dpr}) and (orientation: ${orientation})` };
    }))];
}
export function startupLinks() {
  return [START, '    <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />',
    ...pwaAssetSpecs().filter(asset => asset.kind === "startup").map(asset => `    <link rel="apple-touch-startup-image" href="${asset.url}" media="${asset.media}" />`), END].join("\n");
}
function linkAttributes(html) {
  return [...html.matchAll(/<link\b[^>]*>/g)].map(([tag]) => Object.fromEntries([...tag.matchAll(/([a-z-]+)\s*=\s*"([^"]*)"/g)].map(([, key, value]) => [key, value])));
}
function generatedBlock(html) {
  const from = html.indexOf(START), to = html.indexOf(END);
  assert.ok(from >= 0 && to > from, "PWA generated link block is absent; regenerate startup assets");
  return html.slice(from, to + END.length);
}
function token(css, name) {
  const value = css.match(new RegExp(`--color-${name}:\\s*(#[a-f0-9]{6})\\s*;`, "i"))?.[1];
  assert.ok(value, `The existing ${name} dark token was not found`); return value;
}
async function inputs(root) {
  const [mark, css] = await Promise.all([readFile(path.join(publicPath(root), "icon.svg")), readFile(path.join(root, "apps/web/src/styles.css"), "utf8")]);
  return { mark, sourceSha256: sha256(mark), background: token(css, "canvas"), theme: token(css, "shell") };
}
export function pngDimensions(buffer) {
  assert.ok(buffer.length >= 33 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && buffer.toString("ascii", 12, 16) === "IHDR", "Expected a PNG with IHDR");
  return [buffer.readUInt32BE(16), buffer.readUInt32BE(20)];
}
/** Pure built-in file/hash checks: production builds never require a native renderer. */
export async function verifyPwaAssets(root) {
  const source = await inputs(root), specs = pwaAssetSpecs();
  const [metadata, html, manifest] = await Promise.all([
    readFile(path.join(publicPath(root), "pwa/startup-matrix.json"), "utf8").then(JSON.parse),
    readFile(path.join(root, "apps/web/index.html"), "utf8"), readFile(path.join(publicPath(root), "manifest.webmanifest"), "utf8").then(JSON.parse),
  ]);
  assert.equal(metadata.schemaVersion, 1); assert.equal(metadata.source, "/icon.svg"); assert.equal(metadata.sourceSha256, source.sourceSha256, "Brand source changed; regenerate derivatives without replacing the source mark");
  assert.equal(metadata.background, source.background); assert.equal(metadata.theme, source.theme);
  assert.deepEqual(metadata.viewportMatrix, PWA_VIEWPORTS); assert.equal(metadata.assets.length, specs.length);
  assert.equal(new Set(metadata.assets.map(asset => asset.url)).size, specs.length);
  assert.deepEqual(linkAttributes(generatedBlock(html)), linkAttributes(startupLinks()), "Startup media links differ from their viewport matrix");
  assert.equal(linkAttributes(html).filter(link => link.rel === "apple-touch-startup-image").length, 40, "Unexpected catch-all or duplicate Apple startup link");
  assert.equal(manifest.background_color, source.background); assert.equal(manifest.theme_color, source.theme);
  assert.ok(html.includes('<link rel="manifest" href="/manifest.webmanifest" />'));
  assert.equal(manifest.start_url, "/"); assert.equal(manifest.display, "standalone"); assert.equal(manifest.name, "Mediarr");
  let bytes = 0;
  for (const spec of specs) {
    const recorded = metadata.assets.find(asset => asset.url === spec.url); assert.ok(recorded, `Missing ${spec.url}`);
    assert.deepEqual(Object.fromEntries(Object.keys(spec).map(key => [key, recorded[key]])), spec);
    const png = await readFile(assetFile(root, spec.url)); assert.deepEqual(pngDimensions(png), [spec.width, spec.height]); assert.equal(sha256(png), recorded.sha256, `${spec.url} content changed`); assert.equal(png.length, recorded.bytes); bytes += png.length;
    if (spec.kind === "icon" || spec.kind === "maskable") assert.ok(manifest.icons.some(icon => icon.src === spec.url && icon.sizes === `${spec.width}x${spec.height}` && icon.type === "image/png" && icon.purpose === (spec.kind === "maskable" ? "maskable" : "any")), `Manifest PNG entry missing for ${spec.url}`);
  }
  assert.ok(bytes <= 2 * 1024 * 1024, "Startup assets exceed their 2MiB aggregate budget");
  return { assets: specs.length, startupImages: specs.filter(asset => asset.kind === "startup").length, viewportTriples: PWA_VIEWPORTS.length, bytes };
}
export async function generatePwaAssets(root) {
  const source = await inputs(root), specs = pwaAssetSpecs();
  // This optional authoring command reuses the already installed server canvas dependency. It is
  // deliberately loaded only here, never by --check, Vite, or the browser.
  const require = createRequire(path.join(root, "apps/server/package.json"));
  const { createCanvas, loadImage } = require("@napi-rs/canvas"), mark = await loadImage(source.mark);
  assert.equal(mark.width, 512); assert.equal(mark.height, 512);
  await mkdir(path.join(publicPath(root), "pwa"), { recursive: true });
  const assets = [];
  for (const spec of specs) {
    const canvas = createCanvas(spec.width, spec.height), context = canvas.getContext("2d");
    context.fillStyle = source.background; context.fillRect(0, 0, spec.width, spec.height);
    const size = spec.kind === "startup" ? 128 * spec.viewport[2] : spec.kind === "maskable" ? spec.width * 0.8 : spec.width;
    context.drawImage(mark, (spec.width - size) / 2, (spec.height - size) / 2, size, size);
    const png = await canvas.encode("png"); await writeFile(assetFile(root, spec.url), png);
    assets.push({ ...spec, sha256: sha256(png), bytes: png.length });
  }
  await writeFile(path.join(publicPath(root), "pwa/startup-matrix.json"), JSON.stringify({ schemaVersion: 1, source: "/icon.svg", sourceSha256: source.sourceSha256, background: source.background, theme: source.theme, viewportMatrix: PWA_VIEWPORTS, assets }, null, 2) + "\n");
  const indexPath = path.join(root, "apps/web/index.html"), html = await readFile(indexPath, "utf8");
  const next = html.includes(START) ? html.replace(generatedBlock(html), startupLinks()) : html.replace('    <link rel="manifest" href="/manifest.webmanifest" />', '    <link rel="manifest" href="/manifest.webmanifest" />\n' + startupLinks());
  assert.notEqual(next.indexOf(START), -1); await writeFile(indexPath, next);
  const manifestPath = path.join(publicPath(root), "manifest.webmanifest"), manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.background_color = source.background; manifest.theme_color = source.theme;
  manifest.icons = [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }, ...specs.filter(spec => spec.kind === "icon" || spec.kind === "maskable").map(spec => ({ src: spec.url, sizes: `${spec.width}x${spec.height}`, type: "image/png", purpose: spec.kind === "maskable" ? "maskable" : "any" }))];
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  return verifyPwaAssets(root);
}
const ownPath = fileURLToPath(import.meta.url);
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const root = path.resolve(path.dirname(ownPath), "..");
  const check = process.argv.includes("--check");
  if (process.argv.slice(2).some(arg => arg !== "--check")) throw new Error("Usage: node scripts/generate-pwa-assets.mjs [--check]");
  console.log(JSON.stringify(await (check ? verifyPwaAssets(root) : generatePwaAssets(root))));
}

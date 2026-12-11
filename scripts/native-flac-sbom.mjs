import { createHash, randomUUID } from 'node:crypto';
import { readFile, lstat, open, rename, link, unlink } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const installer = new URL('./install-reviewed-flac.sh', import.meta.url);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fail = (message) => { throw new Error(message); };
const equal = isDeepStrictEqual;
const property = (name, value) => ({ name, value });
const hashPattern = /^[a-f0-9]{64}$/;

/** Read the reviewed installer as policy, without executing shell or accepting caller pins. */
export function reviewedPolicy(source) {
  const version = source.match(/readonly VERSION='([^']+)'/)?.[1];
  const base = source.match(/readonly BASE_URL='([^']+)'/)?.[1];
  if (version !== '1.4.2+ds-2' || base !== 'https://snapshot.debian.org/archive/debian/20260831T000000Z/pool/main/f/flac') fail('Unsupported reviewed installer policy');
  const architectures = {};
  for (const arch of ['amd64', 'arm64']) {
    const block = source.match(new RegExp(`${arch}\\)\\s+FLAC_SHA='([a-f0-9]{64})'\\s+LIB_SHA='([a-f0-9]{64})'\\s+TRIPLET='([^']+)'`));
    if (!block) fail('Missing reviewed architecture pins');
    architectures[arch] = { flac: block[1], libflac12: block[2], triplet: block[3] };
  }
  const files = [...source.matchAll(/\{"url": base \+ "(\/flac_[^"]+)", "sha256": "([a-f0-9]{64})"\}/g)]
    .map((match) => ({ url: base + match[1], sha256: match[2] }));
  if (files.length !== 3 || !equal(files.map((file) => file.url), [
    `${base}/flac_1.4.2+ds-2.dsc`, `${base}/flac_1.4.2+ds.orig.tar.xz`, `${base}/flac_1.4.2+ds-2.debian.tar.xz`,
  ])) fail('Missing reviewed source pins');
  return { version, base, architectures, files, installerSha256: sha(source) };
}

export function validateProvenance(manifest, policy) {
  if (!manifest || manifest.schemaVersion !== 1 || manifest.version !== '1.4.2') fail('Unsupported FLAC provenance version');
  const arch = manifest.architecture;
  if (!['amd64', 'arm64'].includes(arch)) fail('Unsupported FLAC architecture');
  const pins = policy.architectures[arch];
  if (!manifest.sourcePackage || manifest.sourcePackage.name !== 'flac' || manifest.sourcePackage.version !== policy.version
    || !equal(manifest.sourcePackage.files, policy.files)) fail('Unreviewed FLAC source provenance');
  const expected = ['flac', 'libflac12'].map((name) => ({ name, version: policy.version, architecture: arch,
    url: `${policy.base}/${name}_${policy.version}_${arch}.deb`, sha256: pins[name] }));
  if (!equal(manifest.packages, expected)) fail('Unreviewed FLAC binary packages');
  if (!manifest.binaries || !equal(Object.keys(manifest.binaries).sort(), ['flac', 'metaflac'])) fail('Unknown installed FLAC binaries');
  for (const [name, path] of [['flac', 'usr/bin/flac'], ['metaflac', 'usr/bin/metaflac'], ['library', `usr/lib/${pins.triplet}/libFLAC.so.12.0.0`]]) {
    const evidence = name === 'library' ? manifest.library : manifest.binaries?.[name];
    if (!evidence || evidence.path !== path || !hashPattern.test(evidence.sha256)) fail('Invalid installed FLAC evidence');
  }
  return manifest;
}

/** No old image identity, layer, scanner receipt or vulnerability result is synthesized. */
export function augmentSbom(image, manifest, policy) {
  validateProvenance(manifest, policy);
  if (!image || image.bomFormat !== 'CycloneDX' || !['1.4', '1.5', '1.6', '1.7'].includes(image.specVersion)
    || !Array.isArray(image.components) || (image.dependencies !== undefined && !Array.isArray(image.dependencies))) fail('Invalid image CycloneDX');
  const rootRef = 'mediarr:private-flac:debian-12';
  const osRef = `${rootRef}:origin`;
  const prop = (name, value) => property(`aquasecurity:trivy:${name}`, value);
  const components = manifest.packages.map((pkg) => {
    const purl = `pkg:deb/debian/${pkg.name}@1.4.2%2Bds-2?arch=${manifest.architecture}&distro=debian-12`;
    const installed = pkg.name === 'flac' ? Object.values(manifest.binaries) : [manifest.library];
    return { type: 'library', 'bom-ref': purl, name: pkg.name, version: pkg.version, purl,
      hashes: [{ alg: 'SHA-256', content: pkg.sha256 }],
      externalReferences: [{ type: 'distribution', url: pkg.url }, ...manifest.sourcePackage.files.map((file) => ({
        type: 'source-distribution', url: file.url, hashes: [{ alg: 'SHA-256', content: file.sha256 }],
      }))],
      properties: [prop('PkgID', `${pkg.name}@${pkg.version}`), prop('PkgType', 'debian'), prop('SrcName', 'flac'),
        prop('SrcVersion', '1.4.2+ds'), prop('SrcRelease', '2'),
        property('mediarr:installation-prefix', '/opt/mediarr-flac'),
        property('mediarr:origin', 'Debian 12 (Bookworm); private extracted payload, not Ubuntu dpkg installation'),
        property('mediarr:reviewed-installer-sha256', policy.installerSha256),
        property('mediarr:installed-file-evidence', JSON.stringify(installed))],
    };
  });
  const os = { type: 'operating-system', 'bom-ref': osRef, name: 'debian', version: '12',
    properties: [prop('Class', 'os-pkgs'), prop('Type', 'debian')] };
  const refs = new Set([rootRef, osRef, ...components.map((component) => component['bom-ref'])]);
  if (image.components.some((component) => refs.has(component['bom-ref'])) || refs.has(image.metadata?.component?.['bom-ref'])) fail('Private FLAC already present or conflicting reference');
  const dependencies = [{ ref: rootRef, dependsOn: [osRef] }, { ref: osRef, dependsOn: components.map((component) => component['bom-ref']) },
    ...components.map((component) => ({ ref: component['bom-ref'], dependsOn: [] }))];
  const root = { type: 'application', 'bom-ref': rootRef, name: 'mediarr-private-flac-payload', version: manifest.version };
  const payload = { bomFormat: 'CycloneDX', specVersion: image.specVersion, version: 1,
    metadata: { component: root }, components: [os, ...components], dependencies };
  const augmented = structuredClone(image);
  augmented.components.push(root, os, ...components);
  augmented.dependencies ??= [];
  const imageRef = augmented.metadata?.component?.['bom-ref'];
  if (imageRef) {
    let entry = augmented.dependencies.find((entry) => entry.ref === imageRef);
    if (!entry) { entry = { ref: imageRef, dependsOn: [] }; augmented.dependencies.push(entry); }
    if (!Array.isArray(entry.dependsOn)) fail('Invalid image dependency entry');
    entry.dependsOn.push(rootRef);
  }
  augmented.dependencies.push(...dependencies);
  return { augmented, payload };
}

async function readBounded(path, maximum) {
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    const named = await lstat(path);
    if (!stat.isFile() || !named.isFile() || stat.nlink !== 1 || stat.size > maximum) fail('Unsafe or oversized SBOM/provenance input');
    const buffer = Buffer.alloc(Math.min(stat.size + 1, maximum + 1));
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > stat.size || length > maximum) fail('Growing or oversized SBOM/provenance input');
    const raw = buffer.subarray(0, length);
    return { raw, stat };
  } finally { await file.close(); }
}

export async function run(imagePath, manifestPath, payloadPath) {
  imagePath = resolve(imagePath); payloadPath = resolve(payloadPath); manifestPath = resolve(manifestPath);
  if (new Set([imagePath, manifestPath, payloadPath]).size !== 3) fail('Distinct paths required');
  const lock = await open(`${imagePath}.private-flac.lock`, 'wx', 0o600);
  let temp;
  let payloadTemp;
  try {
    const input = await readBounded(imagePath, 256 * 1024 * 1024);
    const evidence = await readBounded(manifestPath, 64 * 1024);
    const policy = reviewedPolicy(await readFile(installer, 'utf8'));
    const manifest = JSON.parse(evidence.raw);
    const { augmented, payload } = augmentSbom(JSON.parse(input.raw), manifest, policy);
    try { await lstat(payloadPath); fail('Payload output already exists'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const current = await readBounded(imagePath, 256 * 1024 * 1024);
    if (current.stat.ino !== input.stat.ino || current.stat.dev !== input.stat.dev || sha(current.raw) !== sha(input.raw)) fail('Image SBOM changed during augmentation');
    payloadTemp = join(dirname(payloadPath), `.${randomUUID()}.private-flac-payload.tmp`);
    const output = await open(payloadTemp, 'wx', 0o600);
    try { await output.writeFile(JSON.stringify(payload, null, 2) + '\n'); await output.sync(); } finally { await output.close(); }
    // Hard-link publication is exclusive even on platforms where rename replaces an occupant.
    await link(payloadTemp, payloadPath);
    await unlink(payloadTemp); payloadTemp = undefined;
    temp = join(dirname(imagePath), `.${randomUUID()}.private-flac.tmp`);
    const stage = await open(temp, 'wx', 0o600);
    try { await stage.writeFile(JSON.stringify(augmented, null, 2) + '\n'); await stage.sync(); } finally { await stage.close(); }
    const final = await readBounded(imagePath, 256 * 1024 * 1024);
    if (final.stat.ino !== input.stat.ino || final.stat.dev !== input.stat.dev || sha(final.raw) !== sha(input.raw)) fail('Image SBOM changed before publication');
    // Only this owned fresh image SBOM is replaced; payload output is always exclusive.
    await rename(temp, imagePath); temp = undefined;
    return { packages: 2, architecture: manifest.architecture };
  } finally {
    if (temp) await unlink(temp).catch(() => {});
    if (payloadTemp) await unlink(payloadTemp).catch(() => {});
    await lock.close(); await unlink(`${imagePath}.private-flac.lock`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 5) { console.error('Usage: node scripts/native-flac-sbom.mjs <image-sbom.cdx.json> <private-provenance.json> <new-payload-sbom.cdx.json>'); process.exitCode = 1; }
  else run(...process.argv.slice(2)).then((result) => console.log(JSON.stringify(result))).catch((error) => { console.error(error.message); process.exitCode = 1; });
}

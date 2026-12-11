import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reviewedPolicy, augmentSbom, run } from './native-flac-sbom.mjs';

const policy = reviewedPolicy(await readFile(new URL('./install-reviewed-flac.sh', import.meta.url), 'utf8'));
function manifest(architecture = 'amd64') {
  const pins = policy.architectures[architecture];
  return { schemaVersion: 1, version: '1.4.2', architecture,
    sourcePackage: { name: 'flac', version: policy.version, files: structuredClone(policy.files) },
    packages: ['flac', 'libflac12'].map((name) => ({ name, architecture, version: policy.version,
      url: `${policy.base}/${name}_${policy.version}_${architecture}.deb`, sha256: pins[name] })),
    binaries: { flac: { path: 'usr/bin/flac', sha256: 'a'.repeat(64) }, metaflac: { path: 'usr/bin/metaflac', sha256: 'b'.repeat(64) } },
    library: { path: `usr/lib/${pins.triplet}/libFLAC.so.12.0.0`, sha256: 'c'.repeat(64) } };
}
const image = () => ({ bomFormat: 'CycloneDX', specVersion: '1.7', version: 1, serialNumber: 'urn:uuid:preserve',
  metadata: { component: { 'bom-ref': 'current-image', type: 'container', name: 'actual-current-image' } },
  components: [{ type: 'operating-system', name: 'ubuntu', version: '24.04', 'bom-ref': 'ubuntu' }],
  dependencies: [{ ref: 'current-image', dependsOn: ['ubuntu'] }], vulnerabilities: [{ id: 'preserve-unfiltered-finding' }] });

test('both reviewed architectures retain image records and expose exact Debian source/package evidence', () => {
  for (const arch of ['amd64', 'arm64']) {
    const original = image();
    const before = structuredClone(original);
    const result = augmentSbom(original, manifest(arch), policy);
    assert.deepEqual(original, before);
    assert.deepEqual(result.augmented.components[0], original.components[0]);
    assert.deepEqual(result.augmented.metadata, original.metadata);
    assert.deepEqual(result.augmented.vulnerabilities, original.vulnerabilities);
    assert.equal(result.payload.components.filter((c) => c.type === 'library').length, 2);
    assert.deepEqual(result.payload.components.filter((c) => c.type === 'library').map((c) => c.version), ['1.4.2+ds-2', '1.4.2+ds-2']);
    assert.equal(result.payload.components[0].name, 'debian');
    assert.equal(result.payload.components[0].version, '12');
    assert.ok(result.payload.components[1].purl.includes(`arch=${arch}&distro=debian-12`));
    assert.equal(result.payload.components[1].externalReferences.length, 4);
    assert.throws(() => augmentSbom(result.augmented, manifest(arch), policy), /already present/);
  }
});

test('bad package/source SHA, unknown architecture/version/URL/package refuse', () => {
  for (const mutate of [
    (m) => { m.packages[0].sha256 = '0'.repeat(64); },
    (m) => { m.sourcePackage.files[0].sha256 = '0'.repeat(64); },
    (m) => { m.architecture = 'riscv64'; },
    (m) => { m.version = '1.4.3'; },
    (m) => { m.packages[0].version = '1.4.2+ds-1'; },
    (m) => { m.packages[0].url += '?untrusted'; },
    (m) => { m.packages[1].name = 'fake'; },
  ]) { const value = manifest(); mutate(value); assert.throws(() => augmentSbom(image(), value, policy)); }
});

test('CLI validates before writes, preserves existing outputs and atomically augments owned input', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mediarr-flac-sbom-'));
  try {
    const main = join(dir, 'image.json'), provenance = join(dir, 'provenance.json'), output = join(dir, 'payload.json');
    const raw = JSON.stringify(image());
    await writeFile(main, raw);
    const bad = manifest(); bad.packages[0].sha256 = '0'.repeat(64);
    await writeFile(provenance, JSON.stringify(bad));
    await assert.rejects(run(main, provenance, output), /Unreviewed/);
    assert.equal(await readFile(main, 'utf8'), raw);
    await assert.rejects(readFile(output), { code: 'ENOENT' });
    await writeFile(provenance, JSON.stringify(manifest()));
    await writeFile(output, 'owned elsewhere');
    await assert.rejects(run(main, provenance, output), /already exists/);
    assert.equal(await readFile(output, 'utf8'), 'owned elsewhere');
    assert.equal(await readFile(main, 'utf8'), raw);
    await rm(output);
    assert.deepEqual(await run(main, provenance, output), { packages: 2, architecture: 'amd64' });
    assert.equal(JSON.parse(await readFile(main)).components.length, 5);
    assert.equal(JSON.parse(await readFile(output)).components.length, 3);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

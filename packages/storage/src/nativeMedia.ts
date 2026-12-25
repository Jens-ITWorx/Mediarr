import { createRequire } from "node:module";
import { channel } from "node:diagnostics_channel";

type Kernel = (
  op: number,
  input: Uint8Array,
  output: Uint8Array,
  aux: Uint8Array,
  a: number,
  b: number,
  c: number,
  d: number
) => number | undefined;
const diagnostics = channel("mediarr.media.native");
const load = createRequire(import.meta.url);
const unused = new Uint8Array(1);
const emptyInput = new Uint8Array(1);
let kernel: Kernel | null | undefined;
function enabled() {
  if (process.platform !== "linux" || process.env.MEDIARR_RUST_MEDIA !== "1") return false;
  if (kernel === undefined) {
    kernel = null;
    try {
      const candidate = load("/usr/local/lib/mediarr-media.node");
      if (
        typeof candidate === "function" &&
        candidate(1, Buffer.from("123456789"), unused, emptyInput, 0xffffffff, 0, 0, 0) ===
          0x340bc6d9
      ) {
        kernel = candidate as Kernel;
      }
    } catch {
      /* absent or incompatible addon */
    }
    diagnostics.publish(kernel ? "ready" : "fallback");
  }
  return !!kernel;
}
function call(
  op: number,
  input: Uint8Array,
  output: Uint8Array,
  aux: Uint8Array,
  a = 0,
  b = 0,
  c = 0,
  d = 0
) {
  if (!enabled()) return;
  try {
    const n = kernel!(op, input, output, aux, a, b, c, d);
    if (typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 0xffffffff) {
      if (diagnostics.hasSubscribers) diagnostics.publish(op);
      return n;
    }
  } catch {
    /* leave side effects and recovery to the caller */
  }
  diagnostics.publish("fallback");
}

export function nativeZipCrc(state: number, bytes: Uint8Array) {
  if (bytes.length >= 1024) return call(1, bytes, unused, emptyInput, state);
  return undefined;
}

export function nativePaint(
  data: Uint8Array,
  shades: Uint8Array,
  gray: Uint8Array,
  origin: number,
  stride: number,
  width: number,
  height: number
) {
  if (!data.length || width * height < 1024) return undefined;
  const n = call(2, data, gray, shades, origin, stride, width, height);
  // Repainting a failed attempt is idempotent (darkest value wins).
  return n === 1 ? true : n === 0 ? false : undefined;
}

type Track = {
  sha256: string;
  sizeBytes: number;
  deviceId: string;
  inode: string;
  linkCount: number;
};
const decimal = /^(0|[1-9]\d{0,19})$/;
export function nativeMusic<T extends Track>(rows: T[]) {
  if (rows.length < 100 || rows.length > 20100 || !enabled()) return;
  const input = Buffer.alloc(rows.length * 64);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (
      !/^[a-f0-9]{64}$/.test(row.sha256) ||
      !decimal.test(row.deviceId) ||
      !decimal.test(row.inode) ||
      !Number.isSafeInteger(row.sizeBytes) ||
      row.sizeBytes < 0 ||
      !Number.isSafeInteger(row.linkCount) ||
      row.linkCount < 0
    )
      return;
    const dev = BigInt(row.deviceId),
      ino = BigInt(row.inode);
    if (dev > 0xffffffffffffffffn || ino > 0xffffffffffffffffn) return;
    const p = i * 64;
    input.write(row.sha256, p, 32, "hex");
    input.writeBigUInt64LE(BigInt(row.sizeBytes), p + 32);
    input.writeBigUInt64LE(dev, p + 40);
    input.writeBigUInt64LE(ino, p + 48);
    input.writeBigUInt64LE(BigInt(row.linkCount), p + 56);
  }
  const output = Buffer.alloc(rows.length * 8);
  const bytes = call(3, input, output, unused);
  if (bytes === undefined || bytes > output.length || bytes % 4) return;
  const groups = [];
  let pos = 0,
    previous = -1;
  const used = new Uint8Array(rows.length);
  while (pos < bytes) {
    if (pos + 8 > bytes) return;
    const length = output.readUInt32LE(pos),
      eligible = output.readUInt32LE(pos + 4);
    pos += 8;
    if (length < 2 || eligible >= length || pos + length * 4 > bytes) return;
    const candidates: T[] = [];
    let last = -1;
    for (let i = 0; i < length; i++) {
      const index = output.readUInt32LE(pos);
      pos += 4;
      const row = rows[index];
      if (!row || used[index] || index <= last) return;
      if (i === 0) {
        if (index <= previous) return;
        previous = index;
      } else if (row.sha256 !== candidates[0]!.sha256 || row.sizeBytes !== candidates[0]!.sizeBytes)
        return;
      used[index] = 1;
      last = index;
      candidates.push(row);
    }
    const { sha256, sizeBytes } = candidates[0]!;
    groups.push({ sha256, sizeBytes, candidates, potentialSavingsBytes: eligible * sizeBytes });
  }
  return groups;
}

type Claim = { kind: string; pfid: string; size: number | string | bigint; path: string };
export function nativeHardlinks(rows: Claim[]) {
  if (rows.length < 256 || rows.length > 131072 || !enabled()) return;
  let length = 0;
  for (const row of rows) {
    if (
      !row.path.isWellFormed() ||
      !row.pfid.isWellFormed() ||
      row.path.includes("\0") ||
      row.pfid.includes("\0") ||
      !decimal.test(String(row.size))
    )
      return;
    length +=
      4 + Buffer.byteLength(row.path) + Buffer.byteLength(row.pfid) + String(row.size).length;
    if (length > 16 * 1024 * 1024) return;
  }
  const input = Buffer.alloc(length);
  let p = 0;
  for (const row of rows) {
    input[p++] = row.kind === "torrent" ? 1 : row.kind === "library" ? 2 : 0;
    p += input.write(row.pfid, p) + 1;
    p += input.write(String(row.size), p) + 1;
    p += input.write(row.path, p) + 1;
  }
  const output = Buffer.alloc(rows.length * 12);
  const n = call(4, input, output, unused);
  if (n === undefined || n > output.length || n % 12) return;
  const findings = [];
  let previous = -1;
  for (let i = 0; i < n; i += 12) {
    const index = output.readUInt32LE(i),
      peer = output.readUInt32LE(i + 4),
      first = output.readUInt32LE(i + 8);
    const l = rows[index],
      t = rows[peer];
    if (
      index <= previous ||
      first > 1 ||
      l?.kind !== "library" ||
      t?.kind !== "torrent" ||
      l.pfid === t.pfid ||
      String(l.size) !== String(t.size)
    )
      return;
    previous = index;
    findings.push({
      libraryPath: l.path,
      torrentPath: t.path,
      sizeBytes: Number(l.size),
      wasteBytes: first * Number(l.size),
    });
  }
  return findings;
}

// Two counters and at most fifty (line, start, end, bodyStart, bodyEnd) records.
export function nativeTimingPreview(bytes: Buffer, offsetMs: number) {
  if (bytes.length < 32768 || bytes.length > 16 * 1024 * 1024 || !enabled()) return;
  const output = Buffer.alloc(1008);
  const length = call(5, bytes, output, unused, offsetMs >>> 0);
  const count = output.readUInt32LE(0);
  if (!count || length !== 8 + Math.min(count, 50) * 20 || output.readUInt32LE(4) > count) return;
  return output.subarray(0, length);
}

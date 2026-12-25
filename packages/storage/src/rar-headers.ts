import fsp, { type FileHandle } from "node:fs/promises";
import { crc32 } from "node:zlib";

/**
 * What the block headers of a RAR set say about it. Only headers are read, never compressed data:
 * bsdtar extracts the content, but it reports success for a solid set it skipped, for a set without
 * its last part and for damaged uncompressed files. These facts let the caller catch all three.
 */
export interface RarFacts {
  solid: boolean;
  encrypted: boolean;
  /** the last volume announces another one */
  incomplete: boolean;
  /** a volume ends before its own headers say it should */
  truncated: boolean;
  /** size and CRC-32 of every complete file; null when the archive stores no CRC-32 for it */
  files: { size: number; crc: number | null }[];
}

const HEADER_WINDOW = 4096;
const MAX_HEADER = 2 * 1024 ** 2;
const MAX_BLOCKS = 250_000;

class Cursor {
  offset = 0;
  constructor(readonly bytes: Buffer) {}
  /** RAR 5 variable-length number: seven bits a byte, low bits first. */
  number(): number {
    let value = 0;
    for (let shift = 0; shift < 70; shift += 7) {
      const byte = this.bytes.readUInt8(this.offset++);
      value += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return value;
    }
    throw new Error("invalid RAR number");
  }
}

async function readAt(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const bytes = Buffer.alloc(length);
  const { bytesRead } = await handle.read(bytes, 0, length, position);
  return bytes.subarray(0, bytesRead);
}

/** Reads the facts of a RAR 4 or RAR 5 set; `volumes` are its files in reading order. */
export async function readRarFacts(volumes: string[]): Promise<RarFacts> {
  const facts: RarFacts = { solid: false, encrypted: false, incomplete: false, truncated: false, files: [] };
  let blocks = 0;
  for (const volume of volumes) {
    const handle = await fsp.open(volume, "r");
    try {
      const { size } = await handle.stat();
      const version4 = (await readAt(handle, 0, 7))[6] === 0;
      let position = version4 ? 7 : 8;
      let more = false;
      let ended = false;
      while (position < size) {
        if (++blocks > MAX_BLOCKS) throw new Error("RAR archive has too many blocks");
        const block = await (version4 ? readBlock4 : readBlock5)(handle, position, facts);
        if (!block || position + block.length > size) {
          facts.truncated = true;
          break;
        }
        if (facts.encrypted) return facts;
        more ||= block.more;
        ended = block.end;
        if (ended) break;
        position += block.length;
      }
      // RAR 5 always closes with an end block; RAR 2 archives, read as version 4, have none.
      if (!ended && !version4) facts.truncated = true;
      facts.incomplete = more;
    } finally {
      await handle.close();
    }
  }
  return facts;
}

interface Block {
  length: number;
  end: boolean;
  more: boolean;
}

async function readBlock4(handle: FileHandle, position: number, facts: RarFacts): Promise<Block | null> {
  const head = await readAt(handle, position, 64);
  if (head.length < 7) return null;
  const type = head[2]!;
  const flags = head.readUInt16LE(3);
  const headerSize = head.readUInt16LE(5);
  if (headerSize < 7) return null;
  if (type === 0x73) {
    if (flags & 0x08) facts.solid = true;
    if (flags & 0x80) facts.encrypted = true;
  }
  if (type === 0x7b) return { length: headerSize, end: true, more: (flags & 1) !== 0 };
  let data = 0;
  let splitAfter = false;
  if (type === 0x74 || type === 0x7a) {
    if (head.length < 32) return null;
    const large = (flags & 0x100) !== 0;
    if (large && head.length < 40) return null;
    data = head.readUInt32LE(7) + (large ? head.readUInt32LE(32) * 2 ** 32 : 0);
    if (type === 0x74) {
      if (flags & 0x04) facts.encrypted = true;
      // Some writers mark only the files that build on an earlier one, not the archive.
      if (flags & 0x10) facts.solid = true;
      splitAfter = (flags & 2) !== 0;
      if (!splitAfter && (flags & 0xe0) !== 0xe0)
        facts.files.push({
          size: head.readUInt32LE(11) + (large ? head.readUInt32LE(36) * 2 ** 32 : 0),
          crc: head.readUInt32LE(16),
        });
    }
  } else if (flags & 0x8000) {
    if (head.length < 11) return null;
    data = head.readUInt32LE(7);
  }
  return { length: headerSize + data, end: false, more: splitAfter };
}

async function readBlock5(handle: FileHandle, position: number, facts: RarFacts): Promise<Block | null> {
  let bytes = await readAt(handle, position, HEADER_WINDOW);
  if (bytes.length < 7) return null;
  const size = new Cursor(bytes);
  size.offset = 4;
  const headerSize = size.number();
  const start = size.offset;
  if (headerSize < 2 || headerSize > MAX_HEADER) return null;
  if (start + headerSize > bytes.length) bytes = await readAt(handle, position, start + headerSize);
  if (start + headerSize > bytes.length) return null;
  const header = new Cursor(bytes.subarray(0, start + headerSize));
  header.offset = start;
  const type = header.number();
  const flags = header.number();
  const extra = flags & 1 ? header.number() : 0;
  const data = flags & 2 ? header.number() : 0;
  const splitAfter = (flags & 0x10) !== 0;
  if (type === 1 && header.number() & 4) facts.solid = true;
  if (type === 4) facts.encrypted = true;
  if (type === 5)
    return { length: start + headerSize, end: true, more: (header.number() & 1) !== 0 };
  if (type === 2) {
    const fileFlags = header.number();
    const unpacked = header.number();
    header.number(); // attributes
    if (fileFlags & 2) header.offset += 4; // modification time
    const crc = fileFlags & 4 ? header.bytes.readUInt32LE(header.offset) : null;
    if (crc !== null) header.offset += 4;
    if (header.number() & 0x40) facts.solid = true; // compression information
    // The extra area closes the header: records of size, type and content. Type 1 is encryption.
    const records = new Cursor(header.bytes);
    records.offset = start + headerSize - extra;
    while (extra && records.offset < start + headerSize) {
      const length = records.number();
      const next = records.offset + length;
      if (records.number() === 1) facts.encrypted = true;
      records.offset = next;
    }
    if (!splitAfter && (fileFlags & 1) === 0) facts.files.push({ size: unpacked, crc });
  }
  return { length: start + headerSize + data, end: false, more: type === 2 && splitAfter };
}

/** Whether these extracted files are exactly the ones the set describes, checksum included. */
export async function matchesRarFacts(
  facts: RarFacts,
  files: string[],
  signal?: AbortSignal
): Promise<boolean> {
  if (files.length !== facts.files.length) return false;
  const expected = [...facts.files];
  for (const file of files) {
    const handle = await fsp.open(file, "r");
    let crc = 0;
    let size = 0;
    try {
      const chunk = Buffer.allocUnsafe(1024 * 1024);
      for (;;) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
        if (bytesRead === 0) break;
        crc = crc32(chunk.subarray(0, bytesRead), crc);
        size += bytesRead;
      }
    } finally {
      await handle.close();
    }
    let match = expected.findIndex((entry) => entry.size === size && entry.crc === crc);
    if (match < 0) match = expected.findIndex((entry) => entry.size === size && entry.crc === null);
    if (match < 0) return false;
    expected.splice(match, 1);
  }
  return true;
}

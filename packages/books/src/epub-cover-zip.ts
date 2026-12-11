import fsp, { type FileHandle } from "node:fs/promises";
import { crc32, inflateRawSync } from "node:zlib";
import { DEFAULT_EPUB_ZIP_BUDGET, EpubArchiveSafetyError } from "./epub-zip.js";

interface CoverZipEntry {
  entryName: string;
  name: Buffer;
  flags: number;
  method: number;
  crc: number;
  size: number;
  compressedSize: number;
  offset: number;
}

const unsafe = (message: string): never => {
  throw new EpubArchiveSafetyError(message);
};

/** Random-access reader: large illustrated books never become whole-file RAM buffers. */
export class EpubCoverZip {
  private constructor(
    private readonly handle: FileHandle,
    private readonly size: number,
    private readonly mtimeNs: bigint,
    private readonly directoryOffset: number,
    private readonly entries: CoverZipEntry[]
  ) {}

  static async open(filePath: string): Promise<EpubCoverZip> {
    const handle = await fsp.open(filePath, "r");
    try {
      const stat = await handle.stat({ bigint: true });
      const size = Number(stat.size);
      const budget = DEFAULT_EPUB_ZIP_BUDGET;
      if (!stat.isFile() || size > budget.maxArchiveBytes)
        unsafe("EPUB exceeds the regular-file archive budget");
      const read = async (offset: number, length: number): Promise<Buffer> => {
        if (offset < 0 || length < 0 || offset + length > size)
          unsafe("EPUB ZIP range lies outside the archive");
        const bytes = Buffer.alloc(length);
        let done = 0;
        while (done < length) {
          const result = await handle.read(bytes, done, length - done, offset + done);
          if (!result.bytesRead) unsafe("EPUB archive changed during inspection");
          done += result.bytesRead;
        }
        return bytes;
      };
      const tailStart = Math.max(0, size - 22 - 0xffff);
      const tail = await read(tailStart, size - tailStart);
      let end = -1;
      for (let i = tail.length - 22; i >= 0; i--) {
        if (
          tail.readUInt32LE(i) === 0x06054b50 &&
          i + 22 + tail.readUInt16LE(i + 20) === tail.length
        ) {
          end = i;
          break;
        }
      }
      if (end < 0) unsafe("EPUB has no valid ZIP end record");
      const count = tail.readUInt16LE(end + 10);
      const directorySize = tail.readUInt32LE(end + 12);
      const directoryOffset = tail.readUInt32LE(end + 16);
      if (
        tail.readUInt16LE(end + 4) ||
        tail.readUInt16LE(end + 6) ||
        tail.readUInt16LE(end + 8) !== count
      )
        unsafe("multi-disk EPUB is unsupported");
      if (
        count > budget.maxEntries ||
        directorySize > 4 * 1024 * 1024 ||
        directoryOffset + directorySize > tailStart + end
      )
        unsafe("EPUB central directory exceeds its inspection budget");
      const directory = await read(directoryOffset, directorySize);
      const entries: CoverZipEntry[] = [];
      const names = new Set<string>();
      let cursor = 0;
      let expanded = 0;
      for (let i = 0; i < count; i++) {
        if (cursor + 46 > directory.length || directory.readUInt32LE(cursor) !== 0x02014b50)
          unsafe("invalid EPUB central directory");
        const nameLength = directory.readUInt16LE(cursor + 28);
        const length =
          46 +
          nameLength +
          directory.readUInt16LE(cursor + 30) +
          directory.readUInt16LE(cursor + 32);
        if (cursor + length > directory.length) unsafe("truncated EPUB directory entry");
        const name = directory.subarray(cursor + 46, cursor + 46 + nameLength);
        const entry: CoverZipEntry = {
          entryName: name.toString("utf8"),
          name,
          flags: directory.readUInt16LE(cursor + 8),
          method: directory.readUInt16LE(cursor + 10),
          crc: directory.readUInt32LE(cursor + 16),
          compressedSize: directory.readUInt32LE(cursor + 20),
          size: directory.readUInt32LE(cursor + 24),
          offset: directory.readUInt32LE(cursor + 42),
        };
        if (names.has(entry.entryName)) unsafe("EPUB contains duplicate entry names");
        names.add(entry.entryName);
        if (entry.flags & 1 || directory.readUInt16LE(cursor + 34) !== 0)
          unsafe("encrypted or multi-disk EPUB entry");
        if (
          entry.offset + 30 + entry.compressedSize > directoryOffset ||
          entry.size > budget.maxEntryExpandedBytes
        )
          unsafe("EPUB entry exceeds its size or offset budget");
        if (
          entry.size >= budget.compressionRatioFloorBytes &&
          entry.size / Math.max(1, entry.compressedSize) > budget.maxCompressionRatio
        )
          unsafe("EPUB entry exceeds compression ratio budget");
        expanded += entry.size;
        if (expanded > budget.maxTotalExpandedBytes)
          unsafe("EPUB exceeds total expanded-size budget");
        entries.push(entry);
        cursor += length;
      }
      if (cursor !== directory.length) unsafe("EPUB directory size does not match entry count");
      return new EpubCoverZip(handle, size, stat.mtimeNs, directoryOffset, entries);
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  getEntries(): readonly CoverZipEntry[] {
    return this.entries;
  }
  getEntry(name: string): CoverZipEntry | null {
    return this.entries.find((entry) => entry.entryName === name) ?? null;
  }
  async close(): Promise<void> {
    await this.handle.close();
  }

  private async read(offset: number, length: number): Promise<Buffer> {
    if (offset < 0 || length < 0 || offset + length > this.directoryOffset)
      unsafe("EPUB selected data lies outside its local entries");
    const bytes = Buffer.alloc(length);
    let done = 0;
    while (done < length) {
      const result = await this.handle.read(bytes, done, length - done, offset + done);
      if (!result.bytesRead) unsafe("EPUB selected data is truncated");
      done += result.bytesRead;
    }
    return bytes;
  }

  async readText(entry: CoverZipEntry, maxBytes: number, purpose: string): Promise<string> {
    return (await this.readBytes(entry, maxBytes, purpose)).toString("utf8");
  }

  async readBytes(entry: CoverZipEntry, maxBytes: number, purpose: string): Promise<Buffer> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0)
      throw new TypeError("invalid EPUB entry read limit");
    if (
      !this.entries.includes(entry) ||
      entry.size > maxBytes ||
      entry.compressedSize > maxBytes + 65536
    )
      unsafe(`EPUB ${purpose} exceeds its read budget`);
    const local = await this.read(entry.offset, 30);
    if (
      local.readUInt32LE(0) !== 0x04034b50 ||
      local.readUInt16LE(6) !== entry.flags ||
      local.readUInt16LE(8) !== entry.method
    )
      unsafe("EPUB local header differs from central directory");
    const nameLength = local.readUInt16LE(26);
    const name = await this.read(entry.offset + 30, nameLength);
    if (!name.equals(entry.name)) unsafe("EPUB local entry name differs from central directory");
    if (
      !(entry.flags & 8) &&
      (local.readUInt32LE(14) !== entry.crc ||
        local.readUInt32LE(18) !== entry.compressedSize ||
        local.readUInt32LE(22) !== entry.size)
    )
      unsafe("EPUB local sizes differ from central directory");
    const compressed = await this.read(
      entry.offset + 30 + nameLength + local.readUInt16LE(28),
      entry.compressedSize
    );
    const bytes =
      entry.method === 0
        ? compressed
        : entry.method === 8
          ? inflateRawSync(compressed, { maxOutputLength: maxBytes })
          : unsafe("unsupported EPUB compression method");
    if (bytes.length !== entry.size || crc32(bytes) !== entry.crc)
      unsafe("EPUB selected entry size or CRC is invalid");
    const stat = await this.handle.stat({ bigint: true });
    if (stat.size !== BigInt(this.size) || stat.mtimeNs !== this.mtimeNs)
      unsafe("EPUB archive changed during inspection");
    return bytes;
  }
}

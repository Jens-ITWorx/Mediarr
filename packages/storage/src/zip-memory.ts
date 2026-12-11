import yauzl, { type Entry } from "yauzl";
import { normalizeArchiveEntryPath } from "./archive-guard.js";

/** Bounded read of selected backup members. Never extracts or creates a filesystem path. */
export async function readZipMemory(
  input: Buffer,
  names: readonly string[],
  limits: { maxInputBytes: number; maxEntries: number; maxTotalBytes: number },
): Promise<Map<string, Buffer>> {
  if (input.length > limits.maxInputBytes) throw new Error("Backup ZIP input budget exceeded");
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(input, { lazyEntries: true, validateEntrySizes: true, strictFileNames: true }, (error, zip) => {
      if (error || !zip) { reject(new Error("Invalid backup ZIP")); return; }
      const output = new Map<string, Buffer>();
      const seen = new Set<string>();
      let entries = 0, total = 0, done = false;
      const fail = () => {
        if (done) return;
        done = true; zip.close(); reject(new Error("Invalid, ambiguous or oversized backup ZIP"));
      };
      zip.on("error", fail);
      zip.on("end", () => { if (!done) { done = true; resolve(output); } });
      zip.on("entry", (entry: Entry) => {
        const normalized = normalizeArchiveEntryPath(entry.fileName);
        const unixType = (entry.externalFileAttributes >>> 16) & 0o170000;
        if (++entries > limits.maxEntries || !normalized.ok ||
          seen.has(normalized.path.toLowerCase()) || (entry.generalPurposeBitFlag & 1) !== 0 ||
          (unixType !== 0 && unixType !== 0o100000 && unixType !== 0o040000) ||
          !Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 0 ||
          (total += entry.uncompressedSize) > limits.maxTotalBytes) { fail(); return; }
        seen.add(normalized.path.toLowerCase());
        if (!names.includes(normalized.path)) { zip.readEntry(); return; }
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) { fail(); return; }
          const chunks: Buffer[] = []; let bytes = 0;
          stream.on("error", fail);
          stream.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > entry.uncompressedSize || bytes > limits.maxTotalBytes) { stream.destroy(); fail(); return; }
            chunks.push(chunk);
          });
          stream.on("end", () => {
            if (done) return;
            if (bytes !== entry.uncompressedSize) { fail(); return; }
            output.set(normalized.path, Buffer.concat(chunks, bytes)); zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
}

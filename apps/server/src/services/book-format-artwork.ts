import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const MAX_IMAGE = 4 * 1024 ** 2;
const MAX_HEADER = 1024 ** 2;
const MAX_PDF = 64 * 1024 ** 2;

// A separate process provides a hard timeout and JS heap boundary for complex PDFs.
// No document URLs, scripts, attachments or media filesystem writes are used.
const PDF_RENDERER = String.raw`
import { open, constants } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const { getDocument } = await import(process.argv[1]);
const file = await open(process.argv[2], constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
try {
  const stat = await file.stat();
  if (!stat.isFile() || stat.size > 64 * 1024 ** 2 || stat.size < 8) throw Error('PDF size');
  const data = new Uint8Array(stat.size);
  let position = 0;
  while (position < data.length) {
    const read = await file.read(data, position, data.length - position, position);
    if (!read.bytesRead) throw Error('Truncated PDF');
    position += read.bytesRead;
  }
  const task = getDocument({ data, verbosity: 0, isEvalSupported: false,
    useSystemFonts: false, disableFontFace: true, maxImageSize: 16000000,
    canvasMaxAreaInBytes: 4 * 1024 ** 2, useWasm: false,
    cMapUrl: fileURLToPath(new URL('../../cmaps/', process.argv[1])).replaceAll('\\', '/'), cMapPacked: true,
    standardFontDataUrl: fileURLToPath(new URL('../../standard_fonts/', process.argv[1])).replaceAll('\\', '/') });
  task.onPassword = () => { process.exitCode = 1; task.destroy(); };
  try {
    const pdf = await task.promise;
    const page = await pdf.getPage(1);
    const base = page.getViewport({ scale: 1 });
    if (!Number.isFinite(base.width) || !Number.isFinite(base.height) ||
      base.width <= 0 || base.height <= 0) throw Error('PDF dimensions');
    const viewport = page.getViewport({ scale: Math.min(800 / base.width, 800 / base.height) });
    const factory = pdf.canvasFactory;
    const target = factory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
    try {
      await page.render({ canvas: target.canvas, canvasContext: target.context, viewport }).promise;
      const bytes = target.canvas.toBuffer('image/png');
      if (bytes.length > 4 * 1024 ** 2) throw Error('PDF output size');
      process.stdout.write(bytes);
    } finally { factory.destroy(target); }
  } finally { await task.destroy(); }
} finally { await file.close(); }
`;

/** Render the actual first PDF page as cover, with no provider identity guessing. */
export async function extractPdfCover(file: string): Promise<Buffer | null> {
  try {
    const identity = async () => {
      const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        return await handle.stat({ bigint: true });
      } finally {
        await handle.close();
      }
    };
    const require = createRequire(import.meta.url);
    const pdfModule = pathToFileURL(require.resolve("pdfjs-dist/legacy/build/pdf.mjs")).href;
    const before = await identity();
    if (!before.isFile() || before.size > BigInt(MAX_PDF) || before.size < 8n) return null;
    const bytes = await new Promise<Buffer>((resolve, reject) => {
      execFile(
        process.execPath,
        ["--max-old-space-size=192", "--input-type=module", "-e", PDF_RENDERER, pdfModule, file],
        {
          timeout: 10000,
          killSignal: "SIGKILL",
          maxBuffer: MAX_IMAGE,
          windowsHide: true,
          encoding: "buffer",
        },
        (error, stdout) => (error ? reject(error) : resolve(stdout))
      );
    });
    const after = await identity();
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    )
      return null;
    return bytes.length <= MAX_IMAGE &&
      bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      ? bytes
      : null;
  } catch {
    return null;
  }
}

/** Reads the explicitly declared MOBI/AZW cover without parsing or decompressing book text.
 * Callers must enforce registered-root containment and the stored asset identity.
 * Record layout: https://github.com/766b/mobi/blob/master/header.go and exth.go.
 */
export async function extractMobiCover(file: string): Promise<Buffer | null> {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await handle.stat({ bigint: true });
    const size = Number(before.size);
    if (!before.isFile() || !Number.isSafeInteger(size) || size < 94) return null;
    const read = async (offset: number, length: number): Promise<Buffer> => {
      if (offset < 0 || length < 0 || length > MAX_IMAGE || offset + length > size)
        throw new Error("MOBI record exceeds read budget");
      const bytes = Buffer.alloc(length);
      let done = 0;
      while (done < length) {
        const result = await handle.read(bytes, done, length - done, offset + done);
        if (!result.bytesRead) throw new Error("Truncated MOBI record");
        done += result.bytesRead;
      }
      return bytes;
    };
    const pdb = await read(0, 78);
    if (pdb.toString("ascii", 60, 68) !== "BOOKMOBI") return null;
    const count = pdb.readUInt16BE(76);
    if (count < 2) return null;
    const tableEnd = 78 + count * 8;
    const table = await read(78, count * 8);
    const offsets = Array.from({ length: count }, (_, index) => table.readUInt32BE(index * 8));
    if (
      offsets.some(
        (offset, index) =>
          offset < tableEnd || offset >= size || (index > 0 && offset <= offsets[index - 1]!)
      )
    )
      return null;
    const headerSize = offsets[1]! - offsets[0]!;
    if (headerSize < 148 || headerSize > MAX_HEADER) return null;
    const header = await read(offsets[0]!, headerSize);
    if (header.readUInt16BE(12) !== 0 || header.toString("ascii", 16, 20) !== "MOBI") return null;
    const mobiLength = header.readUInt32BE(20);
    if (mobiLength < 116 || 16 + mobiLength + 12 > header.length) return null;
    if ((header.readUInt32BE(128) & 0x40) === 0) return null;
    const firstImage = header.readUInt32BE(108);
    const exth = 16 + mobiLength;
    if (header.toString("ascii", exth, exth + 4) !== "EXTH") return null;
    const exthSize = header.readUInt32BE(exth + 4);
    const exthCount = header.readUInt32BE(exth + 8);
    if (exthSize < 12 || exth + exthSize > header.length || exthCount > 4096) return null;
    let position = exth + 12;
    let coverOffset: number | null = null;
    for (let index = 0; index < exthCount; index++) {
      if (position + 8 > exth + exthSize) return null;
      const type = header.readUInt32BE(position);
      const length = header.readUInt32BE(position + 4);
      if (length < 8 || position + length > exth + exthSize) return null;
      if (type === 201) {
        if (length !== 12 || coverOffset !== null) return null;
        coverOffset = header.readUInt32BE(position + 8);
      }
      position += length;
    }
    if (coverOffset === null || coverOffset === 0xffffffff || firstImage === 0xffffffff)
      return null;
    const record = firstImage + coverOffset;
    if (record < 1 || record >= count) return null;
    const start = offsets[record]!;
    const length = (offsets[record + 1] ?? size) - start;
    if (length < 8 || length > MAX_IMAGE) return null;
    const image = await read(start, length);
    // Do not return arbitrary records if an invalid declaration points at book text.
    const raster =
      (image[0] === 255 && image[1] === 216 && image[2] === 255) ||
      image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
      /^GIF8[79]a$/.test(image.toString("ascii", 0, 6)) ||
      (image.toString("ascii", 0, 4) === "RIFF" && image.toString("ascii", 8, 12) === "WEBP");
    if (!raster) return null;
    const after = await handle.stat({ bigint: true });
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    )
      return null;
    return image;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

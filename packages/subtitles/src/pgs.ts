/**
 * Blu-ray PGS (`.sup`) subtitle decoding for OCR (master TODO 184). A PGS stream is a sequence of
 * segments: a presentation composition (PCS) places objects on screen at a timestamp, palettes
 * (PDS) map colour indexes to YCbCr + alpha, and objects (ODS) carry run-length encoded bitmaps.
 * Each displayed composition becomes one grayscale image (dark text on white, which is what OCR
 * engines expect) with a start and end time. Nothing here touches the filesystem.
 */

import { nativePaint } from "@mediarr/storage/native-media";

const SEGMENT_PDS = 0x14;
const SEGMENT_ODS = 0x15;
const SEGMENT_PCS = 0x16;
const SEGMENT_END = 0x80;
/** PGS timestamps run at 90 kHz. */
const TICKS_PER_MS = 90;
/** Bounds that keep a hostile stream from allocating unbounded memory. */
const MAX_DIMENSION = 4096;
const MAX_CAPTIONS = 20_000;
const PADDING = 12;

export interface PgsCaption {
  startMs: number;
  /** null when the stream ends without clearing the last caption */
  endMs: number | null;
  width: number;
  height: number;
  /** 8-bit grayscale, row-major; 0 is ink, 255 is background */
  gray: Uint8Array;
}

interface PaletteEntry {
  y: number;
  alpha: number;
}

interface PgsObject {
  width: number;
  height: number;
  data: Buffer[];
}

interface Placement {
  objectId: number;
  x: number;
  y: number;
}

export class PgsParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PgsParseError";
  }
}

/** Decode the PGS run-length encoding into palette indexes. */
export function decodePgsRle(data: Buffer, width: number, height: number): Uint8Array {
  const pixels = new Uint8Array(width * height);
  visitRuns(data, width, height, (x, y, length, color) => {
    const start = y * width + x;
    pixels.fill(color, start, start + length);
  });
  return pixels;
}

// Emit implicit zeroes too: palette index zero can be opaque, even on a short row.
function visitRuns(
  data: Buffer,
  width: number,
  height: number,
  paint: (x: number, y: number, length: number, color: number) => void
) {
  let x = 0;
  let y = 0;
  let i = 0;
  const put = (count: number, color: number) => {
    const length = Math.min(count, width - x);
    if (length > 0) paint(x, y, length, color);
    x += length;
  };
  while (i < data.length && y < height) {
    const b = data[i++]!;
    if (b !== 0) {
      put(1, b);
      continue;
    }
    if (i >= data.length) break;
    const flag = data[i++]!;
    if (flag === 0) {
      put(width - x, 0);
      x = 0;
      y++;
      continue;
    }
    const long = (flag & 0x40) !== 0;
    const colored = (flag & 0x80) !== 0;
    let count = flag & 0x3f;
    if (long) {
      if (i >= data.length) break;
      count = (count << 8) | data[i++]!;
    }
    let color = 0;
    if (colored) {
      if (i >= data.length) break;
      color = data[i++]!;
    }
    put(count, color);
  }
  while (y < height && width > 0) {
    put(width - x, 0);
    x = 0;
    y++;
  }
}

/** Parse a complete `.sup` buffer into timed caption images (small streams and tests). */
export function parsePgs(buf: Buffer): PgsCaption[] {
  return [...iteratePgs(buf)];
}

/**
 * Yield timed caption images one at a time, so a caller can recognise and release each canvas
 * before the next is drawn: memory stays one caption deep however long the stream is.
 */
export function* iteratePgs(buf: Buffer): Generator<PgsCaption> {
  const decoder = pgsDecoder(false);
  let offset = 0;
  while (offset + 13 <= buf.length) {
    if (buf[offset] !== 0x50 || buf[offset + 1] !== 0x47)
      throw new PgsParseError(`missing PG segment marker at byte ${offset}`);
    const pts = buf.readUInt32BE(offset + 2);
    const type = buf[offset + 10]!;
    const size = buf.readUInt16BE(offset + 11);
    const start = offset + 13;
    const end = start + size;
    if (end > buf.length) throw new PgsParseError("truncated PGS segment");
    const seg = buf.subarray(start, end);
    const caption = decoder.accept(type, pts, seg);
    if (caption) yield caption;
    offset = end;
  }
  const last = decoder.finish();
  if (last) yield last;
}

// A segment length is uint16. Read at most one segment ahead of recognition.
// Only retained object fragments are copied so a tiny slice cannot pin a whole input chunk.
export async function* streamPgs(
  source: AsyncIterable<Buffer>,
  maxBytes: number,
  signal?: AbortSignal
): AsyncGenerator<PgsCaption> {
  const decoder = pgsDecoder(true);
  const frame = Buffer.allocUnsafe(13 + 65535);
  let used = 0,
    need = 13,
    offset = 0,
    total = 0;
  for await (const chunk of source) {
    signal?.throwIfAborted();
    total += chunk.length;
    if (total > maxBytes) throw new PgsParseError("the subtitle stream exceeds the OCR byte limit");
    let pos = 0;
    while (pos < chunk.length) {
      const n = Math.min(need - used, chunk.length - pos);
      chunk.copy(frame, used, pos, pos + n);
      pos += n;
      used += n;
      if (used < need) continue;
      if (need === 13) {
        if (frame[0] !== 0x50 || frame[1] !== 0x47)
          throw new PgsParseError(`missing PG segment marker at byte ${offset}`);
        need += frame.readUInt16BE(11);
        if (used < need) continue;
      }
      const caption = decoder.accept(frame[10]!, frame.readUInt32BE(2), frame.subarray(13, need));
      if (caption) yield caption;
      offset += need;
      need = 13;
      used = 0;
    }
  }
  signal?.throwIfAborted();
  if (used >= 13) throw new PgsParseError("truncated PGS segment");
  const last = decoder.finish();
  if (last) yield last;
}

function pgsDecoder(reusable: boolean) {
  const retain = (bytes: Buffer) => (reusable ? Buffer.from(bytes) : bytes);
  // Palettes are keyed by id: a composition names the palette its objects are drawn with.
  const palettes = new Map<number, Map<number, PaletteEntry>>();
  const objects = new Map<number, PgsObject>();
  type Display = { startMs: number; placements: Placement[]; paletteId: number };
  let pending: Display | null = null;
  let current: Display | null = null;
  let count = 0;

  function accept(type: number, pts: number, seg: Buffer): PgsCaption | null {
    let output: PgsCaption | null = null;
    const ms = Math.round(pts / TICKS_PER_MS);

    if (type === SEGMENT_PCS && seg.length >= 11) {
      const objectCount = seg[10]!;
      const paletteId = seg[9]!;
      const placements: Placement[] = [];
      let p = 11;
      for (let n = 0; n < objectCount && p + 8 <= seg.length; n++) {
        const objectId = seg.readUInt16BE(p);
        const cropped = (seg[p + 3]! & 0x80) !== 0;
        placements.push({ objectId, x: seg.readUInt16BE(p + 4), y: seg.readUInt16BE(p + 6) });
        p += cropped ? 16 : 8;
      }
      // A composition with objects starts a caption (ending the previous one); an empty one clears.
      if (current) {
        const display: Display = current;
        current = null;
        const caption = compose(
          display.startMs,
          ms,
          display.placements,
          objects,
          palettes.get(display.paletteId) ?? new Map()
        );
        if (caption) {
          if (++count > MAX_CAPTIONS) throw new PgsParseError("too many subtitle captions");
          output = caption;
        }
      }
      pending = placements.length ? { startMs: ms, placements, paletteId } : null;
    } else if (type === SEGMENT_PDS && seg.length >= 2) {
      const paletteId = seg[0]!;
      const palette = palettes.get(paletteId) ?? new Map<number, PaletteEntry>();
      for (let p = 2; p + 5 <= seg.length; p += 5)
        palette.set(seg[p]!, { y: seg[p + 1]!, alpha: seg[p + 4]! });
      palettes.set(paletteId, palette);
    } else if (type === SEGMENT_ODS && seg.length >= 4) {
      const objectId = seg.readUInt16BE(0);
      const first = (seg[3]! & 0x80) !== 0;
      if (first) {
        if (seg.length < 11) throw new PgsParseError("truncated PGS object");
        const width = seg.readUInt16BE(7);
        const height = seg.readUInt16BE(9);
        if (width === 0 || height === 0 || width > MAX_DIMENSION || height > MAX_DIMENSION)
          throw new PgsParseError("PGS object has invalid dimensions");
        objects.set(objectId, { width, height, data: [retain(seg.subarray(11))] });
      } else objects.get(objectId)?.data.push(retain(seg.subarray(4)));
    } else if (type === SEGMENT_END && pending) {
      current = pending;
      pending = null;
    }
    return output;
  }
  function finish(): PgsCaption | null {
    if (current) {
      const display: Display = current;
      const caption = compose(
        display.startMs,
        null,
        display.placements,
        objects,
        palettes.get(display.paletteId) ?? new Map()
      );
      if (caption) return caption;
    }
    return null;
  }
  return { accept, finish };
}

function compose(
  startMs: number,
  endMs: number | null,
  placements: Placement[],
  objects: Map<number, PgsObject>,
  palette: Map<number, PaletteEntry>
): PgsCaption | null {
  const placed = placements.flatMap((placement) => {
    const object = objects.get(placement.objectId);
    return object ? [{ placement, object }] : [];
  });
  if (!placed.length) return null;
  const left = Math.min(...placed.map((p) => p.placement.x));
  const top = Math.min(...placed.map((p) => p.placement.y));
  const right = Math.max(...placed.map((p) => p.placement.x + p.object.width));
  const bottom = Math.max(...placed.map((p) => p.placement.y + p.object.height));
  const width = right - left + PADDING * 2;
  const height = bottom - top + PADDING * 2;
  if (width > MAX_DIMENSION + PADDING * 2 || height > MAX_DIMENSION + PADDING * 2) return null;
  const gray = new Uint8Array(width * height).fill(255);
  const shades = new Uint8Array(256).fill(255);
  for (const [index, entry] of palette) {
    const luma = Math.min(1, Math.max(0, (entry.y - 16) / 219));
    shades[index] = Math.round(255 - luma * (entry.alpha / 255) * 255);
  }
  let ink = false;
  for (const { placement, object } of placed) {
    const data = object.data.length === 1 ? object.data[0]! : Buffer.concat(object.data);
    const origin = (placement.y - top + PADDING) * width + placement.x - left + PADDING;
    const painted = nativePaint(data, shades, gray, origin, width, object.width, object.height);
    if (painted !== undefined) {
      ink ||= painted;
      continue;
    }
    visitRuns(data, object.width, object.height, (x, y, length, color) => {
      const value = shades[color]!;
      if (value === 255) return;
      if (value < 128) ink = true;
      const start = origin + y * width + x;
      // Preserve the darkest pixel when objects overlap.
      if (value === 0) gray.fill(0, start, start + length);
      else for (let i = start; i < start + length; i++) if (value < gray[i]!) gray[i] = value;
    });
  }
  return ink ? { startMs, endMs, width, height, gray } : null;
}

/** Binary PGM (P5) encoding, which Tesseract (Leptonica) reads directly. */
export function captionToPgm(caption: Pick<PgsCaption, "width" | "height" | "gray">): Buffer {
  return Buffer.concat([
    Buffer.from(`P5\n${caption.width} ${caption.height}\n255\n`, "ascii"),
    caption.gray,
  ]);
}

const pad = (n: number, width = 2) => String(n).padStart(width, "0");
const srtTime = (ms: number) =>
  `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;

/** Assemble recognised captions into SRT; empty recognitions are dropped. */
export function captionsToSrt(
  items: { startMs: number; endMs: number | null; text: string }[]
): string {
  const cues: { start: number; end: number; text: string }[] = [];
  for (const [index, item] of items.entries()) {
    const text = item.text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .join("\n");
    if (!text) continue;
    const next = items[index + 1]?.startMs;
    const end = Math.max(
      item.endMs ?? (next !== undefined ? next : item.startMs + 4000),
      item.startMs + 1
    );
    const previous = cues.at(-1);
    // Palette-only updates (fades) repeat the same caption back to back: one cue covers them.
    if (previous && previous.text === text && item.startMs - previous.end <= 100) {
      previous.end = Math.max(previous.end, end);
      continue;
    }
    cues.push({ start: item.startMs, end, text });
  }
  return cues
    .map(
      (cue, index) => `${index + 1}\n${srtTime(cue.start)} --> ${srtTime(cue.end)}\n${cue.text}\n`
    )
    .join("\n");
}

/** ISO 639 codes as stored on subtitle artifacts → Tesseract traineddata names. */
const TESSERACT_LANGUAGES: Record<string, string> = {
  en: "eng",
  eng: "eng",
  nl: "nld",
  nld: "nld",
  dut: "nld",
  de: "deu",
  deu: "deu",
  ger: "deu",
  fr: "fra",
  fra: "fra",
  fre: "fra",
  es: "spa",
  spa: "spa",
};

/** The Tesseract language for a subtitle language, or null when the image has no model for it. */
export function tesseractLanguage(language: string): string | null {
  return TESSERACT_LANGUAGES[language.toLowerCase().split("-")[0]!] ?? null;
}

/** PGS is the only bitmap subtitle format Mediarr can OCR (VobSub/DVB are not decoded). */
export function isPgsCodec(codec: string | null | undefined): boolean {
  return codec === "hdmv_pgs_subtitle" || codec === "pgssub";
}

/**
 * Charset detection + UTF-8 normalization for subtitle payloads. Deliberately dependency-free:
 * BOM detection, UTF-16 heuristics, UTF-8 validation, Windows-1252 fallback. Subtitle CONTENT never
 * appears in errors or logs (privacy + log hygiene).
 */

export interface NormalizedText {
  text: string;
  detected: "utf-8" | "utf-8-bom" | "utf-16le" | "utf-16be" | "windows-1252";
}

export function normalizeToUtf8(input: Uint8Array): NormalizedText {
  const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);

  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: buf.subarray(3).toString("utf8"), detected: "utf-8-bom" };
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: buf.subarray(2).toString("utf16le"), detected: "utf-16le" };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return { text: swapBytes(buf.subarray(2)).toString("utf16le"), detected: "utf-16be" };
  }
  // BOM-less UTF-16 heuristic: many NUL bytes in even/odd positions
  if (buf.length >= 8) {
    let evenNuls = 0;
    let oddNuls = 0;
    const sample = Math.min(buf.length, 512);
    for (let i = 0; i < sample; i++) {
      if (buf[i] === 0) {
        if (i % 2 === 0) oddNuls++;
        else evenNuls++;
      }
    }
    if (evenNuls > sample / 8) return { text: buf.toString("utf16le"), detected: "utf-16le" };
    if (oddNuls > sample / 8)
      return { text: swapBytes(buf).toString("utf16le"), detected: "utf-16be" };
  }

  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(buf), detected: "utf-8" };
  } catch {
    return { text: new TextDecoder("windows-1252").decode(buf), detected: "windows-1252" };
  }
}

function swapBytes(buf: Buffer): Buffer {
  return Buffer.from(buf.subarray(0, buf.length - (buf.length % 2))).swap16();
}

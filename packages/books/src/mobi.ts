import fsp from "node:fs/promises";

/**
 * MOBI / AZW3 (KF8) embedded metadata (master TODO P3, "AZW3/MOBI embedded metadata"): a PalmDB
 * container whose record 0 carries the PalmDOC + MOBI headers and, when flagged, an EXTH block of
 * typed records. Only the metadata records this engine can assert are read; nothing is decoded
 * from the text records. A malformed file yields nulls, never a throw — the caller reports the
 * container truthfully and moves on.
 *
 * References: MobileRead wiki "MOBI" (PalmDOC/MOBI/EXTH layouts), "PDB" (PalmDB record list).
 */
export interface MobiMetadata {
  title: string | null;
  authors: string[];
  publisher: string | null;
  language: string | null;
  publishedYear: number | null;
  isbn: string | null;
  description: string | null;
  subjects: string[];
  /** KF8 (AZW3) vs classic MOBI 7 — detected from the MOBI header version and KF8 boundary */
  kf8: boolean;
}

const EXTH = {
  AUTHOR: 100,
  PUBLISHER: 101,
  DESCRIPTION: 103,
  ISBN: 104,
  SUBJECT: 105,
  PUBLISHING_DATE: 106,
  LANGUAGE: 524,
  UPDATED_TITLE: 503,
} as const;

/** MOBI locale codes (low byte = language) for the header fallback when EXTH 524 is absent. */
const LOCALE_LANGUAGE: Record<number, string> = {
  1: "ar", 4: "zh", 5: "cs", 6: "da", 7: "de", 8: "el", 9: "en", 10: "es", 11: "fi", 12: "fr", 13: "he", 14: "hu", 15: "is", 16: "it", 17: "ja", 18: "ko", 19: "nl", 20: "no", 21: "pl", 22: "pt", 23: "rm", 24: "ro", 25: "ru", 26: "hr", 27: "sk", 28: "sq", 29: "sv", 30: "th", 31: "tr", 32: "ur", 33: "id", 34: "uk", 35: "be", 36: "sl", 37: "et", 38: "lv", 39: "lt", 41: "fa", 42: "vi", 43: "hy", 44: "az", 45: "eu", 47: "mk", 54: "af", 55: "ka", 56: "fo", 57: "hi", 62: "ms", 63: "kk", 69: "sw", 70: "uz", 71: "tt", 72: "bn", 73: "pa", 74: "gu", 75: "or", 76: "ta", 77: "te", 78: "kn", 79: "ml", 80: "as", 81: "mr", 82: "sa", 87: "kok", 88: "mni", 89: "sd", 91: "syr", 92: "ne", 96: "ne",
};

export function parseMobiBuffer(buf: Buffer): MobiMetadata | null {
  const empty: MobiMetadata = { title: null, authors: [], publisher: null, language: null, publishedYear: null, isbn: null, description: null, subjects: [], kf8: false };
  if (buf.length < 78 + 8) return null;
  if (buf.subarray(60, 68).toString("latin1") !== "BOOKMOBI" && !buf.subarray(60, 68).toString("latin1").startsWith("TPZ")) return null;
  const numRecords = buf.readUInt16BE(76);
  if (numRecords < 1 || 78 + numRecords * 8 > buf.length) return null;
  const record0Start = buf.readUInt32BE(78);
  const record0End = numRecords > 1 ? buf.readUInt32BE(78 + 8) : buf.length;
  if (record0Start >= buf.length || record0End > buf.length || record0End <= record0Start) return null;
  const rec = buf.subarray(record0Start, record0End);
  // PalmDOC header is 16 bytes; the MOBI header follows and starts with "MOBI"
  if (rec.length < 16 + 24 || rec.subarray(16, 20).toString("latin1") !== "MOBI") return { ...empty };
  const headerLength = rec.readUInt32BE(20);
  // record-relative offsets (PalmDOC 16 bytes + MOBI header): 28 encoding, 36 version, 84/88 full
  // name, 108 locale, 128 EXTH flags — per the MobileRead MOBI layout
  const textEncoding = rec.length >= 32 ? rec.readUInt32BE(28) : 65001;
  const decode = (b: Buffer): string => (textEncoding === 1252 ? b.toString("latin1") : b.toString("utf8")).replace(/\0+$/g, "").trim();
  const version = rec.length >= 40 ? rec.readUInt32BE(36) : 0;
  const locale = rec.length >= 112 ? rec.readUInt32BE(108) : 0;
  const out: MobiMetadata = { ...empty, kf8: version >= 8 };
  // full name (title) from the MOBI header
  if (rec.length >= 92) {
    const nameOffset = rec.readUInt32BE(84);
    const nameLength = rec.readUInt32BE(88);
    if (nameOffset > 0 && nameLength > 0 && nameOffset + nameLength <= rec.length) {
      const name = decode(rec.subarray(nameOffset, nameOffset + nameLength));
      if (name) out.title = name;
    }
  }
  const exthFlags = rec.length >= 132 ? rec.readUInt32BE(128) : 0;
  if (exthFlags & 0x40) {
    const exthStart = 16 + headerLength;
    if (exthStart + 12 <= rec.length && rec.subarray(exthStart, exthStart + 4).toString("latin1") === "EXTH") {
      const count = rec.readUInt32BE(exthStart + 8);
      let pos = exthStart + 12;
      for (let i = 0; i < count && pos + 8 <= rec.length; i++) {
        const type = rec.readUInt32BE(pos);
        const length = rec.readUInt32BE(pos + 4);
        if (length < 8 || pos + length > rec.length) break;
        const data = rec.subarray(pos + 8, pos + length);
        const text = decode(data);
        switch (type) {
          case EXTH.AUTHOR:
            if (text && !out.authors.includes(text)) out.authors.push(text);
            break;
          case EXTH.PUBLISHER:
            out.publisher = out.publisher ?? (text || null);
            break;
          case EXTH.DESCRIPTION:
            out.description = out.description ?? (text || null);
            break;
          case EXTH.ISBN: {
            const digits = text.replace(/[^0-9Xx]/g, "");
            if (digits.length === 10 || digits.length === 13) out.isbn = out.isbn ?? digits.toUpperCase();
            break;
          }
          case EXTH.SUBJECT:
            if (text && !out.subjects.includes(text)) out.subjects.push(text);
            break;
          case EXTH.PUBLISHING_DATE: {
            const year = Number(text.slice(0, 4));
            if (Number.isInteger(year) && year > 0) out.publishedYear = out.publishedYear ?? year;
            break;
          }
          case EXTH.LANGUAGE:
            out.language = out.language ?? (text ? text.toLowerCase().slice(0, 5) : null);
            break;
          case EXTH.UPDATED_TITLE:
            if (text) out.title = text; // the updated title wins over the header name
            break;
          default:
            break;
        }
        pos += length;
      }
    }
  }
  if (!out.language && locale) out.language = LOCALE_LANGUAGE[locale & 0xff] ?? null;
  return out;
}

/** Reads record 0 only — never the whole book. */
export async function readMobiMetadata(filePath: string, maxBytes = 2 * 1024 * 1024): Promise<MobiMetadata | null> {
  const handle = await fsp.open(filePath, "r").catch(() => null);
  if (!handle) return null;
  try {
    const stat = await handle.stat();
    const size = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(size);
    await handle.read(buf, 0, size, 0);
    return parseMobiBuffer(buf);
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

import { createHash } from "node:crypto";

/**
 * Minimal clean-room bencode reader for infohash extraction. Computing the v1 infohash (sha1 of
 * the raw bencoded `info` dict) BEFORE handing a .torrent to a client gives Mediarr a
 * deterministic external job id even for clients that return nothing on add (qBittorrent) —
 * the cornerstone of deterministic import identity.
 */

interface Slice {
  start: number;
  end: number;
}

class BencodeReader {
  #pos = 0;
  constructor(
    private readonly buf: Uint8Array,
    private readonly strict = false
  ) {}

  get position(): number {
    return this.#pos;
  }

  /** Parses one value; records raw byte ranges of top-level dict values via onEntry. */
  parseValue(onEntry?: (key: string, raw: Slice) => void, depth = 0): void {
    if (this.strict && depth > 32) throw new Error("bencode: excessive nesting");
    const b = this.buf[this.#pos];
    if (b === undefined) throw new Error("bencode: unexpected end");
    const c = String.fromCharCode(b);
    if (c === "i") {
      this.#pos++;
      this.#seek("e");
      this.#pos++;
      return;
    }
    if (c === "l") {
      this.#pos++;
      while (this.buf[this.#pos] !== 0x65 /* e */) this.parseValue(undefined, depth + 1);
      this.#pos++;
      return;
    }
    if (c === "d") {
      this.#pos++;
      const seen = this.strict ? new Set<string>() : null;
      while (this.buf[this.#pos] !== 0x65 /* e */) {
        const key = this.#readString();
        if (seen) {
          if (seen.has(key) || ["attr", "symlink path", "meta version"].includes(key))
            throw new Error("bencode: unsupported pilot file metadata");
          seen.add(key);
        }
        const start = this.#pos;
        this.parseValue(undefined, depth + 1);
        onEntry?.(key, { start, end: this.#pos });
      }
      this.#pos++;
      return;
    }
    if (c >= "0" && c <= "9") {
      this.#readString();
      return;
    }
    throw new Error(`bencode: unexpected byte "${c}" at ${this.#pos}`);
  }

  #seek(char: string): void {
    const code = char.charCodeAt(0);
    while (this.#pos < this.buf.length && this.buf[this.#pos] !== code) this.#pos++;
    if (this.#pos >= this.buf.length) throw new Error("bencode: unterminated value");
  }

  #readString(): string {
    let len = 0;
    while (this.buf[this.#pos] !== 0x3a /* : */) {
      const digit = this.buf[this.#pos];
      if (digit === undefined || digit < 0x30 || digit > 0x39) throw new Error("bencode: bad string length");
      len = len * 10 + (digit - 0x30);
      this.#pos++;
    }
    this.#pos++;
    const value = Buffer.from(this.buf.slice(this.#pos, this.#pos + len)).toString("latin1");
    this.#pos += len;
    return value;
  }
}

/** v1 infohash (lowercase hex) of a .torrent file's info dict, or null when unparsable. */
export function infohashFromTorrentFile(
  torrentBytes: Uint8Array,
  options: { requirePlainV1Metainfo?: boolean } = {}
): string | null {
  try {
    let infoSlice: Slice | null = null;
    const reader = new BencodeReader(torrentBytes, options.requirePlainV1Metainfo);
    reader.parseValue((key, raw) => {
      if (key !== "info") return;
      if (options.requirePlainV1Metainfo && torrentBytes[raw.start] !== 0x64)
        throw new Error("bencode: invalid info dictionary");
      infoSlice = raw;
    });
    if (!infoSlice) return null;
    if (options.requirePlainV1Metainfo && reader.position !== torrentBytes.length) return null;
    const { start, end } = infoSlice as Slice;
    return createHash("sha1").update(torrentBytes.slice(start, end)).digest("hex");
  } catch {
    return null;
  }
}

/**
 * The payload name (`info.name`) a torrent client will materialize on disk, or null when
 * unparsable. This is the only completion identity a blackhole-style client can ever observe:
 * the external watcher consumes the dropped .torrent and the payload later appears in the output
 * directory under exactly this name.
 */
export function torrentPayloadName(torrentBytes: Uint8Array): string | null {
  try {
    let infoSlice: Slice | null = null;
    new BencodeReader(torrentBytes).parseValue((key, raw) => {
      if (key === "info") infoSlice = raw;
    });
    if (!infoSlice) return null;
    const info = torrentBytes.slice((infoSlice as Slice).start, (infoSlice as Slice).end);
    let nameSlice: Slice | null = null;
    new BencodeReader(info).parseValue((key, raw) => {
      // "name.utf-8" is the legacy-encoding escape hatch; clients prefer it when present.
      if (key === "name.utf-8" || (key === "name" && !nameSlice)) nameSlice = raw;
    });
    if (!nameSlice) return null;
    const raw = info.slice((nameSlice as Slice).start, (nameSlice as Slice).end);
    const sep = raw.indexOf(0x3a /* : */);
    if (sep === -1) return null;
    const name = Buffer.from(raw.slice(sep + 1)).toString("utf8").trim();
    return name || null;
  } catch {
    return null;
  }
}

/** Infohash (lowercase hex, 40 chars) from a magnet link's btih parameter, or null. */
export function infohashFromMagnet(magnetUri: string): string | null {
  try {
    const url = new URL(magnetUri);
    if (url.protocol !== "magnet:") return null;
    for (const xt of url.searchParams.getAll("xt")) {
      const match = xt.match(/^urn:btih:([0-9a-fA-F]{40}|[A-Z2-7]{32})$/);
      if (!match) continue;
      const value = match[1]!;
      if (value.length === 40) return value.toLowerCase();
      return base32ToHex(value);
    }
    return null;
  } catch {
    return null;
  }
}

function base32ToHex(base32: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of base32) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) throw new Error("bad base32");
    bits += idx.toString(2).padStart(5, "0");
  }
  let hex = "";
  for (let i = 0; i + 4 <= bits.length; i += 4) {
    hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  }
  return hex.slice(0, 40);
}

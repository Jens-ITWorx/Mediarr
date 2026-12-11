/**
 * SN030: a .torrent or .nzb file dropped on the window. The browser reads only what the dialog
 * needs to show (the release name); the server validates the file again before anything is sent,
 * and nothing starts until the operator picks a client and confirms.
 */
export type ReleaseFileKind = "torrent" | "nzb";
export const RELEASE_FILE_MAX_BYTES = 2 * 1024 * 1024;

export function releaseFileKind(name: string): ReleaseFileKind | null {
  const lower = name.toLowerCase();
  if (lower.endsWith(".torrent")) return "torrent";
  if (lower.endsWith(".nzb")) return "nzb";
  return null;
}

/** The first dropped file Mediarr can take, or null (other drops are left alone). */
export function pickReleaseFile<T extends { name: string; size: number }>(files: readonly T[]): T | null {
  return files.find((file) => releaseFileKind(file.name) !== null && file.size > 0 && file.size <= RELEASE_FILE_MAX_BYTES) ?? null;
}

/** `info.name` from a bencoded torrent, or null when the bytes are not a readable torrent. */
export function torrentName(bytes: Uint8Array): string | null {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let pos = 0;
  const readString = (): string | null => {
    let colon = pos;
    while (colon < bytes.length && bytes[colon] !== 0x3a) colon++;
    const length = Number(decoder.decode(bytes.subarray(pos, colon)));
    if (!Number.isInteger(length) || length < 0 || colon + 1 + length > bytes.length) return null;
    const value = decoder.decode(bytes.subarray(colon + 1, colon + 1 + length));
    pos = colon + 1 + length;
    return value;
  };
  // Skips one value; returns false on malformed input. Depth bounded against hostile nesting.
  const skip = (depth: number): boolean => {
    if (depth > 32 || pos >= bytes.length) return false;
    const c = bytes[pos]!;
    if (c === 0x69) {
      const end = bytes.indexOf(0x65, pos);
      if (end < 0) return false;
      pos = end + 1;
      return true;
    }
    if (c === 0x6c || c === 0x64) {
      pos++;
      while (pos < bytes.length && bytes[pos] !== 0x65) if (!skip(depth + 1)) return false;
      pos++;
      return pos <= bytes.length;
    }
    return readString() !== null;
  };
  if (bytes[0] !== 0x64) return null;
  pos = 1;
  while (pos < bytes.length && bytes[pos] !== 0x65) {
    const key = readString();
    if (key === null) return null;
    if (key === "info" && bytes[pos] === 0x64) {
      pos++;
      while (pos < bytes.length && bytes[pos] !== 0x65) {
        const inner = readString();
        if (inner === null) return null;
        if (inner === "name") {
          const name = readString();
          return name ? name.slice(0, 300) : null;
        }
        if (!skip(0)) return null;
      }
      return null;
    }
    if (!skip(0)) return null;
  }
  return null;
}

/** The title an NZB names (head meta title), else the file name without extension. */
export function nzbTitle(text: string, fileName: string): string | null {
  if (!/<nzb[\s>]/i.test(text)) return null;
  const meta = /<meta\s+type=["']title["']\s*>([^<]{1,300})<\/meta>/i.exec(text)?.[1]?.trim();
  return meta || fileName.replace(/\.nzb$/i, "");
}

export interface DropClient {
  id: string;
  name: string;
  enabled: boolean;
  protocol: string | null;
}

/** Enabled clients that can take this kind of file. */
export function clientsForReleaseFile(clients: readonly DropClient[], kind: ReleaseFileKind): DropClient[] {
  const protocol = kind === "torrent" ? "torrent" : "usenet";
  return clients.filter((client) => client.enabled && client.protocol === protocol);
}

/** Base64 for the upload body, in chunks so a 2 MiB file does not overflow the call stack. */
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

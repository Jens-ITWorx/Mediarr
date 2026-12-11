import fsp from "node:fs/promises";
import path from "node:path";

/**
 * Pre-import suspicious-payload classification (M30 residual / W1.5 §30).
 *
 * This is a POLICY layer, deliberately separate from archive-shape safety (`archive-guard.ts`): that
 * one answers "can this archive be extracted safely?", this one answers "is what came out the kind of
 * thing we expected to import?". It is explicitly NOT antivirus — it does not detect malware, and it
 * makes no claim to. It detects payloads that are *unexpected for a media library*, which is a
 * different and far more tractable question.
 *
 * The strongest signal is disagreement between what a file CLAIMS to be (its extension) and what it
 * actually IS (its magic bytes). A `.mkv` whose first bytes are `MZ` is not a video that happens to
 * look odd — it is an executable wearing a video's name, and no media pipeline should carry it.
 */

export type PayloadClassification =
  | "EXPECTED_MEDIA"
  | "ALLOWED_SIDECAR"
  | "SUSPICIOUS"
  | "DENIED";

export interface PayloadVerdict {
  path: string;
  classification: PayloadClassification;
  /** operator-readable justification */
  reason: string;
  /** the concrete signals behind the verdict — never a bare score */
  evidence: string[];
  /** what the file claims by extension */
  declaredKind: "media" | "sidecar" | "archive" | "unknown";
  /** what the bytes say, when recognisable */
  detectedType: string | null;
}

const MEDIA_EXT = new Set([
  ".mkv", ".mp4", ".avi", ".m4v", ".ts", ".webm", ".wmv", ".mov", ".mpg", ".mpeg", ".iso",
  ".mp3", ".flac", ".m4a", ".m4b", ".opus", ".ogg", ".wav", ".aac",
  ".cbz", ".cbr", ".cb7", ".cbt", ".epub", ".pdf", ".azw3", ".mobi",
]);
const SIDECAR_EXT = new Set([
  ".srt", ".ass", ".ssa", ".sub", ".idx", ".sup", ".vtt",
  ".nfo", ".txt", ".jpg", ".jpeg", ".png", ".webp", ".cue", ".sfv", ".md5", ".xml", ".json",
]);
const ARCHIVE_EXT = new Set([".rar", ".zip", ".7z", ".tar", ".gz", ".bz2", ".xz"]);

/**
 * Extensions that execute (or instruct something else to execute) on a common desktop/NAS host. These
 * are never part of a legitimate media import, so their presence is a denial rather than a warning.
 */
const EXECUTABLE_EXT = new Set([
  ".exe", ".com", ".scr", ".pif", ".bat", ".cmd", ".ps1", ".psm1", ".vbs", ".vbe", ".js", ".jse",
  ".wsf", ".wsh", ".hta", ".msi", ".msp", ".cpl", ".jar", ".apk", ".app", ".dmg", ".deb", ".rpm",
  ".sh", ".bash", ".zsh", ".run", ".bin", ".elf", ".so", ".dll", ".sys", ".drv",
]);

/** Shortcut / link container formats — a classic way to point at something else entirely. */
const LINK_EXT = new Set([".lnk", ".url", ".desktop", ".webloc", ".inetloc"]);

export function hasExecutableOrLinkExtension(filename: string): boolean {
  const extension = path.extname(filename.trim()).toLowerCase();
  return EXECUTABLE_EXT.has(extension) || LINK_EXT.has(extension);
}

export interface PayloadPolicy {
  /** treat an unrecognised, non-media, non-sidecar file as SUSPICIOUS rather than ignorable */
  strictUnknown?: boolean;
  /** additional extensions the deployer accepts as sidecars */
  extraSidecarExtensions?: string[];
}

function declaredKindOf(ext: string): PayloadVerdict["declaredKind"] {
  if (MEDIA_EXT.has(ext)) return "media";
  if (SIDECAR_EXT.has(ext)) return "sidecar";
  if (ARCHIVE_EXT.has(ext)) return "archive";
  return "unknown";
}

/**
 * Identify a file from its leading bytes. Only formats where a false positive would be damaging are
 * claimed; everything else returns null rather than guessing.
 */
export function detectByMagic(bytes: Buffer): string | null {
  const b = bytes;
  if (b.length >= 2 && b[0] === 0x4d && b[1] === 0x5a) return "pe-executable"; // MZ
  if (b.length >= 4 && b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c && b[3] === 0x46)
    return "elf-executable";
  if (
    b.length >= 4 &&
    ((b[0] === 0xfe && b[1] === 0xed && b[2] === 0xfa) ||
      (b[0] === 0xcf && b[1] === 0xfa && b[2] === 0xed && b[3] === 0xfe))
  )
    return "mach-o-executable";
  if (b.length >= 2 && b[0] === 0x23 && b[1] === 0x21) return "script-shebang"; // #!
  if (
    b.length >= 8 &&
    b[0] === 0x4c && b[1] === 0x00 && b[2] === 0x00 && b[3] === 0x00 &&
    b[4] === 0x01 && b[5] === 0x14 && b[6] === 0x02
  )
    return "windows-shortcut"; // .lnk header
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3)
    return "matroska";
  if (b.length >= 12 && b.subarray(4, 8).toString("latin1") === "ftyp") return "iso-bmff"; // mp4/m4a/m4b
  if (b.length >= 3 && b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return "mp3-id3";
  if (b.length >= 4 && b.subarray(0, 4).toString("latin1") === "fLaC") return "flac";
  if (b.length >= 4 && b.subarray(0, 4).toString("latin1") === "OggS") return "ogg";
  if (b.length >= 4 && b.subarray(0, 4).toString("latin1") === "RIFF") return "riff"; // wav/avi
  if (b.length >= 2 && b[0] === 0x50 && b[1] === 0x4b) return "zip"; // also cbz/epub
  if (b.length >= 6 && b.subarray(0, 6).toString("latin1") === "Rar!\x1a\x07") return "rar";
  if (b.length >= 6 && b[0] === 0x37 && b[1] === 0x7a) return "7z";
  if (b.length >= 5 && b.subarray(0, 5).toString("latin1") === "%PDF-") return "pdf";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b.length >= 8 && b[0] === 0x89 && b.subarray(1, 4).toString("latin1") === "PNG") return "png";
  return null;
}

const EXECUTABLE_MAGIC = new Set([
  "pe-executable",
  "elf-executable",
  "mach-o-executable",
  "script-shebang",
  "windows-shortcut",
]);

/**
 * Magic types that are legitimately consistent with a SPECIFIC declared extension. A flat "any media
 * magic is fine" set would let a `.mkv` full of PDF bytes through, so the mapping is per-extension.
 * An extension absent from this map is one whose container we do not claim to recognise, and a
 * mismatch there is not evidence of anything.
 */
const EXPECTED_MAGIC: Record<string, ReadonlySet<string>> = {
  ".mkv": new Set(["matroska"]),
  ".webm": new Set(["matroska"]),
  ".mp4": new Set(["iso-bmff"]),
  ".m4v": new Set(["iso-bmff"]),
  ".m4a": new Set(["iso-bmff"]),
  ".m4b": new Set(["iso-bmff"]),
  ".mov": new Set(["iso-bmff"]),
  ".mp3": new Set(["mp3-id3"]),
  ".flac": new Set(["flac"]),
  ".ogg": new Set(["ogg"]),
  ".opus": new Set(["ogg"]),
  ".wav": new Set(["riff"]),
  ".avi": new Set(["riff"]),
  ".cbz": new Set(["zip"]),
  ".epub": new Set(["zip"]),
  ".cbr": new Set(["rar"]),
  ".cb7": new Set(["7z"]),
  ".pdf": new Set(["pdf"]),
};

/**
 * Classify one file. Reads only the first bytes — this runs over whole payloads, so it must stay
 * cheap and must never load a file into memory.
 */
export async function classifyPayload(
  filePath: string,
  policy: PayloadPolicy = {}
): Promise<PayloadVerdict> {
  const ext = path.extname(filePath).toLowerCase();
  const name = path.basename(filePath);
  const extraSidecars = new Set((policy.extraSidecarExtensions ?? []).map((e) => e.toLowerCase()));
  const declaredKind = extraSidecars.has(ext) ? "sidecar" : declaredKindOf(ext);
  const evidence: string[] = [`extension=${ext || "(none)"}`];

  let detectedType: string | null = null;
  const handle = await fsp.open(filePath, "r").catch(() => null);
  if (handle) {
    try {
      const buf = Buffer.alloc(16);
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      detectedType = detectByMagic(buf.subarray(0, bytesRead));
    } finally {
      await handle.close();
    }
  }
  if (detectedType) evidence.push(`magic=${detectedType}`);

  const verdict = (
    classification: PayloadClassification,
    reason: string
  ): PayloadVerdict => ({ path: filePath, classification, reason, evidence, declaredKind, detectedType });

  // 1. Executable BYTES are decisive regardless of what the name claims. A media extension here is
  //    the strongest possible signal of a disguised payload.
  if (detectedType && EXECUTABLE_MAGIC.has(detectedType)) {
    if (declaredKind === "media" || declaredKind === "sidecar") {
      evidence.push("extension/content mismatch");
      return verdict(
        "DENIED",
        `disguised executable: the file claims to be ${declaredKind} (${ext}) but its bytes are ${detectedType}`
      );
    }
    return verdict("DENIED", `executable payload (${detectedType}) is never imported into a library`);
  }

  // 2. Executable/link EXTENSIONS are denied even when the bytes are unrecognised.
  if (EXECUTABLE_EXT.has(ext)) {
    return verdict("DENIED", `executable file type (${ext}) is never imported into a library`);
  }
  if (LINK_EXT.has(ext)) {
    return verdict("DENIED", `shortcut/link file type (${ext}) is never imported into a library`);
  }

  // 3. A double extension that hides an executable behind a media-looking name.
  const inner = path.extname(name.slice(0, name.length - ext.length)).toLowerCase();
  if (inner && EXECUTABLE_EXT.has(inner)) {
    evidence.push(`double-extension=${inner}${ext}`);
    return verdict("DENIED", `double extension hides an executable type (${inner})`);
  }
  if (inner && MEDIA_EXT.has(inner) && declaredKind === "unknown") {
    evidence.push(`double-extension=${inner}${ext}`);
    return verdict("SUSPICIOUS", `media name carries an unexpected trailing extension (${ext})`);
  }

  // 4. Declared media whose bytes contradict it. Only checked for extensions whose container we
  //    actually claim to recognise — an unrecognised container is not evidence of anything.
  const expected = EXPECTED_MAGIC[ext];
  if (declaredKind === "media" && detectedType && expected && !expected.has(detectedType)) {
    evidence.push("extension/content mismatch");
    return verdict("SUSPICIOUS", `declared media (${ext}) does not match its content (${detectedType})`);
  }

  if (declaredKind === "media") return verdict("EXPECTED_MEDIA", "recognised media payload");
  if (declaredKind === "sidecar") return verdict("ALLOWED_SIDECAR", "recognised sidecar");
  if (declaredKind === "archive") {
    return verdict("SUSPICIOUS", "archive remaining after unpack — not a final media payload");
  }

  return policy.strictUnknown
    ? verdict("SUSPICIOUS", "unrecognised file type in an import payload")
    : verdict("ALLOWED_SIDECAR", "unrecognised but inert file kept alongside the media");
}

export interface PayloadScanResult {
  verdicts: PayloadVerdict[];
  denied: PayloadVerdict[];
  suspicious: PayloadVerdict[];
  /** true when nothing may be imported from this payload without operator review */
  failClosed: boolean;
}

/**
 * Classify a whole payload. A single DENIED file fails the payload closed: the pipeline must not
 * cherry-pick "the good files" out of a payload that also shipped an executable, because that is
 * exactly the outcome the attacker wanted.
 */
export async function scanPayload(
  filePaths: string[],
  policy: PayloadPolicy = {}
): Promise<PayloadScanResult> {
  const verdicts: PayloadVerdict[] = [];
  for (const filePath of filePaths) verdicts.push(await classifyPayload(filePath, policy));
  const denied = verdicts.filter((v) => v.classification === "DENIED");
  const suspicious = verdicts.filter((v) => v.classification === "SUSPICIOUS");
  return { verdicts, denied, suspicious, failClosed: denied.length > 0 };
}

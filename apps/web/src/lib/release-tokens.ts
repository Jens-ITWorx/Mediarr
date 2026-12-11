/**
 * VI001 — a parsed release name as readable tokens (resolution, source, codec, HDR, audio, language,
 * edition, revision, group and custom-format score), so the operator reads what a release is without
 * decoding an 80-character string. Purely presentational: the parse is the server's.
 */
export type ReleaseTokenKind =
  | "resolution"
  | "source"
  | "codec"
  | "hdr"
  | "audio"
  | "language"
  | "edition"
  | "revision"
  | "group"
  | "score";

export interface ReleaseToken {
  kind: ReleaseTokenKind;
  label: string;
}

export interface ParsedReleaseFacts {
  quality: { source: string; resolution: number | null };
  videoCodec: string | null;
  audioCodecs: string[];
  hdr: string[];
  languages: string[];
  releaseGroup: string | null;
  editions: string[];
  proper: boolean;
  repack: boolean;
  real: boolean;
  version: number | null;
}

const SOURCE_LABELS: Readonly<Record<string, string>> = {
  remux: "Remux",
  bluray: "Blu-ray",
  webdl: "WEB-DL",
  webrip: "WEBRip",
  hdtv: "HDTV",
  dvd: "DVD",
  sdtv: "SDTV",
  cam: "CAM",
  telesync: "TS",
};

export function releaseTokens(parsed: ParsedReleaseFacts, formatScore?: number): ReleaseToken[] {
  const out: ReleaseToken[] = [];
  const push = (kind: ReleaseTokenKind, label: string | null | undefined) => {
    const clean = label?.trim();
    if (clean && !out.some((token) => token.kind === kind && token.label === clean))
      out.push({ kind, label: clean });
  };
  if (parsed.quality.resolution) push("resolution", `${parsed.quality.resolution}p`);
  push("source", SOURCE_LABELS[parsed.quality.source.toLowerCase()]);
  push("codec", parsed.videoCodec);
  for (const hdr of parsed.hdr) push("hdr", hdr);
  for (const audio of parsed.audioCodecs) push("audio", audio);
  for (const language of parsed.languages) push("language", language.toUpperCase());
  for (const edition of parsed.editions) push("edition", edition);
  if (parsed.proper) push("revision", "PROPER");
  if (parsed.repack) push("revision", "REPACK");
  if (parsed.real) push("revision", "REAL");
  if (parsed.version && parsed.version > 1) push("revision", `v${parsed.version}`);
  if (parsed.releaseGroup) push("group", parsed.releaseGroup);
  if (formatScore !== undefined && Number.isFinite(formatScore))
    push("score", `CF ${formatScore >= 0 ? "+" : ""}${formatScore}`);
  return out;
}

/** VI005: how healthy a torrent swarm is, from its seeders. */
export function seederLevel(seeders: number | null | undefined): "few" | "enough" | "many" | null {
  if (typeof seeders !== "number" || !Number.isFinite(seeders) || seeders < 0) return null;
  if (seeders < 5) return "few";
  if (seeders < 50) return "enough";
  return "many";
}

/** VI004: a release's size as a share of the largest in the list (0..1), or null when unknown. */
export function relativeSize(sizeBytes: number | null | undefined, largest: number | null | undefined): number | null {
  if (typeof sizeBytes !== "number" || sizeBytes <= 0 || typeof largest !== "number" || largest <= 0) return null;
  return Math.min(1, sizeBytes / largest);
}

import { sql, type Db } from "@mediarr/database";
import { ownerOfFileAsset } from "./transcodeProblems.js";

/**
 * FE064: 4K files that show signs of being upscaled from a lower resolution, from the stored media
 * analysis only (no frame analysis). A genuine UHD release is usually 10-bit and has a high
 * bitrate; a 2160p file with a very low bitrate, especially in 8-bit SDR, is suspicious. These are
 * signs, not proof: the panel says so, and nothing is changed or deleted.
 */

export type UpscaleSignal = "low-bitrate" | "very-low-bitrate" | "8-bit-sdr";
export type UpscaleVerdict = "likely" | "possible" | "none" | "unknown";

/** Below this overall bitrate (bit/s) a 2160p file is low; below half of it, very low. */
const LOW_BITRATE: Record<"efficient" | "h264" | "other", number> = {
  efficient: 12_000_000, // HEVC / AV1 / VP9
  h264: 20_000_000,
  other: 15_000_000,
};

export function upscaleSignals(mediaInfo: string | null): { is4k: boolean; verdict: UpscaleVerdict; signals: UpscaleSignal[]; bitrate: number | null; codec: string | null } {
  type Analysed = { video?: { codec?: string | null; width?: number | null; height?: number | null; hdrFormats?: string[]; bitDepth?: number | null } | null; bitrate?: number | null };
  let info: Analysed | null = null;
  try {
    const parsed = mediaInfo ? (JSON.parse(mediaInfo) as unknown) : null;
    info = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Analysed) : null;
  } catch {
    info = null;
  }
  const video = info?.video ?? null;
  if (!video) return { is4k: false, verdict: "none", signals: [], bitrate: null, codec: null };
  const is4k = (video.width ?? 0) >= 3200 || (video.height ?? 0) >= 2000;
  const codec = video.codec ?? null;
  const bitrate = typeof info?.bitrate === "number" && Number.isFinite(info.bitrate) && info.bitrate > 0 ? info.bitrate : null;
  if (!is4k) return { is4k, verdict: "none", signals: [], bitrate, codec };
  const signals: UpscaleSignal[] = [];
  const family = /hevc|h265|x265|av1|vp9/i.test(codec ?? "") ? "efficient" : /avc|h264|x264/i.test(codec ?? "") ? "h264" : "other";
  if (bitrate !== null) {
    if (bitrate < LOW_BITRATE[family] / 2) signals.push("very-low-bitrate");
    else if (bitrate < LOW_BITRATE[family]) signals.push("low-bitrate");
  }
  const hdr = (video.hdrFormats ?? []).length > 0;
  if (!hdr && video.bitDepth === 8) signals.push("8-bit-sdr");
  if (bitrate === null && signals.length === 0 && video.bitDepth == null) return { is4k, verdict: "unknown", signals, bitrate, codec };
  const lowBitrate = signals.includes("low-bitrate") || signals.includes("very-low-bitrate");
  const verdict: UpscaleVerdict =
    signals.includes("very-low-bitrate") && signals.includes("8-bit-sdr")
      ? "likely"
      : lowBitrate || signals.includes("8-bit-sdr")
        ? signals.length >= 2 || signals.includes("very-low-bitrate")
          ? "likely"
          : "possible"
        : "none";
  return { is4k, verdict, signals, bitrate, codec };
}

export interface UpscaleSuspect {
  fileId: string;
  title: string | null;
  owner: { kind: "movie" | "series"; id: string } | null;
  verdict: "likely" | "possible";
  signals: UpscaleSignal[];
  bitrate: number | null;
  codec: string | null;
  sizeBytes: number;
}

const PAGE = 500;
const SCAN_LIMIT = 50_000;

export async function upscaleSuspects(db: Db, adult: boolean): Promise<{ version: 1; scanned: number; uhdFiles: number; unknown: number; suspects: UpscaleSuspect[] }> {
  const visible = adult
    ? sql<boolean>`fa.missing_since is null`
    : sql<boolean>`fa.missing_since is null and not exists (select 1 from adult_scenes hs where hs.file_asset_id = fa.id)`;
  let after = "";
  let scanned = 0;
  let uhdFiles = 0;
  let unknown = 0;
  const found: Omit<UpscaleSuspect, "title" | "owner">[] = [];
  for (;;) {
    const files = await db
      .selectFrom("file_assets as fa")
      .select(["fa.id", "fa.size_bytes", "fa.media_info"])
      .where(visible)
      .where("fa.media_info", "is not", null)
      .where("fa.id", ">", after)
      .orderBy("fa.id")
      .limit(PAGE)
      .execute();
    if (files.length === 0 || scanned >= SCAN_LIMIT) break;
    after = files[files.length - 1]!.id;
    for (const file of files) {
      scanned++;
      const result = upscaleSignals(file.media_info);
      if (!result.is4k) continue;
      if (result.verdict === "unknown") {
        unknown++;
        continue;
      }
      uhdFiles++;
      if (result.verdict === "likely" || result.verdict === "possible")
        found.push({ fileId: file.id, verdict: result.verdict, signals: result.signals, bitrate: result.bitrate, codec: result.codec, sizeBytes: Number(file.size_bytes) || 0 });
    }
  }
  found.sort((a, b) => (a.verdict === b.verdict ? b.sizeBytes - a.sizeBytes : a.verdict === "likely" ? -1 : 1));
  const suspects: UpscaleSuspect[] = [];
  for (const entry of found.slice(0, 100)) {
    const owner = await ownerOfFileAsset(db, entry.fileId);
    // a file outside the movie and series libraries is not listed (no title to show or act on)
    if (!owner) continue;
    const title =
      owner.kind === "movie"
        ? (await db.selectFrom("movies").select("title").where("identity_id", "=", owner.id).executeTakeFirst())?.title ?? null
        : (await db.selectFrom("series").select("title").where("identity_id", "=", owner.id).executeTakeFirst())?.title ?? null;
    suspects.push({ ...entry, title, owner });
  }
  return { version: 1, scanned, uhdFiles, unknown, suspects };
}

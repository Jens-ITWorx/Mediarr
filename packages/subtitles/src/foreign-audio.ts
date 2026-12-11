/**
 * FE021 — the subtitle profile follows the title's audio language (opt-in, default off).
 *
 * When `subtitles.foreignAudioProfile` names a language profile, a file whose recorded audio
 * tracks are ALL known and none of them is Dutch or English uses that profile (typically one
 * requiring Dutch subtitles) instead of the domain default / first profile. An explicit slot
 * profile always wins. Unknown or missing audio evidence never triggers the rule.
 */
export const FOREIGN_AUDIO_SETTING = "subtitles.foreignAudioProfile";

const HOME: Record<string, "nl" | "en"> = { nl: "nl", nld: "nl", dut: "nl", vls: "nl", en: "en", eng: "en" };
const UNKNOWN = new Set(["", "und", "unknown", "zxx", "mis", "mul"]);

/** Pure: true only when every audio track language is known and none is Dutch/English. */
export function foreignAudioOnly(languages: readonly (string | null | undefined)[]): boolean {
  if (languages.length === 0) return false;
  for (const raw of languages) {
    if (typeof raw !== "string") return false;
    const base = raw.trim().toLowerCase().replaceAll("_", "-").split("-")[0] ?? "";
    if (UNKNOWN.has(base) || !/^[a-z]{2,3}$/.test(base)) return false;
    if (HOME[base]) return false;
  }
  return true;
}

/** Audio track languages recorded in a file's media_info JSON; null when not analysed/unreadable. */
export function recordedAudioLanguages(mediaInfo: string | null | undefined): (string | null)[] | null {
  if (!mediaInfo || mediaInfo.length > 262_144) return null;
  try {
    const info = JSON.parse(mediaInfo) as { audio?: unknown };
    if (!Array.isArray(info.audio) || info.audio.length > 64) return null;
    return info.audio.map((stream: unknown) =>
      stream && typeof stream === "object" && typeof (stream as { language?: unknown }).language === "string"
        ? ((stream as { language: string }).language)
        : null
    );
  } catch {
    return null;
  }
}

/**
 * Audio and subtitle languages across a title's present files (VI027), for the chips under the
 * detail title: "Audio EN 5.1", "Subtitles NL, EN". Read from the probe data the files already carry.
 */
export interface LanguageSummary {
  audio: { language: string; layout: string | null }[];
  subtitles: string[];
}

const ISO_639_2: Record<string, string> = {
  eng: "EN",
  dut: "NL",
  nld: "NL",
  fre: "FR",
  fra: "FR",
  ger: "DE",
  deu: "DE",
  spa: "ES",
  ita: "IT",
  jpn: "JA",
  kor: "KO",
  chi: "ZH",
  zho: "ZH",
  por: "PT",
  swe: "SV",
  dan: "DA",
  nor: "NO",
  fin: "FI",
  pol: "PL",
  rus: "RU",
  tur: "TR",
  ara: "AR",
  hin: "HI",
};

export function languageCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const raw = value.trim().toLowerCase();
  if (!raw || raw === "und" || raw === "unknown" || raw === "zxx") return null;
  const base = raw.split(/[-_]/, 1)[0]!;
  if (ISO_639_2[base]) return ISO_639_2[base]!;
  if (/^[a-z]{2}$/.test(base)) return base.toUpperCase();
  return null;
}

function channelLayout(channels: unknown): string | null {
  const n = typeof channels === "number" ? channels : typeof channels === "string" ? Number(channels) : NaN;
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n === 1) return "1.0";
  if (n === 2) return "2.0";
  if (n >= 3) return `${n - 1}.1`;
  return null;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

export function summarizeFileLanguages(
  files: readonly { media_info?: string | null; missing_since?: string | null }[]
): LanguageSummary {
  const audio = new Map<string, string | null>();
  const subtitles = new Set<string>();
  for (const file of files) {
    if (file.missing_since) continue;
    let info: Record<string, unknown> = {};
    try {
      info = record(JSON.parse(file.media_info ?? "null"));
    } catch {
      continue;
    }
    for (const track of Array.isArray(info.audio) ? info.audio.map(record) : []) {
      const code = languageCode(track.language);
      if (!code) continue;
      const layout = channelLayout(track.channels);
      const known = audio.get(code);
      if (!audio.has(code) || (layout && (!known || Number(layout) > Number(known)))) audio.set(code, layout);
    }
    for (const track of Array.isArray(info.subtitles) ? info.subtitles.map(record) : []) {
      const code = languageCode(track.language);
      if (code) subtitles.add(code);
    }
  }
  return {
    audio: [...audio].map(([language, layout]) => ({ language, layout })),
    subtitles: [...subtitles],
  };
}

/**
 * AU-E03: a track language as a word in the interface language ("eng", "en" → "Engels"), so a
 * file's subtitle list reads "Engels, Frans" instead of "eng, eng, fr, fre". Unknown or unreadable
 * codes keep their upper-case code.
 */
export function languageName(value: unknown, uiLocale: string): string | null {
  const code = languageCode(value);
  if (!code) return null;
  try {
    const name = new Intl.DisplayNames([uiLocale], { type: "language" }).of(code.toLowerCase());
    if (name && name.toLowerCase() !== code.toLowerCase()) return name.charAt(0).toUpperCase() + name.slice(1);
  } catch {
    // An engine without DisplayNames keeps the code.
  }
  return code;
}

/**
 * AU-E03: the subtitle tracks of one file as distinct languages, forced and SDH tracks marked once,
 * in first-seen order. Tracks with no readable language count as one "unknown" entry.
 */
export function subtitleTrackSummary(
  tracks: readonly Record<string, unknown>[],
  uiLocale: string
): { label: string; forced: boolean; hearingImpaired: boolean }[] {
  const seen = new Map<string, { label: string; forced: boolean; hearingImpaired: boolean }>();
  for (const track of tracks) {
    const label = languageName(track.language, uiLocale);
    if (!label) continue;
    const forced = track.forced === true;
    const hearingImpaired = track.hearingImpaired === true || track.sdh === true;
    const key = `${label}|${forced}|${hearingImpaired}`;
    if (!seen.has(key)) seen.set(key, { label, forced, hearingImpaired });
  }
  return [...seen.values()];
}

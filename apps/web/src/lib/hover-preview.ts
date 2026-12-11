import { localizedOverview } from "./localized-overview.js";

/**
 * FS012 — after a short hover on a poster, a small card with the summary, genres and the active
 * file. Built only from the title's own detail response; a missing value is simply left out.
 */
export const HOVER_PREVIEW_DELAY_MS = 600;
const SUMMARY_LIMIT = 280;

export interface HoverPreviewSource {
  overview?: string | null;
  overviewNl?: string | null;
  facts?: { genres?: string[] | null } | null;
  editions?: Array<{
    isDefault: boolean;
    files: Array<{ import_quality?: string | null; size_bytes?: number | null; missing_since?: string | null }>;
  }>;
}

export interface HoverPreview {
  summary: string | null;
  genres: string[];
  file: { quality: string | null; sizeBytes: number | null } | null;
}

export function hoverPreview(source: HoverPreviewSource, locale: string): HoverPreview {
  const text = localizedOverview(locale, source.overview, source.overviewNl).text?.trim() ?? null;
  const summary = text && text.length > SUMMARY_LIMIT ? `${text.slice(0, SUMMARY_LIMIT - 1).trimEnd()}…` : text || null;
  const genres = (source.facts?.genres ?? []).filter((genre) => typeof genre === "string" && genre.trim()).slice(0, 4);
  const editions = [...(source.editions ?? [])].sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
  let file: HoverPreview["file"] = null;
  for (const edition of editions) {
    const present = edition.files.find((candidate) => !candidate.missing_since);
    if (present) {
      file = {
        quality: present.import_quality?.trim() ? present.import_quality.trim() : null,
        sizeBytes: typeof present.size_bytes === "number" && present.size_bytes > 0 ? present.size_bytes : null,
      };
      break;
    }
  }
  return { summary, genres, file };
}

/** True when the preview has anything worth showing. */
export function hoverPreviewHasContent(preview: HoverPreview): boolean {
  return Boolean(preview.summary || preview.genres.length || preview.file);
}

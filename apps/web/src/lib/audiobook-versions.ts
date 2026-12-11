import { t } from "../i18n/messages.js";

/** OM051: one edition of the work, as the detail payload sends it. */
export interface AudiobookVersionView {
  identityId: string;
  subtitle: string | null;
  narrators: string[];
  durationSeconds: number | null;
  abridged: boolean | null;
  year: number | null;
  language: string | null;
  monitored: boolean;
}

export function readAudiobookVersions(value: unknown): AudiobookVersionView[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is AudiobookVersionView =>
      Boolean(item) && typeof item === "object" && typeof (item as AudiobookVersionView).identityId === "string" &&
      Array.isArray((item as AudiobookVersionView).narrators)
  );
}

/** "11 h 42 min"; unknown says so. */
export function versionDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return t("audiobookVersions.unknown");
  const minutes = Math.round(seconds / 60);
  return t("audiobookVersions.duration", { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
}

export function versionAbridged(abridged: boolean | null): string {
  return abridged === null ? t("audiobookVersions.unknown") : abridged ? t("audiobookVersions.abridged") : t("audiobookVersions.unabridged");
}

export function versionNarrators(narrators: readonly string[]): string {
  return narrators.length ? narrators.join(", ") : t("audiobookVersions.noNarrator");
}

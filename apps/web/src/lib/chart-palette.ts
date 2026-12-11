import type { MessageKey } from "../i18n/messages.js";

/**
 * VI098: one fixed categorical palette for every chart. A media type keeps its colour on every
 * chart (calendar, storage, analytics), labels come from the interface catalog, and gold never
 * appears: gold means "you / the primary action". Unknown categories share one quiet grey; a chart
 * always carries its labels as text, so colour is never the only cue.
 */
export const CHART_DOMAINS = [
  "movie",
  "series",
  "music",
  "book",
  "audiobook",
  "comic",
  "podcast",
  "game",
  "creator",
] as const;
export type ChartDomain = (typeof CHART_DOMAINS)[number];

const DOMAIN_ALIASES: Record<string, ChartDomain> = {
  episode: "series",
  season: "series",
  artist: "music",
  album: "music",
  track: "music",
  "creator-media": "creator",
};

/** Tailwind classes, written out in full so the build keeps them. */
const BG: Record<ChartDomain | "other", string> = {
  movie: "bg-domain-movie",
  series: "bg-domain-episode",
  music: "bg-chart-music",
  book: "bg-chart-book",
  audiobook: "bg-domain-audiobook",
  comic: "bg-domain-comic",
  podcast: "bg-domain-podcast",
  game: "bg-chart-game",
  creator: "bg-chart-creator",
  other: "bg-chart-other",
};

const LABEL: Record<ChartDomain, MessageKey> = {
  movie: "wanted.domain.movie",
  series: "wanted.domain.series",
  music: "wanted.domain.music",
  book: "wanted.domain.book",
  audiobook: "wanted.domain.audiobook",
  comic: "wanted.domain.comic",
  podcast: "wanted.domain.podcast",
  game: "wanted.domain.game",
  creator: "wanted.domain.creator",
};

export function chartDomain(value: string | null | undefined): ChartDomain | null {
  if (!value) return null;
  const key = value.toLowerCase();
  if ((CHART_DOMAINS as readonly string[]).includes(key)) return key as ChartDomain;
  return DOMAIN_ALIASES[key] ?? null;
}

export function chartColorClass(value: string | null | undefined): string {
  const domain = chartDomain(value);
  return BG[domain ?? "other"];
}

/** The catalog key of a media type's chart label, or null for a category the palette does not know. */
export function chartLabelKey(value: string | null | undefined): MessageKey | null {
  const domain = chartDomain(value);
  return domain ? LABEL[domain] : null;
}

/** Every token the palette uses, for the gate that keeps gold out of charts. */
export const CHART_TOKENS = [...new Set(Object.values(BG).map((cls) => cls.replace(/^bg-/, "")))];

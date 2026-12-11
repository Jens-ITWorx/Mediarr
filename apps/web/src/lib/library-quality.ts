/**
 * SN009: the Start quality card. Per video kind it names the share below cutoff, without Dutch
 * subtitles and without artwork, each a link to the list that shows them. Nothing is guessed: a
 * share is only drawn when there is a denominator, and a capped count says "or more".
 */
export interface QualityKindSummary {
  kind: "movie" | "series";
  withFile: number;
  belowCutoff: number;
  belowCutoffCapped: boolean;
  withoutDutchSubtitles: number;
  withoutArtwork: number;
  titles: number;
}

export interface QualityMeasure {
  key: "cutoff" | "dutch" | "artwork";
  count: number;
  of: number;
  capped: boolean;
  /** whole percent, null without a denominator */
  percent: number | null;
  href: string;
}

export function sharePercent(count: number, of: number): number | null {
  if (!Number.isFinite(count) || !Number.isFinite(of) || of <= 0) return null;
  return Math.min(100, Math.round((count / of) * 100));
}

export function qualityMeasures(kind: QualityKindSummary): QualityMeasure[] {
  const library = kind.kind === "movie" ? "/movies" : "/series";
  return [
    {
      key: "cutoff",
      count: kind.belowCutoff,
      of: kind.withFile,
      capped: kind.belowCutoffCapped,
      percent: sharePercent(kind.belowCutoff, kind.withFile),
      href: `/wanted?state=cutoff&domain=${kind.kind}`,
    },
    {
      key: "dutch",
      count: kind.withoutDutchSubtitles,
      of: kind.withFile,
      capped: false,
      percent: sharePercent(kind.withoutDutchSubtitles, kind.withFile),
      href: "/subtitles",
    },
    {
      key: "artwork",
      count: kind.withoutArtwork,
      of: kind.titles,
      capped: false,
      percent: sharePercent(kind.withoutArtwork, kind.titles),
      href: `${library}?filter=noartwork`,
    },
  ];
}

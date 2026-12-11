import { t } from "../i18n/messages.js";

/**
 * OM007 — the facts that tell same-named MusicBrainz artists apart: what kind of artist, where
 * from and when active, next to MusicBrainz's own disambiguation text.
 */
export interface ArtistHitLike {
  disambiguation: string | null;
  type: string | null;
  country: string | null;
  begin: string | null;
  end: string | null;
  ended: boolean;
}

const TYPE_KEYS = {
  person: "artistHit.type.person",
  group: "artistHit.type.group",
  orchestra: "artistHit.type.orchestra",
  choir: "artistHit.type.choir",
  character: "artistHit.type.character",
} as const;

function year(value: string | null): string | null {
  const match = value ? /^(\d{4})/.exec(value) : null;
  return match ? match[1]! : null;
}

export function artistActiveYears(hit: ArtistHitLike): string | null {
  const from = year(hit.begin);
  const to = year(hit.end);
  if (from && to) return from === to ? from : `${from}–${to}`;
  if (from) return hit.ended ? t("artistHit.endedSince", { year: from }) : t("artistHit.activeSince", { year: from });
  if (to) return t("artistHit.until", { year: to });
  return null;
}

export function artistTypeLabel(type: string | null): string | null {
  if (!type) return null;
  const key = TYPE_KEYS[type.toLowerCase() as keyof typeof TYPE_KEYS];
  return key ? t(key) : type;
}

/** Kind · country · years, without the disambiguation (shown on its own line). */
export function artistHitFacts(hit: ArtistHitLike): string {
  return [artistTypeLabel(hit.type), hit.country, artistActiveYears(hit)].filter(Boolean).join(" · ");
}

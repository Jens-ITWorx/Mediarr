/** Creator views only accept the authenticated identity route returned by Mediarr. */
export function creatorArtworkUrl(value: string | null | undefined, identity: string, kind: "poster" | "backdrop" = "poster"): string | null {
  const expected = `/api/v1/artwork/${kind}/${encodeURIComponent(identity)}`;
  return value === expected ? expected : null;
}

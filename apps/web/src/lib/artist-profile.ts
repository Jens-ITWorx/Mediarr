import { t } from "../i18n/messages.js";

/** OM019/OM020: the artist facts the server read from MusicBrainz. */
export interface ArtistRelation {
  mbid: string;
  name: string;
  begin: string | null;
  end: string | null;
  ended: boolean;
}
export interface ArtistProfile {
  type: string | null;
  country: string | null;
  area: string | null;
  disambiguation: string | null;
  begin: string | null;
  end: string | null;
  ended: boolean;
  tags: string[];
  members: ArtistRelation[];
  memberOf: ArtistRelation[];
}
export interface ArtistProfileResponse {
  state: "linked" | "unlinked";
  profile: ArtistProfile | null;
  inLibrary: { artistId: string; name: string; relation: "member" | "band"; posterUrl: string | null }[];
}

const year = (value: string | null) => (value && /^\d{4}/.test(value) ? value.slice(0, 4) : null);

/** "Active 1965–2014", "Active since 1990" or null when MusicBrainz records no start. */
export function activeYearsLine(profile: Pick<ArtistProfile, "begin" | "end" | "ended" | "type">): string | null {
  const from = year(profile.begin);
  const to = year(profile.end);
  if (!from) return to ? t("artistProfile.until", { to }) : null;
  if (to) return t("artistProfile.activeRange", { from, to });
  if (profile.ended) return t("artistProfile.activeEnded", { from });
  return t("artistProfile.activeSince", { from });
}

/** Current members first, then former members, each with their years when known. */
export function sortedMembers(members: readonly ArtistRelation[]): ArtistRelation[] {
  const current = members.filter((m) => !m.ended && !m.end);
  const former = members.filter((m) => m.ended || m.end);
  return [...current, ...former];
}

export function memberLabel(member: ArtistRelation): string {
  const from = year(member.begin);
  const to = year(member.end);
  if (from && to) return `${member.name} (${from}–${to})`;
  if (from) return `${member.name} (${t("artistProfile.memberSince", { from })})`;
  if (member.ended || to) return `${member.name} (${t("artistProfile.formerMember")})`;
  return member.name;
}

/** The short summary line: type, origin and active years, from what MusicBrainz recorded. */
export function profileSummary(profile: ArtistProfile): string {
  return [profile.type, profile.area ?? profile.country, activeYearsLine(profile), profile.disambiguation]
    .filter(Boolean)
    .join(" · ");
}

import { z } from "zod";
import { isPartialCalendarDate } from "@mediarr/contracts";
const uuid = z.uuid(),
  hash = z.string().regex(/^[a-f0-9]{64}$/),
  count = z.number().int().nonnegative().safe();
export const listeningPeriodSchema = z.enum(["1month", "3month", "6month", "12month"]);
export type ListeningPeriod = z.infer<typeof listeningPeriodSchema>;
const recommendation = z.object({
  releaseGroupMbid: uuid,
  title: z.string().min(1).max(1024),
  year: z.number().int().min(0).max(9999).nullable(),
  firstReleaseDate: z.string().refine(isPartialCalendarDate).nullable(),
});
const artist = z.object({
  artistMbid: uuid.nullable(),
  artistId: uuid.nullable(),
  name: z.string().min(1).max(1024),
  playCount: count,
  status: z.enum(["ready", "unresolved"]),
  reasonCode: z.string().min(1).max(200).nullable(),
  incomplete: z.boolean(),
  recommendations: z.array(recommendation).max(3),
});
const preview = z.object({
  integrationId: uuid,
  period: listeningPeriodSchema,
  observedAt: z.iso.datetime(),
  incomplete: z.boolean(),
  inspectedArtists: count.max(3),
  artists: z.array(artist).max(10),
});
export type ListeningGapPreview = z.infer<typeof preview>;
export type ListeningGapChoice = {
  artistMbid: string;
  artistName: string;
  releaseGroupMbid: string;
};
export function readListeningGapPreview(
  input: unknown,
  integrationId: string,
  period: ListeningPeriod,
  limit: number
) {
  const p = preview.safeParse(input);
  if (!p.success) return null;
  const v = p.data;
  if (
    v.integrationId !== integrationId ||
    v.period !== period ||
    v.artists.length > limit ||
    v.inspectedArtists > v.artists.length ||
    v.artists.filter((row) => row.status === "ready").length > v.inspectedArtists
  )
    return null;
  const ids = v.artists.flatMap((row) => (row.artistMbid ? [row.artistMbid.toLowerCase()] : []));
  if (new Set(ids).size !== ids.length) return null;
  if (
    v.artists.some(
      (row) =>
        ((row.status === "unresolved" || row.playCount === 0) && row.recommendations.length > 0) ||
        (row.status === "ready" && (!row.artistMbid || row.reasonCode !== null)) ||
        new Set(row.recommendations.map((item) => item.releaseGroupMbid)).size !==
          row.recommendations.length
    )
  )
    return null;
  return v;
}
const choice = z.object({
  id: uuid,
  kind: z.literal("lastfm"),
  name: z.string().min(1).max(512),
  enabled: z.boolean(),
  revision: hash,
});
export type ListeningConnection = z.infer<typeof choice>;
export function readListeningConnections(input: unknown) {
  const p = z.object({ integrations: z.array(z.unknown()).max(10000) }).safeParse(input);
  if (!p.success) return null;
  const rows = p.data.integrations.filter(
    (row) => !!row && typeof row === "object" && "kind" in row && row.kind === "lastfm"
  );
  const parsed = z.array(choice).max(100).safeParse(rows);
  return parsed.success && new Set(parsed.data.map((row) => row.id)).size === parsed.data.length
    ? parsed.data.filter((row) => row.enabled)
    : null;
}
export type LastFmRow = {
  id: string;
  kind: string;
  name: string;
  enabled: boolean;
  settings: Record<string, unknown>;
  revision?: string;
};
export type LastFmDraft = { name: string; username: string; apiKey: string; enabled: boolean };
export function lastFmDraft(row?: LastFmRow): LastFmDraft | null {
  if (!row) return { name: "Last.fm", username: "", apiKey: "", enabled: true };
  if (
    row.kind !== "lastfm" ||
    !uuid.safeParse(row.id).success ||
    !hash.safeParse(row.revision).success ||
    typeof row.settings.username !== "string"
  )
    return null;
  return { name: row.name, username: row.settings.username, apiKey: "", enabled: row.enabled };
}
export function buildLastFmConfiguration(
  draft: LastFmDraft,
  revision: string | null,
  credentialPresent: boolean
) {
  const name = draft.name.trim(),
    username = draft.username.trim(),
    apiKey = draft.apiKey.trim();
  if (
    !name ||
    name.length > 80 ||
    /[\u0000-\u001f\u007f]/.test(name) ||
    !/^[a-z0-9_-]{1,64}$/i.test(username) ||
    (apiKey && !/^[a-f0-9]{32}$/i.test(apiKey)) ||
    (!apiKey && (revision === null || !credentialPresent)) ||
    (revision !== null && !hash.safeParse(revision).success)
  )
    return null;
  return {
    name,
    enabled: draft.enabled,
    settings: { username, ...(apiKey ? { apiKey } : {}) },
    ...(revision !== null ? { expectedRevision: revision } : {}),
  };
}
export type LastFmConfigurationPayload = NonNullable<ReturnType<typeof buildLastFmConfiguration>>;

/** A recommendation preselects only its exact still-missing group; it never selects the whole page. */
export function preselectListeningRecommendation(
  selected: ReadonlySet<string>,
  groups: readonly { mbid: string; inLibrary: boolean }[],
  recommendation: ListeningGapChoice,
  artistMbid: string
): Set<string> {
  const next = new Set(selected);
  if (
    artistMbid === recommendation.artistMbid &&
    groups.some((group) => group.mbid === recommendation.releaseGroupMbid && !group.inLibrary)
  )
    next.add(recommendation.releaseGroupMbid);
  return next;
}

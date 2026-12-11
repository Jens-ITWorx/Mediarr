import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { memberLabel, profileSummary, sortedMembers, type ArtistProfileResponse } from "../lib/artist-profile.js";
import { t } from "../i18n/messages.js";
import { Button, PosterThumb } from "./ui/index.js";

const SHORT_MEMBERS = 4;

/**
 * OM019 + OM020: short artist facts (type, origin, active years, members) and the related artists
 * already in the library. Read on request, so opening an artist page does not call MusicBrainz.
 */
export function ArtistProfilePanel({ artistId, artistName }: { artistId: string; artistName: string }) {
  const [requested, setRequested] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const profile = useQuery({
    queryKey: ["music", "artist-profile", artistId],
    queryFn: ({ signal }) => api<ArtistProfileResponse>(`/music/artists/${encodeURIComponent(artistId)}/profile`, { signal }),
    enabled: requested,
    staleTime: 10 * 60_000,
    retry: false,
  });
  const data = profile.data;
  const members = data?.profile ? sortedMembers(data.profile.members) : [];
  const shownMembers = expanded ? members : members.slice(0, SHORT_MEMBERS);
  const hasMore = members.length > SHORT_MEMBERS || (data?.profile?.memberOf.length ?? 0) > 0 || (data?.profile?.tags.length ?? 0) > 0;
  return (
    <section aria-labelledby={`artist-profile-${artistId}`} className="mt-5 grid gap-2 rounded-panel border border-rule p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={`artist-profile-${artistId}`} className="text-title font-semibold">
          {t("artistProfile.title", { name: artistName })}
        </h2>
        {!data && (
          <Button variant="secondary" disabled={profile.isFetching} onClick={() => setRequested(true)}>
            {profile.isFetching ? t("artistProfile.loading") : t("artistProfile.load")}
          </Button>
        )}
      </div>
      <p className="text-meta text-ink-3">{t("artistProfile.hint")}</p>
      {profile.isError && (
        <p role="alert" className="text-meta text-danger">
          {t("artistProfile.failed", { message: profile.error instanceof Error ? profile.error.message : String(profile.error) })}
        </p>
      )}
      {data?.state === "unlinked" && <p role="status" className="text-ui text-ink-2">{t("artistProfile.unlinked")}</p>}
      {data?.profile && (
        <div className="grid gap-1 text-ui text-ink-2">
          <p>{profileSummary(data.profile) || t("artistProfile.noFacts")}</p>
          {shownMembers.length > 0 && (
            <p>{t("artistProfile.members", { names: shownMembers.map(memberLabel).join(", ") })}</p>
          )}
          {expanded && data.profile.memberOf.length > 0 && (
            <p>{t("artistProfile.memberOf", { names: data.profile.memberOf.map(memberLabel).join(", ") })}</p>
          )}
          {expanded && data.profile.tags.length > 0 && (
            <p className="text-meta text-ink-3">{t("artistProfile.tags", { tags: data.profile.tags.join(", ") })}</p>
          )}
          {hasMore && (
            <div>
              <Button variant="ghost" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
                {expanded ? t("artistProfile.less") : t("artistProfile.more")}
              </Button>
            </div>
          )}
        </div>
      )}
      {data?.state === "linked" && (
        <div className="grid gap-2 border-t border-rule pt-2">
          <h3 className="text-ui font-semibold">{t("artistProfile.alsoInLibrary")}</h3>
          {data.inLibrary.length === 0 ? (
            <p className="text-meta text-ink-3">{t("artistProfile.noneInLibrary")}</p>
          ) : (
            <ul className="flex flex-wrap gap-2">
              {data.inLibrary.map((related) => (
                <li key={related.artistId}>
                  <Link
                    to="/music/artists/$id"
                    params={{ id: related.artistId }}
                    className="flex min-h-11 items-center gap-2 rounded-control border border-rule px-2 py-1 text-ui hover:bg-interactive md:min-h-8"
                  >
                    <PosterThumb posterUrl={related.posterUrl} resourceRef={`artist:${related.artistId}`} />
                    <span>
                      {related.name}
                      <span className="block text-meta text-ink-3">
                        {t(related.relation === "member" ? "artistProfile.relationMember" : "artistProfile.relationBand")}
                      </span>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

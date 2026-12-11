import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import { MusicAlbumDuplicateCompare } from "./MusicAlbumDuplicateCompare.js";

interface RecordingDuplicates {
  truncated: boolean;
  groups: {
    recordingId: string;
    title: string;
    artistName: string;
    kind: "single-on-album" | "compilation" | "other";
    releases: {
      albumId: string;
      artistId: string;
      albumTitle: string;
      albumType: string;
      releaseYear: number | null;
      disc: number;
      track: number;
      files: number;
    }[];
  }[];
}

const KIND_LABEL = {
  get "single-on-album"() { return t("musicRecordingDuplicates.singleEpRepeatsAnAlbum"); },
  get compilation() { return t("musicRecordingDuplicates.compilationRepeat"); },
  get other() { return t("musicRecordingDuplicates.sameRecordingOnSeveralReleases"); },
} as const;

/**
 * Recording-level duplicates (TODO 344): the same MusicBrainz recording held on several releases.
 * Review only: removing a copy is a deliberate per-release choice, never automatic. Loads on open.
 */
export function MusicRecordingDuplicates() {
  const [open, setOpen] = useState(false);
  const query = useQuery({
    queryKey: ["music-recording-duplicates"],
    queryFn: () => api<RecordingDuplicates>("/music/recording-duplicates"),
    enabled: open,
  });
  return (
    <details
      className="rounded-panel border border-rule p-3 text-sm"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-semibold">{t("musicRecordingDuplicates.sameRecordingOnSeveralReleases")}</summary>
      <div className="mt-2 grid gap-2">
        <p className="text-meta text-ink-3">{t("musicRecordingDuplicates.tracksWhoseMusicbrainzRecordingIs")}</p>
        {query.isPending && open && <p role="status">{t("musicRecordingDuplicates.loading")}</p>}
        {query.error && (
          <p role="alert">{t("musicRecordingDuplicates.couldNotLoadRecordingDuplicates", { message: query.error.message })}</p>
        )}
        {query.data && query.data.groups.length === 0 && (
          <p role="status">{t("musicRecordingDuplicates.noRecordingIsHeldOn")}</p>
        )}
        {query.data?.truncated && (
          <p role="status">{t("musicRecordingDuplicates.showingTheFirst200Recordings")}</p>
        )}
        {query.data && query.data.groups.length > 0 && (
          // OM006: the same evidence per album pair, comparable side by side
          <MusicAlbumDuplicateCompare groups={query.data.groups} />
        )}
        {query.data && query.data.groups.length > 0 && (
          <ul className="grid gap-2">
            {query.data.groups.map((group) => (
              <li key={group.recordingId} className="min-w-0 rounded-control border border-rule p-2">
                <p className="break-words font-medium">
                  {group.artistName} — {group.title}
                </p>
                <p className="text-meta text-ink-3">{KIND_LABEL[group.kind]}</p>
                <ul className="mt-1 grid gap-0.5 text-meta">
                  {group.releases.map((release) => (
                    <li key={release.albumId} className="break-words">
                      <Link
                        to="/music/artists/$id"
                        params={{ id: release.artistId }}
                        className="underline"
                      >
                        {release.albumTitle}
                      </Link>{" "}
                      <span className="text-ink-3">{t("musicRecordingDuplicates.discTrack", { albumType: release.albumType, value: release.releaseYear ? `, ${release.releaseYear}` : "", disc: release.disc, track: release.track, value2: release.files > 1 ? t("residual.value0_files_d67787", { value0: release.files }) : "" })}
                      </span>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </div>
    </details>
  );
}

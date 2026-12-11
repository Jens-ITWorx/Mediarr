import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { chapterClock, type FeedExtrasResponse } from "../lib/feed-extras.js";
import { t } from "../i18n/messages.js";

/**
 * OM088: chapters and a transcript the feed publishes for an episode, under the show notes. Each
 * is read only when its fold is opened; an unreachable or unreadable file says so.
 */
export function EpisodeFeedExtras({
  showId,
  episodeId,
  hasChapters,
  hasTranscript,
}: {
  showId: string;
  episodeId: string;
  hasChapters: boolean;
  hasTranscript: boolean;
}) {
  if (!hasChapters && !hasTranscript) return null;
  return (
    <>
      {hasChapters && <FeedExtraFold showId={showId} episodeId={episodeId} kind="chapters" />}
      {hasTranscript && <FeedExtraFold showId={showId} episodeId={episodeId} kind="transcript" />}
    </>
  );
}

function FeedExtraFold({ showId, episodeId, kind }: { showId: string; episodeId: string; kind: "chapters" | "transcript" }) {
  const [open, setOpen] = useState(false);
  const extras = useQuery({
    queryKey: ["podcasts", showId, "episode", episodeId, "feed-extras", kind],
    queryFn: ({ signal }) =>
      api<FeedExtrasResponse>(`/podcasts/${showId}/episodes/${episodeId}/feed-extras/${kind}`, { signal }),
    enabled: open,
    staleTime: 30 * 60_000,
    retry: false,
  });
  const data = extras.data;
  return (
    <details className="mt-0.5 text-meta" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-ink-3 hover:text-ink">
        {kind === "chapters" ? t("feedExtras.chapters") : t("feedExtras.transcript")}
      </summary>
      <div className="mt-1 max-w-prose">
        {extras.isPending && open && <p role="status" className="text-ink-3">{t("feedExtras.loading")}</p>}
        {extras.isError && <p role="alert" className="text-danger">{extras.error.message}</p>}
        {data && data.status !== "ok" && (
          <p className="text-ink-3">
            {data.status === "unavailable"
              ? t("feedExtras.unavailable")
              : data.status === "unreadable"
                ? t("feedExtras.unreadable")
                : t("feedExtras.none")}
          </p>
        )}
        {data?.status === "ok" && "chapters" in data && (
          data.chapters.length === 0 ? (
            <p className="text-ink-3">{t("feedExtras.noChapters")}</p>
          ) : (
            <ol className="grid gap-0.5 text-ink-2">
              {data.chapters.map((chapter, index) => (
                <li key={`${chapter.startSeconds}-${index}`} className="flex gap-2">
                  <span className="shrink-0 tabular-nums text-ink-3">{chapterClock(chapter.startSeconds)}</span>
                  <span className="break-words">{chapter.title}</span>
                </li>
              ))}
            </ol>
          )
        )}
        {data?.status === "ok" && "text" in data && (
          <p className="max-h-80 overflow-y-auto whitespace-pre-line break-words text-ink-2">{data.text}</p>
        )}
      </div>
    </details>
  );
}

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { moveLyricsLine } from "../lib/lyrics-reading.js";
import { api } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";

interface LyricsAnswer {
  trackId: string;
  lyrics: {
    source: "sidecar-lrc" | "sidecar-txt" | "embedded";
    synced: boolean;
    lines: { timeMs: number | null; text: string }[];
  } | null;
  reason?: "no-file" | "not-found" | "outside-library";
}

const stamp = (ms: number) => {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

/** Read-only lyrics for one track (TODO 343); fetched only while open. */
export function TrackLyrics({
  trackId,
  title,
  onClose,
}: {
  trackId: string;
  title: string;
  onClose: () => void;
}) {
  const query = useQuery({
    queryKey: ["music", "track-lyrics", trackId],
    queryFn: () => api<LyricsAnswer>(`/music/tracks/${encodeURIComponent(trackId)}/lyrics`),
  });
  const lyrics = query.data?.lyrics;
  const [place, setPlace] = useState<number | null>(null);
  const headingId = `track-lyrics-${trackId}`;
  return (
    <section aria-labelledby={headingId} className="mt-3 min-w-0 rounded-control border border-rule p-3">
      <div className="flex items-center justify-between gap-2">
        <h4 id={headingId} className="text-xs font-semibold">
          {t("music.lyrics.title", { track: title })}
        </h4>
        <Button variant="ghost" onClick={onClose}>
          {t("music.lyrics.close")}
        </Button>
      </div>
      {query.isLoading ? (
        <p role="status" className="mt-2 text-xs text-ink-3">
          {t("music.lyrics.loading")}
        </p>
      ) : query.isError ? (
        <p role="alert" className="mt-2 text-xs text-danger">
          {t("music.lyrics.failed")}
        </p>
      ) : !lyrics ? (
        <p role="status" className="mt-2 text-xs text-ink-3">
          {query.data?.reason === "no-file"
            ? t("music.lyrics.noFile")
            : query.data?.reason === "outside-library"
              ? t("music.lyrics.outside")
              : t("music.lyrics.none")}
        </p>
      ) : (
        <>
          <p className="mt-1 text-meta text-ink-3">
            {t(lyrics.synced ? "music.lyrics.synced" : "music.lyrics.plain")} ·{" "}
            {t(lyrics.source === "embedded" ? "music.lyrics.embedded" : "music.lyrics.sidecar")}
          </p>
          {lyrics.synced && <p className="mt-1 text-meta text-ink-3">{t("lyricsReading.hint")}</p>}
          {/* VI053: lyrics set for reading: larger type, generous leading; synced lyrics keep the
              reader's place with a soft highlight (Mediarr plays no audio, so the reader picks it) */}
          <ol
            aria-label={t("music.lyrics.title", { track: title })}
            tabIndex={lyrics.synced ? 0 : undefined}
            onKeyDown={(event) => {
              if (!lyrics.synced) return;
              const next = moveLyricsLine(place, event.key, lyrics.lines.length);
              if (next === place) return;
              event.preventDefault();
              setPlace(next);
              if (next !== null)
                event.currentTarget.children[next]?.scrollIntoView({ block: "nearest" });
            }}
            className="mt-3 max-h-96 max-w-prose overflow-y-auto rounded-control text-reading text-ink focus-visible:outline-2 focus-visible:outline-info"
          >
            {lyrics.lines.map((line, index) => (
              <li
                key={index}
                aria-current={lyrics.synced && place === index ? "true" : undefined}
                onClick={lyrics.synced ? () => setPlace(index) : undefined}
                className={`flex gap-3 rounded-control px-2 py-0.5 transition-colors motion-reduce:transition-none ${
                  lyrics.synced && place === index ? "bg-accent-muted text-ink" : lyrics.synced && place !== null ? "text-ink-2" : ""
                } ${lyrics.synced ? "cursor-pointer" : ""}`}
              >
                {lyrics.synced && (
                  <span className="w-10 shrink-0 pt-1 text-meta text-ink-3">
                    {stamp(line.timeMs ?? 0)}
                  </span>
                )}
                <span className="min-w-0 break-words">{line.text || "\u00a0"}</span>
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}

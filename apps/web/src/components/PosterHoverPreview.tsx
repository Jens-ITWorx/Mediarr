import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatBytes } from "../lib/format.js";
import { HOVER_PREVIEW_DELAY_MS, hoverPreview, hoverPreviewHasContent, type HoverPreviewSource } from "../lib/hover-preview.js";
import { readUiLocale } from "../i18n/locale.js";
import { t } from "../i18n/messages.js";

/**
 * FS012: after 600 ms of mouse hover on a poster, a small card with summary, genres and the
 * active file. It reads the title's own detail response under the detail page's query key, so the
 * request also warms the page you are likely to open. Touch and keyboard are unaffected.
 */
export function PosterHoverPreview({ kind, id, children }: { kind: "movie" | "series"; id: string; children: ReactNode }) {
  const [active, setActive] = useState(false);
  const timer = useRef<number | null>(null);
  const clear = () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => clear, []);
  const detail = useQuery({
    queryKey: [kind, id],
    queryFn: () => api<HoverPreviewSource>(kind === "movie" ? `/movies/${id}` : `/series/${id}`),
    enabled: active,
    staleTime: 60_000,
  });
  const preview = detail.data ? hoverPreview(detail.data, readUiLocale()) : null;
  return (
    <div
      className="relative h-full"
      onPointerEnter={(event) => {
        if (event.pointerType !== "mouse") return;
        clear();
        timer.current = window.setTimeout(() => setActive(true), HOVER_PREVIEW_DELAY_MS);
      }}
      onPointerLeave={() => {
        clear();
        setActive(false);
      }}
      // a click (open, select, card actions) ends the preview until the pointer leaves the card
      onPointerDown={() => {
        clear();
        setActive(false);
      }}
    >
      {children}
      {active && preview && hoverPreviewHasContent(preview) && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-2 z-30 mx-1 grid gap-1.5 rounded-panel border border-rule-strong bg-canvas p-3 text-meta shadow-e3"
        >
          {preview.summary && <p className="line-clamp-6 text-ink-2">{preview.summary}</p>}
          {preview.genres.length > 0 && <p className="text-ink-3">{preview.genres.join(" · ")}</p>}
          {kind === "movie" && <p className="text-ink">
            {preview.file
              ? [preview.file.quality ?? t("hoverPreview.qualityUnknown"), preview.file.sizeBytes ? formatBytes(preview.file.sizeBytes) : null]
                  .filter(Boolean)
                  .join(" · ")
              : t("hoverPreview.noFile")}
          </p>}
        </div>
      )}
    </div>
  );
}

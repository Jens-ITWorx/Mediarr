import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import {
  artworkIdentityFromUrl,
  artworkResolutionLine,
  artworkSourceLine,
  type ArtworkSource,
} from "../lib/artwork-source.js";
import { Button, PosterThumb } from "./ui/index.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";

/**
 * OM021: a small cover that opens a lightbox with the large image, its measured size and the
 * source Mediarr recorded. The source is read only when the lightbox opens, never on page load.
 */
export function CoverLightboxButton({
  posterUrl,
  label,
  resourceRef,
}: {
  posterUrl: string | null | undefined;
  /** The visible name of the item, used in the button label and the dialog heading. */
  label: string;
  resourceRef?: string;
}) {
  const [open, setOpen] = useState(false);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const identity = artworkIdentityFromUrl(posterUrl);
  const source = useQuery({
    queryKey: ["artwork-source", identity],
    queryFn: ({ signal }) => api<ArtworkSource>(`/artwork/poster/${encodeURIComponent(identity!)}/source`, { signal }),
    enabled: open && identity !== null,
    staleTime: 5 * 60_000,
  });
  if (!posterUrl) return <PosterThumb posterUrl={null} resourceRef={resourceRef} />;
  return (
    <>
      <Button
        variant="ghost"
        className="shrink-0 !p-0"
        aria-label={t("coverLightbox.open", { title: label })}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <PosterThumb posterUrl={posterUrl} resourceRef={resourceRef} />
      </Button>
      <WorkspaceDialog
        open={open}
        onClose={() => setOpen(false)}
        {...{ title: t("coverLightbox.title", { title: label }) }}
        description={t("coverLightbox.description")}
        width="2xl"
      >
        <div className="grid gap-3">
          {failed ? (
            <p role="status" className="text-meta text-warning">{t("coverLightbox.failed")}</p>
          ) : (
            <img
              src={posterUrl.replace(/[?&]w=\d+/, "")}
              alt={t("coverLightbox.alt", { title: label })}
              decoding="async"
              onLoad={(event) =>
                setSize({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })
              }
              onError={() => setFailed(true)}
              className="mx-auto max-h-[70vh] w-auto max-w-full rounded-control object-contain"
            />
          )}
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-meta">
            <dt className="text-ink-3">{t("coverLightbox.resolutionLabel")}</dt>
            <dd className="text-ink-2">{artworkResolutionLine(size)}</dd>
            <dt className="text-ink-3">{t("coverLightbox.sourceLabel")}</dt>
            <dd className="text-ink-2">
              {identity !== null && source.isPending ? t("coverLightbox.sourceLoading") : artworkSourceLine(source.data)}
            </dd>
          </dl>
        </div>
      </WorkspaceDialog>
    </>
  );
}

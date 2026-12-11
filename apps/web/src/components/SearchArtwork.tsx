import { t } from "../i18n/messages.js";
import { useArtworkRequest } from "./artwork-request.js";

/** Same-origin provider artwork; no image is fabricated when a provider has none. */
export function SearchArtwork({
  url,
  className = "h-16 w-12",
}: {
  url?: string | null;
  className?: string;
}) {
  const artwork = useArtworkRequest(url);
  return (
    <div className={`${className} relative shrink-0 overflow-hidden rounded-panel bg-interactive`}>
      {url && !artwork.failed ? (
        <img
          key={artwork.imageKey}
          src={artwork.imageSrc ?? undefined}
          alt=""
          loading="lazy"
          decoding="async"
          onError={artwork.markFailed}
          className="h-full w-full object-cover"
        />
      ) : (
        <>
          {artwork.failed ? (
            <span
              role="status"
              aria-live="polite"
              className="absolute inset-x-0 top-0 bg-danger/90 px-0.5 py-0.5 text-center text-label uppercase text-canvas"
            >
              {t("artwork.unavailable")}
            </span>
          ) : (
            <span className="sr-only">{t("artwork.noArtwork")}</span>
          )}
        </>
      )}
    </div>
  );
}

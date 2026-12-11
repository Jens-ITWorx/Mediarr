import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { readEmbeddedCover } from "../lib/artwork-selection.js";
import { isLowResolution } from "../lib/artwork-order.js";
import { t } from "../i18n/messages.js";

/** OM035: the cover inside (or next to) the book's own file, shown read-only with its resolution. */
export function EmbeddedBookCover({ workId, title }: { workId: string; title: string }) {
  const [failed, setFailed] = useState(false);
  const cover = useQuery({
    queryKey: ["book-embedded-cover", workId],
    queryFn: async ({ signal }) => readEmbeddedCover(await api<unknown>(`/artwork/book/${encodeURIComponent(workId)}/embedded-cover`, { signal })),
  });
  if (cover.isPending) return <p role="status" className="mb-3 text-meta text-ink-3">{t("embeddedCover.loading")}</p>;
  if (cover.isError) return <p className="mb-3 text-meta text-ink-3">{t("embeddedCover.unavailable")}</p>;
  if (!cover.data.present) return <p className="mb-3 text-meta text-ink-3">{t("embeddedCover.none")}</p>;
  const { width, height, source } = cover.data;
  return (
    <div className="mb-4 flex items-center gap-3 border-b border-rule pb-4">
      <div className="aspect-[2/3] w-20 shrink-0 overflow-hidden bg-interactive">
        {!failed && (
          <img src={`/api/v1/artwork/book/${encodeURIComponent(workId)}/embedded-cover/image`} alt={t("embeddedCover.alt", { title })}
            className="h-full w-full object-cover" onError={() => setFailed(true)} />
        )}
      </div>
      <div className="min-w-0 text-meta">
        <p className="font-medium">{t("embeddedCover.title")}</p>
        <p className="text-ink-2">
          {t(`embeddedCover.source.${source}`)} · {width && height ? `${width} x ${height}` : t("embeddedCover.sizeUnknown")}
          {isLowResolution(width ?? undefined) ? ` · ${t("embeddedCover.low")}` : ""}
        </p>
        <p className="text-ink-3">{t("embeddedCover.explain")}</p>
      </div>
    </div>
  );
}

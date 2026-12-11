import { bookDocumentSize, readBookDocumentFacts } from "../lib/book-document-facts.js";
import { formatBytes, formatDateTime, formatNumber } from "../lib/format.js";
import { t, type MessageKey } from "../i18n/messages.js";
const reasons: Record<string, MessageKey> = {
  "document-not-analyzed": "bookDocumentFacts.reason.notAnalyzed", "document-source-changed": "bookDocumentFacts.reason.sourceChanged", "document-source-unavailable": "bookDocumentFacts.reason.sourceUnavailable", "document-root-scope-changed": "bookDocumentFacts.reason.sourceChanged", "document-projection-budget": "bookDocumentFacts.reason.budget", "pdf-inspection-budget-or-source": "bookDocumentFacts.reason.budget", "pdf-inspection-unavailable": "bookDocumentFacts.reason.inspectionUnavailable", "epub-inspection-unavailable": "bookDocumentFacts.reason.inspectionUnavailable", "epub-pagination-unavailable": "bookDocumentFacts.reason.noPageList", "epub-rights-without-encryption-evidence": "bookDocumentFacts.reason.rightsUnknown",
};
export function BookDocumentFacts({ format, documentFacts, sizeBytes, showSize = true }: { format: string; documentFacts: unknown; sizeBytes?: number | null | undefined; showSize?: boolean }) {
  const facts = readBookDocumentFacts(documentFacts, format), bytes = bookDocumentSize(sizeBytes), drm = facts?.drm.status ?? "unknown";
  const reasonKey = facts?.reason ? reasons[facts.reason] : undefined;
  return <div aria-label={t("bookDocumentFacts.label")} className="mt-1 space-y-1 text-meta">
    {showSize && <p className="text-ink-3">{t("bookDocumentFacts.size")}: {bytes === null ? t("status.unknown") : formatBytes(bytes)}</p>}
    <p className="text-ink-3">{facts?.pageCount !== null && facts?.pageCount !== undefined ? t("bookDocumentFacts.pages", { count: formatNumber(facts.pageCount) }) : t("bookDocumentFacts.pagesUnknown")}{facts?.pageCountSource ? ` · ${t(`bookDocumentFacts.source.${facts.pageCountSource}`)}` : ""}</p>
    <p className={drm === "detected" ? "text-warning" : "text-ink-3"}><span className="font-medium">{t(`bookDocumentFacts.drm.${drm}`)}</span>{facts?.drm.evidence ? ` · ${t(`bookDocumentFacts.evidence.${facts.drm.evidence}`)}` : ""}</p>
    {drm === "clear" && <p className="text-ink-3">{t("bookDocumentFacts.clearScope")}</p>}
    {drm === "detected" && <p className="text-warning">{t("bookDocumentFacts.detectedScope")}</p>}
    {reasonKey && <p className="text-ink-3">{t(reasonKey)}</p>}
    {facts?.checkedAt && <p className="text-ink-3">{t("bookDocumentFacts.checked", { time: formatDateTime(facts.checkedAt) })}</p>}
  </div>;
}

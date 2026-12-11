import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useSettingsClientRead } from "../lib/settings-client-read.js";
import { readOnboardingRootSuggestions } from "../lib/onboarding-root-suggestions.js";
import { formatNumber } from "../lib/format.js";
import { t, type MessageKey } from "../i18n/messages.js";
import { Button, LedgerRow, QueryErrorState, SectionLabel } from "./ui/index.js";
const domainKeys: Record<string, MessageKey> = { movie: "wanted.domain.movie", series: "wanted.domain.series", music: "wanted.domain.music", book: "wanted.domain.book", audiobook: "wanted.domain.audiobook", comic: "wanted.domain.comic", podcast: "wanted.domain.podcast", periodical: "nav.periodicals", creator: "wanted.domain.creator", rom: "wanted.domain.game", adult: "delayScope.domain.adult" };

/** Read-only onboarding aid over already registered scope, never host browsing or root registration. */
export function OnboardingRootSuggestions() {
  const read = useSettingsClientRead(), [requested, setRequested] = useState(false);
  const query = useQuery({ queryKey: ["onboarding-root-suggestions", ...(read.scope ?? [null, null]), read.role ?? null], enabled: requested && read.allowed, retry: false, gcTime: 0, queryFn: async ({ signal }) => {
    const value = readOnboardingRootSuggestions(await read.read<unknown>("/system/onboarding/root-suggestions", signal));
    if (!value) throw new Error(); return value;
  } });
  if (!read.allowed) return null;
  const data = query.isSuccess && !query.isFetching ? query.data : null;
  return <section id="onboarding-root-suggestions" className="mt-6 scroll-mt-24">
    <SectionLabel>{t("rootSuggestions.title")}</SectionLabel>
    <p className="mt-2 text-meta text-ink-3">{t("rootSuggestions.intro")}</p>
    <div className="mt-2 flex flex-wrap gap-2"><Button variant="secondary" disabled={query.isFetching} onClick={() => requested ? void query.refetch() : setRequested(true)}>{t(query.isFetching ? "rootSuggestions.loading" : "rootSuggestions.load")}</Button><Link to="/storage" hash="root-folders" className="inline-flex min-h-11 items-center text-ui underline md:min-h-0">{t("rootSuggestions.review")}</Link></div>
    {query.isFetching && <p role="status" className="mt-2 text-meta">{t("rootSuggestions.loading")}</p>}
    {query.isError && <QueryErrorState error={query.error} code="ONBOARDING-ROOTS" onRetry={() => void query.refetch()} />}
    {data && <>
      {data.suggestions.length === 0 && <p role="status" className="mt-2 text-meta text-ink-3">{t("rootSuggestions.empty")}</p>}
      {data.incomplete && <p role="status" className="mt-2 text-meta text-warning">{t("rootSuggestions.incomplete")}</p>}
      {data.reasons.length > 0 && <p className="mt-2 text-meta text-ink-3">{data.reasons.map(reason => t(`rootSuggestions.reason.${reason}`)).join(" · ")}</p>}
      {data.suggestions.map(row => <LedgerRow key={row.id} metrics={row.fileCount === null ? t("rootSuggestions.countUnknown") : t(row.countComplete ? "rootSuggestions.count" : "rootSuggestions.countAtLeast", { count: formatNumber(row.fileCount) })}>
        <p className="break-all text-ui font-medium">{row.path}</p>
        <p className="mt-1 text-meta text-ink-2">{row.suggestedDomain ? t(domainKeys[row.suggestedDomain]!) : t("rootSuggestions.domainUnknown")} · {t(`rootSuggestions.evidence.${row.evidence}`)}</p>
        <p className="mt-1 text-meta text-ink-3">{row.filesystem.status === "observed" ? t("rootSuggestions.filesystem", { type: row.filesystem.type ?? t("status.unknown") }) : t("rootSuggestions.filesystemUnknown")}{row.filesystem.pooled !== null && <> · {t(row.filesystem.pooled ? "rootSuggestions.pooled" : "rootSuggestions.notPooled")}</>} · {t(row.writable ? "rootSuggestions.writable" : "rootSuggestions.readOnly")}</p>
      </LedgerRow>)}
      <p className="mt-2 text-meta text-ink-3">{t("rootSuggestions.limits", { roots: data.limits.roots, entries: data.limits.entries, depth: data.limits.depth })}</p>
    </>}
  </section>;
}

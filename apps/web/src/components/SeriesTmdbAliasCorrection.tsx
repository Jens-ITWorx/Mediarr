import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { readSeriesTmdbAliasReceipt, type SeriesTmdbAliasReceipt } from "../lib/series-tmdb-alias.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { formatNumber } from "../lib/format.js";
import { t } from "../i18n/messages.js";
import { Button, QueryErrorState } from "./ui/index.js";
import { useSettingsWrite } from "./SettingsPanelProtection.js";

type Props = { seriesId: string; scope: readonly [string, boolean] };

const label = (title: string, year: number | null) => (year ? `${title} (${year})` : title);

/**
 * Admin review for a series whose TMDB entry no longer resolves: the server proposes the TMDB entry
 * that TMDB itself links to the verified TVDB id. Reading is safe under Observe; applying is a
 * separate, evidence-bound write that refuses when anything changed since the review.
 */
export function SeriesTmdbAliasCorrection({ seriesId, scope }: Props) {
  const qc = useQueryClient(), mode = useObserveMode(), write = useSettingsWrite(`series-tmdb-alias:${seriesId}`);
  const [receipt, setReceipt] = useState<SeriesTmdbAliasReceipt | null>(null);
  const [notApplicable, setNotApplicable] = useState<string | null>(null);
  const [reading, setReading] = useState(false), [error, setError] = useState<unknown>(null), [conflict, setConflict] = useState(false);
  const controller = useRef<AbortController | null>(null), alive = useRef(true);
  const current = () => alive.current && isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  useEffect(() => { alive.current = true; return () => { alive.current = false; controller.current?.abort(); }; }, []);

  const check = async () => {
    if (reading || write.pending || write.uncertain || !current()) return;
    controller.current?.abort();
    const request = new AbortController(); controller.current = request;
    setReading(true); setError(null); setConflict(false); setNotApplicable(null); setReceipt(null); apply.reset();
    try {
      const raw = await api<unknown>(`/series/${encodeURIComponent(seriesId)}/tmdb-alias-correction`, { signal: request.signal });
      request.signal.throwIfAborted(); if (!current()) return;
      const parsed = readSeriesTmdbAliasReceipt(raw, seriesId);
      if (!parsed) throw new Error(t("seriesAlias.invalid"));
      setReceipt(parsed);
    } catch (failure) {
      if (request.signal.aborted || !current()) return;
      // 409 is the server explaining why this series is not eligible; it is an answer, not an error.
      if (failure instanceof ApiRequestError && failure.status === 409) setNotApplicable(failure.message);
      else setError(failure);
    } finally { if (alive.current && controller.current === request) setReading(false); }
  };

  const apply = useMutation({
    mutationFn: async (proof: SeriesTmdbAliasReceipt) => {
      if (!current() || !mode.mutationsAllowed || !proof.canApply) throw new Error(t("seriesAlias.invalid"));
      return write.request(`/series/${encodeURIComponent(seriesId)}/tmdb-alias-correction`,
        { method: "PUT", body: JSON.stringify({ evidenceRevision: proof.evidenceRevision }) },
        (value): value is SeriesTmdbAliasReceipt => readSeriesTmdbAliasReceipt(value, seriesId)?.proposedTmdbId === proof.proposedTmdbId);
    },
    onSuccess: () => {
      if (!current()) return;
      setReceipt(null);
      void qc.invalidateQueries({ queryKey: ["series", seriesId] });
      void qc.invalidateQueries({ queryKey: ["series-episode-order", seriesId] });
    },
    onError: failure => {
      if (!current()) return;
      setReceipt(null);
      if (failure instanceof ApiRequestError && failure.status === 409) setConflict(true); else setError(failure);
    },
  });

  const busy = reading || apply.isPending || write.pending || write.uncertain;
  const differing = receipt?.seasonDifferences ?? [];
  return <section aria-labelledby={`series-alias-${seriesId}`} className="mt-3 space-y-2 border-t border-rule pt-3">
    <h4 id={`series-alias-${seriesId}`} className="font-medium">{t("seriesAlias.title")}</h4>
    <p className="max-w-prose text-meta text-ink-3">{t("seriesAlias.scope")}</p>
    <Button variant="secondary" disabled={busy} onClick={() => void check()}>{t(reading ? "seriesAlias.checking" : "seriesAlias.check")}</Button>
    {notApplicable && <p role="status" className="text-meta text-ink-3">{t("seriesAlias.notApplicable", { reason: notApplicable })}</p>}
    {receipt && <div className="border-l-2 border-info pl-3 text-meta">
      <p className="text-ui font-medium">{t("seriesAlias.proposal", {
        current: receipt.currentTmdbId, proposed: receipt.proposedTmdbId, tvdb: receipt.tvdbId,
      })}</p>
      <p>{t("seriesAlias.titles", { local: label(receipt.localTitle, receipt.localYear), provider: label(receipt.providerTitle, receipt.providerYear) })}</p>
      {differing.length === 0
        ? <p>{t("seriesAlias.seasonsMatch")}</p>
        : <ul className="list-disc pl-5">{differing.map(row => <li key={row.season}>{t("seriesAlias.seasonDiff", {
          season: formatNumber(row.season), local: formatNumber(row.local), provider: formatNumber(row.provider),
        })}</li>)}</ul>}
      <p>{t("seriesAlias.files", { files: formatNumber(receipt.fileLinkCount) })}</p>
      {receipt.canApply && receipt.strayEpisodeCount > 0 &&
        <p>{t("seriesAlias.stray", { count: formatNumber(receipt.strayEpisodeCount) })}</p>}
      {!receipt.canApply && <p role="alert" className="text-warning">{t("seriesAlias.blocked", { count: formatNumber(receipt.linkedOutsideProviderCount) })}</p>}
      {receipt.canApply && <Button className="mt-2" disabled={busy || !write.readReady || !mode.mutationsAllowed} onClick={() => apply.mutate(receipt)}>
        {t(apply.isPending ? "seriesAlias.applying" : "seriesAlias.apply")}
      </Button>}
    </div>}
    {apply.isSuccess && <p role="status" className="text-meta">{t("seriesAlias.applied")}</p>}
    {conflict && <p role="alert" className="text-meta text-warning">{t("seriesAlias.conflict")}</p>}
    {error !== null && <QueryErrorState error={error} code="SERIES-TMDB-ALIAS" onRetry={() => void check()} />}
    {write.uncertain && <p role="alert" className="text-meta text-warning">{t("settingsPanels.uncertain")}</p>}
    {receipt?.canApply && !mode.mutationsAllowed && <p className="text-meta text-warning">{t("seriesAlias.modeBlocked")}</p>}
  </section>;
}

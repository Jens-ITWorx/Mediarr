import { t, type MessageKey } from "../i18n/messages.js";
import { formatNumber } from "../lib/format.js";
import { episodeCode } from "../lib/series-episode-marks.js";
import { readSelectedEpisodeOrder, type SeriesOrderView } from "../lib/series-episode-order.js";

export function seriesOrderPosition(position: SeriesOrderView["examples"][number]["to"]): string {
  return position.season !== null ? episodeCode(position.season, position.episode) :
    position.absolute !== null ? t("seriesOrder.absoluteNumber", { number: formatNumber(position.absolute) }) : t("status.unknown");
}
export function EffectiveEpisodeOrder({ value }: { value: unknown }) {
  if (value === undefined) return null;
  const order = readSelectedEpisodeOrder(value);
  return <span className={`mt-0.5 block text-meta ${order ? "text-ink-3" : "text-warning"}`}>{order ?
    t("seriesOrder.effective", { kind: t(`seriesOrder.kind.${order.kind}`), number: seriesOrderPosition(order) }) : t("seriesOrder.effectiveUnknown")}</span>;
}
function reasonKey(code: string): MessageKey {
  if (code === "inspection-budget") return "seriesOrder.reason.budget";
  if (code === "canonical-catalog-empty") return "seriesOrder.reason.empty";
  if (["series-provider-identity-unverified", "ambiguous-series-provider-identity", "series-provider-identity-changed"].includes(code)) return "seriesOrder.reason.seriesIdentity";
  if (["duplicate-or-invalid-provider-identity", "ambiguous-episode-alias", "episode-provider-identity-changed", "episode-identity-unavailable"].includes(code)) return "seriesOrder.reason.episodeIdentity";
  if (["provider-episode-not-in-catalog", "canonical-provider-coordinate-drift", "unmapped-canonical-episodes", "canonical-catalog-or-provider-alias-drift"].includes(code)) return "seriesOrder.reason.mapping";
  if (["unsupported-provider-order", "ambiguous-absolute-groups", "incomplete-provider-response", "ambiguous-provider-season", "ambiguous-provider-episode", "invalid-order-selection", "invalid-order-member"].includes(code)) return "seriesOrder.reason.numbering";
  return "seriesOrder.reason.unknown";
}
export function SeriesOrderReasons({ reasons }: { reasons: readonly string[] }) {
  if (!reasons.length) return null;
  return <div className="mt-2 space-y-1 text-meta text-warning">
    {[...new Set(reasons.map(reasonKey))].map(key => <p key={key}>{t(key)}</p>)}
    <details className="text-ink-3"><summary className="min-h-11 cursor-pointer md:min-h-8">{t("pageCrash.details")}</summary><ul className="list-inside list-disc break-words">{reasons.map((code, index) => <li key={`${code}:${index}`}>{code}</li>)}</ul></details>
  </div>;
}
export function SeriesOrderExamples({ view }: { view: SeriesOrderView }) {
  return <div className="mt-2 space-y-2">
    {view.status === "needs_review" && <p role="status" className="text-meta text-warning">{t("seriesOrder.unconfirmedExamples")}</p>}
    <p className="text-meta text-ink-2">{t("seriesOrder.counts", { episodes: formatNumber(view.counts.episodes), mapped: formatNumber(view.counts.mapped), changed: formatNumber(view.counts.changed), unmapped: formatNumber(view.counts.unmapped) })}</p>
    {view.examples.length ? <div className="overflow-x-auto rounded-control border border-rule"><table className="w-full text-left text-meta"><caption className="px-3 py-2 text-left text-ink-3">{t("seriesOrder.samples")}</caption><thead><tr className="border-b border-rule"><th scope="col" className="px-3 py-2">{t("seriesOrder.from")}</th><th scope="col" className="px-3 py-2">{t("seriesOrder.to")}</th></tr></thead><tbody>{view.examples.map(row => <tr key={row.episodeId} className="border-b border-rule last:border-b-0"><td className="px-3 py-2 tabular-nums">{seriesOrderPosition(row.from)}</td><td className="px-3 py-2 tabular-nums">{seriesOrderPosition(row.to)}</td></tr>)}</tbody></table></div> : <p className="text-meta text-ink-3">{t("seriesOrder.noSamples")}</p>}
    <SeriesOrderReasons reasons={view.reviewReasons} />
  </div>;
}

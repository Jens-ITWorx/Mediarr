import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { readMusicTagComparisonPage, readMusicBrainzTags, type MusicTagComparisonRow } from "../lib/music-tag-comparisons.js";
import { musicRetagFieldLabels } from "../lib/music-retag.js";
import { formatNumber } from "../lib/format.js";
import { t } from "../i18n/messages.js";
import { Button, QueryErrorState } from "./ui/index.js";

export function useMusicTagComparisons(albumId: string, editionId: string | null, parentReady: boolean) {
  const session = useSession(), qc = useQueryClient(), scope = mixedReadScope(session.isSuccess ? session.data : undefined), role = session.data?.user.role;
  const identity = JSON.stringify([albumId, editionId, scope, role]);
  const [position, setPosition] = useState({ identity, offset: 0 });
  const offset = position.identity === identity ? position.offset : 0;
  const current = () => scope !== null && isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === role;
  const enabled = !!editionId && !!scope && !!role && session.fetchStatus === "idle" && parentReady;
  const query = useQuery({ queryKey: ["music-tag-comparisons", albumId, editionId, ...(scope ?? []), role, offset], enabled, retry: false, gcTime: 0, refetchOnWindowFocus: "always", queryFn: async ({ signal }) => {
    if (!current() || !editionId) throw new Error(); const result = readMusicTagComparisonPage(await api<unknown>(`/music/albums/${encodeURIComponent(albumId)}/editions/${encodeURIComponent(editionId)}/tag-comparisons?offset=${offset}&limit=50`, { signal }), albumId, editionId, offset); signal.throwIfAborted(); if (!current() || !result) throw new Error(); return result;
  } });
  const view = enabled && query.isSuccess && query.fetchStatus === "idle" ? query.data : null;
  return { query, view, offset, canReview: enabled && session.data?.user.role === "admin", previous: () => setPosition({ identity, offset: Math.max(0, offset - 50) }), next: () => setPosition({ identity, offset: Math.min(10000, offset + 50) }) };
}
export function MusicTagComparisonControls({ comparison, onRetag }: { comparison: ReturnType<typeof useMusicTagComparisons>; onRetag?: (() => void) | undefined }) {
  const { query, view, offset } = comparison;
  return <div className="space-y-2 border-y border-rule py-3">
    <h4 className="text-meta font-semibold">{t("musicTagComparison.title")}</h4>
    <p className="max-w-prose text-meta text-ink-3">{t("musicTagComparison.pageScope")}</p>
    {query.isFetching && <p role="status" className="text-meta">{t("common.loading")}</p>}
    {query.isError && <QueryErrorState error={query.error} code="MUSIC-TAG-COMPARISONS" onRetry={() => void query.refetch()} />}
    {view && <p role="status" className="text-meta text-ink-2">{t("musicTagComparison.page", { from: formatNumber(view.tracks.length ? offset + 1 : 0), to: formatNumber(Math.min(offset + view.tracks.length, view.page.total)), total: formatNumber(view.page.total), inspected: formatNumber(view.inspectionBudget.inspectedFiles) })}</p>}
    {view?.inspectionBudget.incomplete && <p className="text-meta text-warning">{t("musicTagComparison.incomplete")}</p>}
    {onRetag && <p className="text-meta text-ink-3">{t("musicTagComparison.albumReview")}</p>}
    <div className="flex flex-wrap gap-2"><Button variant="ghost" disabled={!view || query.isFetching || offset === 0} onClick={comparison.previous}>{t("musicTagComparison.previous")}</Button><Button variant="ghost" disabled={!view || query.isFetching || !view.page.hasMore || offset >= 10000} onClick={comparison.next}>{t("musicTagComparison.next")}</Button>{onRetag && <Button variant="secondary" disabled={!view || query.isFetching} onClick={onRetag}>{t("musicTagComparison.previewRetag")}</Button>}</div>
    {view?.page.hasMore && offset >= 10000 && <p className="text-meta text-warning">{t("musicTagComparison.pageLimit")}</p>}
  </div>;
}
export function MusicTagComparisonMarker({ value }: { value: MusicTagComparisonRow | undefined }) {
  if (!value) return null;
  return <p className={`mt-1 text-meta ${value.status === "different" ? "text-warning" : "text-ink-3"}`}>{t(`musicTagComparison.marker.${value.status}`)}{value.status === "different" ? ` · ${value.differentFields.map(field => musicRetagFieldLabels[field]).join(", ")}` : ""}</p>;
}
export function MusicBrainzTagFacts({ value }: { value: unknown }) {
  const comparison = readMusicBrainzTags(value);
  return <div className="my-3 space-y-2 rounded-control border border-rule p-3 text-meta">
    <h4 className="font-semibold">{t("musicTagComparison.title")}</h4>
    <p className="text-ink-3">{t("musicTagComparison.fileScope")}</p>
    {!comparison || comparison.status !== "recorded" ? <p className="text-ink-3">{t("musicTagComparison.unverified")}</p> : <div className="overflow-x-auto"><table className="w-full text-left text-meta"><thead><tr className="border-b border-rule text-ink-3"><th scope="col" className="pr-3 py-2">{t("musicAlbumRetag.tag")}</th><th scope="col" className="pr-3 py-2">{t("musicAlbumRetag.current")}</th><th scope="col" className="pr-3 py-2">MusicBrainz</th><th scope="col" className="py-2">{t("musicTagComparison.writeScope")}</th></tr></thead><tbody>{comparison.fields.map(field => <tr key={field.field} className={`border-b border-rule last:border-b-0 ${field.status === "different" ? "text-warning" : "text-ink-2"}`}><th scope="row" className="py-2 pr-3 font-medium">{musicRetagFieldLabels[field.field]}</th><td className="break-words py-2 pr-3">{field.current ?? t("musicTrackFiles.notRecorded")}</td><td className="break-words py-2 pr-3">{field.expected ?? t("status.unknown")}</td><td className="py-2">{!field.writable ? t("musicTagComparison.unsupported") : !field.managed ? t("musicTagComparison.unmanaged") : t("musicTagComparison.reviewRequired")}</td></tr>)}</tbody></table></div>}
    {comparison?.reason && <details className="text-ink-3"><summary className="min-h-11 cursor-pointer md:min-h-8">{t("pageCrash.details")}</summary><p>{comparison.reason}</p></details>}
    <p className="text-ink-3">{t("musicTagComparison.copyScope")}</p>
  </div>;
}

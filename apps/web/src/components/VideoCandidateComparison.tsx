import { useState } from "react";
import type { VideoComparison } from "@mediarr/contracts";
import type { Candidate } from "./CandidateRow.js";
import { Button } from "./ui/index.js";
import { formatBytes, formatNumber } from "../lib/format.js";
import { comparisonScoreDelta, comparisonSizeDelta, unconfirmedVideoFeatures, videoComparisonEligibility } from "../lib/video-candidate-comparison.js";
import { t } from "../i18n/messages.js";
const known = (value: string | null | undefined) => value?.trim() || t("videoCompare.unknown");
const list = (values: readonly string[]) => values.length ? values.join(", ") : t("videoCompare.unknown");
const facet = (values: readonly string[], state: "known" | "unknown" | "stale") => state === "stale" ? t("videoCompare.staleAnalysis") : values.length ? `${values.join(", ")}${state === "unknown" ? ` · ${t("videoCompare.coverageUnknown")}` : ""}` : state === "known" ? t("videoCompare.noneRecorded") : t("videoCompare.unknown");
const signed = (value: number) => `${value > 0 ? "+" : value < 0 ? "−" : ""}${formatNumber(Math.abs(value))}`;
export function VideoComparisonWarnings({ baseline }: { baseline: VideoComparison }) {
  const features = unconfirmedVideoFeatures(baseline), audio = features.audio.slice(0, 4), subtitles = features.subtitles.slice(0, 4);
  return <>
    {audio.length > 0 && <p className="text-meta text-ink-2">{t("videoCompare.audioUnconfirmed", { languages: audio.join(", ") })}{features.audio.length > audio.length ? ` ${t("videoCompare.additionalLanguages", { count: features.audio.length - audio.length })}` : ""}</p>}
    {subtitles.length > 0 && <p className="text-meta text-ink-2">{t("videoCompare.subtitlesUnconfirmed", { languages: subtitles.join(", ") })}{features.subtitles.length > subtitles.length ? ` ${t("videoCompare.additionalLanguages", { count: features.subtitles.length - subtitles.length })}` : ""}</p>}
    {!baseline.complete && <p className="text-meta text-ink-3">{t("videoCompare.incomplete")}</p>}
  </>;
}
export function VideoCandidateComparison({ baseline, candidate }: { baseline: VideoComparison; candidate: Candidate }) {
  const [open, setOpen] = useState(false), eligibility = videoComparisonEligibility(baseline, candidate.groupKey), delta = comparisonSizeDelta(baseline, candidate);
  const single = baseline.files.length === 1 ? baseline.files[0]! : null;
  const scoreDelta = eligibility.review && single ? comparisonScoreDelta(single.formatScore, candidate.formatScore) : null;
  return <section aria-label={t("videoCompare.section")} className="mt-3 min-w-0 space-y-2 rounded-control border border-rule p-3">
    <VideoComparisonWarnings baseline={baseline} />
    {eligibility.lane === "pack" && <p className="text-meta text-ink-2">{t("videoCompare.pack")}</p>}
    {eligibility.lane === "blocked" && <p className="text-meta text-ink-2">{t("videoCompare.blocked")}</p>}
    {baseline.state === "missing" && <p className="text-meta text-ink-2">{t("videoCompare.missing")}</p>}
    <p className="text-meta text-ink-3">{t("videoCompare.sources")}</p>
    <div className="flex flex-wrap items-center gap-2"><Button variant="ghost" aria-expanded={open} onClick={() => setOpen(value => !value)}>{t(open ? "videoCompare.hide" : "videoCompare.show")}</Button>
      {delta !== null && <span className="text-meta">{t("videoCompare.sizeDifference", { delta: `${delta > 0 ? "+" : delta < 0 ? "−" : ""}${formatBytes(Math.abs(delta))}` })}</span>}
      {scoreDelta !== null && <span className="text-meta">{t("videoCompare.cfDifference", { delta: signed(scoreDelta) })}</span>}
    </div>
    {open && <div className="space-y-3">
      {baseline.selection && <p className="break-words text-meta">{t("videoCompare.slot", { slot: baseline.selection.slotKey })}</p>}
      <div className="grid min-w-0 gap-3 lg:grid-cols-2">
        <section className="min-w-0 space-y-2"><h4 className="font-medium text-ui">{t("videoCompare.current")}</h4>
          {baseline.files.length === 0 ? <p className="text-meta">{t(baseline.state === "missing" ? "videoCompare.missing" : "videoCompare.unknown")}</p> : <div role="region" aria-label={t("videoCompare.current")} tabIndex={0} className="max-h-80 min-w-0 space-y-3 overflow-y-auto">
            {baseline.files.map((file, index) => <section key={file.id} className="space-y-1 border-b border-rule pb-2 last:border-b-0"><h5 className="text-meta font-medium">{t("videoCompare.currentFile", { count: index + 1 })}</h5><dl className="space-y-1 break-words text-meta">
              <div><dt className="text-ink-3">{t("videoCompare.dimensions")}</dt><dd>{file.video.state === "known" && file.video.width !== null && file.video.height !== null ? `${formatNumber(file.video.width)} × ${formatNumber(file.video.height)}` : t(file.video.state === "stale" ? "videoCompare.staleAnalysis" : "videoCompare.unknown")}</dd></div>
              <div><dt className="text-ink-3">{t("videoCompare.recordedQuality")}</dt><dd>{known(file.quality)}</dd></div>
              <div><dt className="text-ink-3">{t("videoCompare.codec")}</dt><dd>{file.video.state === "known" ? known(file.video.codec) : t("videoCompare.unknown")}</dd></div>
              <div><dt className="text-ink-3">{t("videoCompare.audio")}</dt><dd>{`${facet(file.audio.codecs, file.audio.codecState)} · ${facet(file.audio.languages, file.audio.languageState)}`}</dd><dd className="text-ink-3">{t(file.audio.source === "live-operator-correction" ? "videoCompare.audioCorrection" : "videoCompare.audioRecorded")}</dd></div>
              <div><dt className="text-ink-3">{t("videoCompare.subtitles")}</dt><dd>{t("videoCompare.recordedSubtitles", { embedded: facet(file.subtitles.embedded, file.subtitles.embeddedState), external: facet(file.subtitles.external, file.subtitles.externalState) })}</dd></div>
              <div><dt className="text-ink-3">{t("videoCompare.atmos")}</dt><dd>{t("videoCompare.unknown")}</dd></div>
              <div><dt className="text-ink-3">{t("videoCompare.cfScore")}</dt><dd>{file.formatScore === null ? t("videoCompare.unknown") : formatNumber(file.formatScore)}</dd><dd className="text-ink-3">{t(file.formatScoreSource === "live-explicit-ids" ? "videoCompare.cfExplicit" : "videoCompare.unknown")}</dd></div>
            </dl></section>)}
          </div>}
          <p className="text-meta">{t("videoCompare.recordedSize", { size: baseline.size.bytes === null ? t("videoCompare.unknown") : formatBytes(baseline.size.bytes) })}</p>
          {baseline.size.deduplicatedAliases > 0 && <p className="text-meta text-ink-3">{t("videoCompare.deduplicated", { count: baseline.size.deduplicatedAliases })}</p>}
        </section>
        <section className="min-w-0 space-y-2"><h4 className="font-medium text-ui">{t("videoCompare.candidate")}</h4><dl className="space-y-1 break-words text-meta">
          <div><dt className="text-ink-3">{t("videoCompare.resolution")}</dt><dd>{candidate.parsed.quality.resolution === null ? t("videoCompare.unknown") : `${candidate.parsed.quality.resolution}p`}</dd></div>
          <div><dt className="text-ink-3">{t("videoCompare.codec")}</dt><dd>{known(candidate.parsed.videoCodec)}</dd></div>
          <div><dt className="text-ink-3">{t("videoCompare.audioClaims")}</dt><dd>{list(candidate.parsed.audioCodecs)}</dd></div>
          <div><dt className="text-ink-3">{t("videoCompare.languageClaims")}</dt><dd>{list(candidate.parsed.languages)}</dd></div>
          <div><dt className="text-ink-3">{t("videoCompare.subtitles")}</dt><dd>{t("videoCompare.candidateSubtitlesUnknown")}</dd></div>
          <div><dt className="text-ink-3">{t("videoCompare.reportedSize")}</dt><dd>{candidate.sizeBytes === null ? t("videoCompare.unknown") : formatBytes(candidate.sizeBytes)}</dd></div>
          <div><dt className="text-ink-3">{t("videoCompare.cfScore")}</dt><dd>{Number.isFinite(candidate.formatScore) ? formatNumber(candidate.formatScore) : t("videoCompare.unknown")}</dd></div>
        </dl><p className="text-meta text-ink-3">{t("videoCompare.claimsNotTracks")}</p></section>
      </div>
      <p className="text-meta text-ink-3">{t("videoCompare.sizeBasis")}</p>
    </div>}
  </section>;
}

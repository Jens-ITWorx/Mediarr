import { useId, useState } from "react";
import { ImportRevertButton } from "./ImportRevertButton.js";
import { VanishedFileExplanation } from "./VanishedFileExplanation.js";
import { qualityLabel } from "../lib/quality-label.js";
import { bitrateLabel, fileBitrate, hdrChips, resolutionChip, splitFilePath } from "../lib/file-spec.js";
import { formatBytes, formatDateTime, formatNumber, formatShortDate } from "../lib/format.js";
import { Button } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { SubtitleWorkbench } from "./SubtitleWorkbench.js";
import { FileQualityCorrection } from "./FileQualityCorrection.js";
import { SizeSort, useSizeSort } from "./SizeSort.js";
import { sortBySize } from "../lib/size-sort.js";
import { t } from "../i18n/messages.js";
import { runtimeMismatch } from "../lib/runtime-check.js";
import { editionsFromFileName } from "../lib/file-provenance.js";
import { fileOwnershipSeal } from "../lib/file-ownership.js";
import { ConceptIcon } from "./ConceptIcon.js";
import { subtitleTrackSummary } from "../lib/file-languages.js";
import { readUiLocale } from "../i18n/locale.js";
import { AudioLanguageClaimNotice } from "./AudioLanguageClaimNotice.js";

export interface MediaFile {
  id?: string;
  path: string;
  size_bytes?: number;
  import_quality?: string | null;
  missing_since?: string | null;
  media_info?: string | null;
  discovered_at?: string;
  verified_at?: string | null;
  link_count?: number | null;
  /** VI029: the Ownership Graph seal; optional, an absent value reads as unknown */
  ownership?: unknown;
  audioLanguageClaim?: unknown;
  audioLanguageClaimSearch?: unknown;
}

/** VI029: whose file this is — managed by Mediarr, external bytes, or not yet established. */
function OwnershipSeal({ value }: { value: unknown }) {
  const seal = fileOwnershipSeal(value);
  const label =
    seal.state === "managed"
      ? t("vi029.ownership.managed")
      : seal.state === "external"
        ? t("vi029.ownership.external")
        : t("vi029.ownership.unknown");
  const tone =
    seal.state === "managed"
      ? "border-success/40 text-ink"
      : seal.state === "external"
        ? "border-warning/50 text-ink"
        : "border-rule text-ink-2";
  return (
    <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-meta">
      <span className={`inline-flex items-center gap-1 rounded-control border bg-raised px-1.5 py-0.5 font-medium ${tone}`}>
        <ConceptIcon concept="ownership" className="text-ui" />
        <span>{label}</span>
      </span>
      {seal.sharedWith.includes("torrent") && <span className="text-ink-2">{t("vi029.ownership.sharedTorrent")}</span>}
      {seal.checkedAt && (
        <span className="text-ink-3">{t("vi029.ownership.checked", { date: formatShortDate(seal.checkedAt) })}</span>
      )}
    </p>
  );
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
/** "donor:radarr" is an internal provenance token; people recognise the app it came from. */
function donorName(source: string): string {
  const name = source.slice("donor:".length);
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function scalar(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : t("mediaFileDetails.unknown");
}
/**
 * The spec sheet at a glance (1080p · AV1 · HDR10 · EAC3 5.1 · 2 ondertitels). Only facts the probe
 * recorded are shown; the full grid below keeps every value and its "unknown" state.
 */
function specChips(video: Record<string, unknown>, audio: Record<string, unknown>[], subtitleCount: number): string[] {
  const resolution = resolutionChip(video);
  const main = audio[0];
  const channels = typeof main?.channels === "number" ? main.channels : null;
  const layout = channels === null ? null : channels >= 8 ? "7.1" : channels >= 6 ? "5.1" : channels === 2 ? "2.0" : channels === 1 ? "1.0" : null;
  const audioChip = [typeof main?.codec === "string" ? main.codec.toUpperCase() : null, layout].filter(Boolean).join(" ");
  return [
    resolution,
    typeof video.codec === "string" ? video.codec.toUpperCase() : null,
    audioChip || null,
    subtitleCount > 0 ? t("mediaFileDetails.subtitleCount", { count: subtitleCount }) : null,
  ].filter((chip): chip is string => Boolean(chip));
}

/**
 * MA072: a long path keeps its file name in view on a phone — it is cut at the start, not the end —
 * and a tap copies the full path. The path stays one text node, so it reads and matches as a whole.
 */
function CopyablePath({ path }: { path: string }) {
  const [copied, setCopied] = useState(false);
  const hintId = useId();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(path);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      /* no clipboard permission: the path is still on screen to select */
    }
  };
  return (
    <div className="flex min-w-0 items-center gap-2">
      <Button
        variant="ghost"
        aria-describedby={hintId}
        onClick={() => void copy()}
        className="-mx-2 block min-w-0 max-w-full px-2 text-left font-mono text-xs text-ink-2 max-sm:truncate max-sm:[direction:rtl] sm:break-all"
      >
        <bdi data-file-path="">
          <span className="text-ink-3">{splitFilePath(path).folder}</span>
          <span className="font-semibold text-ink">{splitFilePath(path).name}</span>
        </bdi>
      </Button>
      <span id={hintId} hidden>
        {t("mediaFileDetails.copyPath")}
      </span>
      {copied && (
        <span role="status" className="shrink-0 text-meta text-success">
          {t("mediaFileDetails.copied")}
        </span>
      )}
    </div>
  );
}

export function MediaFileDetails({
  files,
  expectedRuntimeMinutes,
  readReady = false,
}: {
  files: MediaFile[];
  /** FS037: the provider runtime; a file far off it is flagged as a possible wrong edition or sample */
  expectedRuntimeMinutes?: number | null | undefined;
  readReady?: boolean;
}) {
  const [sizeOrder, setSizeOrder] = useSizeSort("mediarr.files.sizeOrder");
  const [subtitleFileId, setSubtitleFileId] = useState<string | null>(null);
  const subtitleFile = files.find((file) => file.id === subtitleFileId && !file.missing_since);
  if (!files.length)
    return <p className="py-4 text-sm text-ink-3">{t("mediaFileDetails.noLibraryFileIsLinked")}</p>;
  return (
    <div className="space-y-4">
      {files.length > 1 && <SizeSort label={t("mediaFileDetails.sortFiles")} value={sizeOrder} onChange={setSizeOrder} />}
      {sortBySize(files, sizeOrder, file => file.size_bytes, file => file.id ?? file.path).map((file) => {
        let info: Record<string, unknown> = {};
        try {
          info = record(JSON.parse(file.media_info ?? "null"));
        } catch {
          /* Legacy or unavailable probe data is shown as unknown. */
        }
        const video = record(info.video);
        const audio = Array.isArray(info.audio) ? info.audio.map(record) : [];
        const subtitles = Array.isArray(info.subtitles) ? info.subtitles.map(record) : [];
        const runtimeOff = file.missing_since ? null : runtimeMismatch(info.durationSeconds, expectedRuntimeMinutes);
        const hdr = hdrChips(video);
        const bitrate = fileBitrate(info, file.size_bytes, typeof video.height === "number" ? video.height : null);
        const editions = editionsFromFileName(file.path);
        const fields = [
          [t("ux.label.size"), file.size_bytes == null ? t("seriesPage.unknown") : formatBytes(file.size_bytes)],
          [t("residual.imported_quality_83f40b"), qualityLabel(file.import_quality) ?? t("seriesPage.unknown")],
          [t("ux.label.container"), scalar(info.container)],
          [
            t("residual.metadata_source_7be21e"),
            typeof info.source === "string"
              ? info.source.startsWith("donor:")
                ? t("ux.file.importedFrom", { name: donorName(info.source) })
                : info.source
              : info.analyzedAt
                ? t("residual.mediarr_media_probe_b9b87b")
                : t("seriesPage.unknown"),
          ],
          [
            t("ux.label.bitrate"),
            typeof info.source === "string" &&
            info.source.startsWith("donor:") &&
            info.bitrateCompleteness !== "complete"
              ? info.bitrateCompleteness === "incomplete"
                ? t("residual.unavailable_incomplete_donor_rates_989f55")
                : t("residual.unavailable_legacy_donor_rate_not_verified_798ebf")
              : bitrate
                ? `${bitrateLabel(bitrate, formatNumber)}${!bitrate.estimated && typeof info.source === "string" && info.source.startsWith("donor:") ? ` (${t("ux.label.reportedStreams")})` : ""}`
                : t("seriesPage.unknown"),
          ],
          [
            t("ux.label.video"),
            [
              video.codec,
              video.width && video.height
                ? `${scalar(video.width)} × ${scalar(video.height)}`
                : null,
              hdr.length ? hdr.join(", ") : null,
            ]
              .filter(Boolean)
              .join(" · ") || t("seriesPage.unknown"),
          ],
          [
            t("ux.label.duration"),
            typeof info.durationSeconds === "number"
              ? t("residual.value0_min_570ce9", { value0: Math.round(info.durationSeconds / 60) })
              : t("seriesPage.unknown"),
          ],
          [
            t("ux.label.audio"),
            audio
              .map((a) =>
                [a.codec, a.channels ? t("residual.value0_channels_491394", { value0: scalar(a.channels) }) : null, a.language]
                  .filter(Boolean)
                  .join(" · ")
              )
              .join("; ") || t("seriesPage.unknown"),
          ],
          [
            t("ux.label.subtitles"),
            subtitleTrackSummary(subtitles, readUiLocale())
              .map((s) => `${s.label}${s.forced ? ` (${t("ux.label.forced")})` : ""}${s.hearingImpaired ? " (SDH)" : ""}`)
              .join(", ") || t("ux.label.noneRecorded"),
          ],
          [t("residual.last_verified_d8e920"), file.verified_at ? formatDateTime(file.verified_at) : t("residual.not_verified_151339")],
        ];
        return (
          <article key={file.path} className="rounded-panel bg-raised p-4 shadow-e1">
            {(specChips(video, audio, subtitleTrackSummary(subtitles, readUiLocale()).length).length > 0 || hdr.length > 0 || editions.length > 0) && (
              <ul aria-label={t("mediaFileDetails.spec")} className="mb-2 flex flex-wrap gap-1.5">
                {specChips(video, audio, subtitleTrackSummary(subtitles, readUiLocale()).length).map((chip) => (
                  <li key={chip} className="rounded-control border border-rule bg-interactive px-1.5 py-0.5 text-label font-medium text-ink-2">
                    {chip}
                  </li>
                ))}
                {/* FS040: HDR formats are their own chips, named in full */}
                {hdr.map((chip) => (
                  <li key={chip} className="inline-flex items-center gap-1 rounded-control border border-accent/50 bg-accent-muted/20 px-1.5 py-0.5 text-label font-medium text-ink">
                    <UiIcon name="hdr_on" className="text-meta" />
                    {chip}
                  </li>
                ))}
                {/* FS036: an edition the file name announces is its own label */}
                {editions.map((edition) => (
                  <li key={edition} className="inline-flex items-center gap-1 rounded-control border border-rule bg-raised px-1.5 py-0.5 text-label font-medium text-ink">
                    <UiIcon name="movie_edit" className="text-meta" />
                    <span className="sr-only">{t("mediaFileDetails.edition")} </span>
                    {edition}
                  </li>
                ))}
              </ul>
            )}
            {/* FS038: a starved 1080p+ encode is flagged where the file is described */}
            {bitrate?.low && !file.missing_since && (
              <p role="note" className="mb-1.5 flex items-start gap-1 text-meta text-warning">
                <UiIcon name="speed" className="text-ui" />
                {t("fileSpec.lowBitrate", { value: bitrateLabel(bitrate, formatNumber) })}
              </p>
            )}
            {/* VI031: the folder recedes, the file name stands out, and the whole path copies in one tap */}
            <AudioLanguageClaimNotice value={file.audioLanguageClaim} search={file.audioLanguageClaimSearch} readReady={readReady} />
            <CopyablePath path={file.path} />
            {/* VI030: the last identity check (size, mtime, quick hash) as a seal, not an assumption */}
            {!file.missing_since && (
              <p className={`mt-1.5 inline-flex items-center gap-1 text-meta ${file.verified_at ? "text-success" : "text-ink-3"}`}>
                <UiIcon name={file.verified_at ? "verified" : "shield"} className="text-ui" />
                {file.verified_at
                  ? t("mav.file.checkedOn", { date: formatShortDate(file.verified_at) })
                  : t("mav.file.notChecked")}
              </p>
            )}
            {!file.missing_since && <OwnershipSeal value={file.ownership} />}
            {runtimeOff && (
              <p role="note" className="mt-1.5 flex items-start gap-1 text-meta text-warning">
                <UiIcon name="timer" className="text-ui" />
                {t("mediaFileDetails.runtimeMismatch", { actual: runtimeOff.actualMinutes, expected: runtimeOff.expectedMinutes })}
              </p>
            )}
            {file.id && !file.missing_since && <FileQualityCorrection fileAssetId={file.id} />}
            <Button
              className="mt-3 inline-flex items-center gap-2"
              disabled={!file.id || Boolean(file.missing_since)}
              title={
                file.missing_since
                  ? t("mediaFileDetails.mediaFileIsMissing")
                  : !file.id
                    ? t("mediaFileDetails.mediaFileIdentityUnavailable")
                    : t("mediaFileDetails.manageSubtitlesForThisFile")
              }
              onClick={() => file.id && setSubtitleFileId(file.id)}
            >
              <UiIcon name="subtitles" />{t("mediaFileDetails.subtitles")}</Button>
            {file.missing_since && (
              <p className="mt-2 text-sm text-warning">{t("mediaFileDetails.missingSince", { formatDateTime: formatDateTime(file.missing_since) })}
              </p>
            )}
            {file.missing_since && file.id && <VanishedFileExplanation fileId={file.id} />}
            {file.id && !file.missing_since && <ImportRevertButton fileAssetId={file.id} />}
            <dl className="mt-4 grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-4">
              {fields.map(([label, value]) => (
                <div key={label}>
                  <dt className="text-xs text-ink-3">{label}</dt>
                  <dd className="mt-1 break-words text-sm text-ink">{value}</dd>
                </div>
              ))}
            </dl>
            {!Object.keys(info).length && (
              <p className="mt-3 text-xs text-ink-3">{t("mediaFileDetails.technicalMediaInformationHasNot")}</p>
            )}
          </article>
        );
      })}
      <WorkspaceDialog
        open={subtitleFileId !== null}
        onClose={() => setSubtitleFileId(null)}
        title={t("mediaFileDetails.fileSubtitles")}
        width="4xl"
      >
        {subtitleFileId !== null &&
          (subtitleFile ? (
            <SubtitleWorkbench mediaFileAssetId={subtitleFileId} />
          ) : (
            <p role="alert" className="text-sm text-danger">{t("mediaFileDetails.theSelectedMediaFileIs")}</p>
          ))}
      </WorkspaceDialog>
    </div>
  );
}

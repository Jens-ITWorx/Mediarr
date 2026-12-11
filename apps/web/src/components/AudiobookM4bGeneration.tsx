import { audioTierLabel } from "../i18n/semantic-labels.js";
import { applicationDisplayMessage } from "../i18n/application-message.js";
import { useEffect, useRef, useState } from "react";
import type { AudiobookDesiredGenerationReview } from "@mediarr/contracts";
import {
  audiobookGenerationActor,
  queueAudiobookGeneration,
  reviewAudiobookGeneration,
} from "../lib/audiobook-generation.js";
import { Button, SelectInput } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { t } from "../i18n/messages.js";
import { formatBytes } from "../lib/format.js";
import { estimateM4bBytes } from "../lib/m4b-estimate.js";

function m4bDuration(seconds: number | null | undefined): string {
  if (!seconds || seconds <= 0) return t("audiobookM4bGeneration.durationUnknown");
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

export function AudiobookM4bGeneration({
  editionId,
  representationId,
  session,
  allowed,
  onPending,
  onQueued,
  chapterCount,
  durationSeconds,
}: {
  editionId: string;
  representationId: string;
  session: unknown;
  allowed: boolean;
  onPending: (pending: boolean) => void;
  onQueued: (jobId: string) => void;
  /** OM046 — what the single file will hold, shown with the review. */
  chapterCount?: number;
  durationSeconds?: number | null;
}) {
  const [bitrate, setBitrate] = useState("128k");
  const [review, setReview] = useState<{
    value: AudiobookDesiredGenerationReview;
    actor: string;
    bitrate: string;
  } | null>(null);
  const [pending, setPending] = useState(false);
  const [unknown, setUnknown] = useState(false);
  const [expired, setExpired] = useState(false);
  const [error, setError] = useState<string | null>(null);
  let actor: string | null = null;
  try {
    actor = audiobookGenerationActor(session);
  } catch {
    /* Closed until current authority is available. */
  }
  const live = useRef({
    mounted: true,
    epoch: 0,
    pending: false,
    actor,
    allowed,
    editionId,
    representationId,
    bitrate,
  });
  Object.assign(live.current, { actor, allowed, editionId, representationId, bitrate });
  useEffect(() => {
    live.current.mounted = true;
    const interrupt = () => {
      live.current.epoch++;
      setReview(null);
      setError(t("residual.review_interrupted_review_the_current_generation_aga_2dfe40"));
    };
    const visibility = () => {
      if (document.visibilityState !== "visible") interrupt();
    };
    window.addEventListener("offline", interrupt);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      live.current.mounted = false;
      live.current.epoch++;
      onPending(false);
      window.removeEventListener("offline", interrupt);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [onPending]);
  useEffect(() => {
    setExpired(false);
    if (review?.value.mode !== "desired") return;
    const timer = window.setTimeout(
      () => setExpired(true),
      Math.max(0, Date.parse(review.value.expiresAt) - Date.now())
    );
    return () => window.clearTimeout(timer);
  }, [review]);
  const usable =
    review &&
    review.actor === actor &&
    review.bitrate === bitrate &&
    review.value.editionId === editionId &&
    review.value.representationId === representationId &&
    !expired &&
    (review.value.mode === "legacy" || review.value.canGenerate);

  async function execute(queue: boolean) {
    if (!actor || !allowed || live.current.pending || unknown || (queue && !usable)) return;
    const bound = { ...live.current },
      boundActor = actor;
    const assertCurrent = () => {
      const current = live.current;
      if (
        !current.mounted ||
        current.epoch !== bound.epoch ||
        !current.allowed ||
        current.actor !== boundActor ||
        current.editionId !== bound.editionId ||
        current.representationId !== bound.representationId ||
        current.bitrate !== bound.bitrate ||
        !navigator.onLine ||
        document.visibilityState !== "visible"
      )
        throw new Error(t("audiobookM4bGeneration.currentGenerationOrPermissionsChanged"));
    };
    live.current.pending = true;
    setPending(true);
    onPending(true);
    setError(null);
    let sent = false;
    try {
      assertCurrent();
      if (queue) {
        const result = await queueAudiobookGeneration(
          review!.value,
          bitrate,
          boundActor,
          assertCurrent,
          () => {
            sent = true;
          }
        );
        assertCurrent();
        onQueued(result.jobId);
      } else {
        setReview(null);
        const value = await reviewAudiobookGeneration(
          editionId,
          representationId,
          bitrate,
          boundActor,
          assertCurrent
        );
        assertCurrent();
        setReview({ value, actor: boundActor, bitrate });
      }
    } catch (failure) {
      if (live.current.mounted) {
        setReview(null);
        setUnknown(sent);
        setError(
          sent
            ? t("residual.generation_is_unconfirmed_check_jobs_before_another__cdd9ad")
            : failure instanceof Error
              ? failure.message
              : t("residual.generation_could_not_be_reviewed_ad64a3")
        );
      }
    } finally {
      live.current.pending = false;
      if (live.current.mounted) {
        setPending(false);
        onPending(false);
      }
    }
  }
  return (
    <div className="mt-3 space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        <label className="grid gap-1 text-meta text-ink-2">{t("audiobookM4bGeneration.audioBitrate")}<SelectInput
            value={bitrate}
            onChange={(event) => {
              setBitrate(event.target.value);
              setReview(null);
            }}
            disabled={pending || unknown}
          >
            <option value="64k">{t("audiobookM4bGeneration.64Kbps")}</option>
            <option value="96k">{t("audiobookM4bGeneration.96Kbps")}</option>
            <option value="128k">{t("audiobookM4bGeneration.128Kbps")}</option>
            <option value="192k">{t("audiobookM4bGeneration.192Kbps")}</option>
          </SelectInput>
        </label>
        <Button
          onClick={() => void execute(false)}
          disabled={pending || unknown || !allowed || !actor}
        >
          <UiIcon name="fact_check" /> {pending ? t("audiobookM4bGeneration.checking") : t("audiobookM4bGeneration.reviewGeneration")}
        </Button>
      </div>
      {review && review.actor === actor && (
        <dl className="grid min-w-0 gap-1 text-meta">
          <div>
            <dt className="inline text-ink-3">{t("audiobookM4bGeneration.target")}</dt>
            <dd className="inline break-all">
              {review.value.mode === "desired"
                ? review.value.libraryRoot
                : t("audiobookM4bGeneration.defaultAudiobookLibrary")}
            </dd>
          </div>
          {review.value.mode === "desired" && (
            <div>
              <dt className="inline text-ink-3">{t("audiobookM4bGeneration.audio")}</dt>
              <dd className="inline">
                {audioTierLabel(review.value.audioPolicy.target.tier)} / {review.value.audioPolicy.target.codec}
              </dd>
            </div>
          )}
          <div>
            <dt className="inline text-ink-3">{t("audiobookM4bGeneration.result")}</dt>
            <dd className="inline">
              {t("audiobookM4bGeneration.resultSummary", {
                chapters: chapterCount ?? 0,
                duration: m4bDuration(durationSeconds),
                size: (() => {
                  const bytes = estimateM4bBytes(durationSeconds, review.bitrate);
                  return bytes === null ? t("audiobookM4bGeneration.sizeUnknown") : `≈ ${formatBytes(bytes)}`;
                })(),
              })}
            </dd>
          </div>
          <div>
            <dt className="inline text-ink-3">{t("audiobookM4bGeneration.sources")}</dt>
            <dd className="inline">{t("audiobookM4bGeneration.keepOriginals")}</dd>
          </div>
        </dl>
      )}
      {review?.value.mode === "desired" && !review.value.canGenerate && (
        <p role="status" className="text-meta text-warning">
          {review.value.reason ? applicationDisplayMessage(review.value.reason, review.value.reasonMessage) : null}
        </p>
      )}
      {expired && (
        <p role="status" className="text-meta text-warning">{t("audiobookM4bGeneration.reviewExpired")}</p>
      )}
      {error && (
        <p role="alert" className="text-meta text-danger">
          {error}
        </p>
      )}
      <Button
        variant="primary"
        onClick={() => void execute(true)}
        disabled={pending || unknown || !allowed || !usable}
      >
        <UiIcon name="queue_play_next" /> {pending ? t("audiobookM4bGeneration.working") : t("audiobookM4bGeneration.createM4bAndKeepSources")}
      </Button>
    </div>
  );
}

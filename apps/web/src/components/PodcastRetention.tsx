import { DirtyFormActions } from "./DirtyFormActions.js";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiRequestError, api } from "../lib/api.js";
import { formatBytes, formatDateTime, formatDate } from "../lib/format.js";
import { useDebouncedValue } from "../lib/library-list.js";
import { Button, TextInput, Toggle } from "./ui/index.js";
import { t } from "../i18n/messages.js";

interface RetentionPreview {
  rules: { keepRecent: number | null; maxAgeDays: number | null; listenedOnly: boolean; listenedDays?: number | null };
  downloaded: number;
  favoritesProtected: number;
  candidates: {
    episodeIdentityId: string;
    title: string;
    publishedAt: string | null;
    listened: boolean;
    reasons: ("beyond_keep_recent" | "older_than_max_age" | "listened_days_ago")[];
  }[];
  candidateCount: number;
  /** OM077: total size of the candidates; null when a size is unknown, absent on older servers. */
  candidateBytes?: number | null;
}

/** OM077: a draft "keep recent" value as the preview query wants it; null when not a valid draft. */
export function keepRecentDraft(draft: string | null): number | "none" | null {
  if (draft === null) return null;
  const trimmed = draft.trim();
  if (!trimmed) return "none";
  return /^[0-9]{1,5}$/.test(trimmed) && Number(trimmed) >= 1 ? Number(trimmed) : null;
}

/** OM077: the concrete consequence of a draft "keep recent" value, in one sentence. */
export function keepRecentImpact(preview: Pick<RetentionPreview, "candidateCount" | "candidateBytes">, keep: number | "none"): string {
  if (preview.candidateCount === 0)
    return keep === "none" ? t("podcastRetention.impactNoneUnlimited") : t("podcastRetention.impactNone", { keep });
  const size = typeof preview.candidateBytes === "number" ? formatBytes(preview.candidateBytes) : null;
  const key = keep === "none" ? "podcastRetention.impactUnlimited" : "podcastRetention.impactRemoves";
  return size
    ? t(`${key}Size` as never, { keep, count: preview.candidateCount, size })
    : t(key as never, { keep, count: preview.candidateCount });
}

/** OM077: live preview of an unsaved "keep recent" value; only runs while a valid draft exists. */
export function useKeepRecentImpact(showId: string, draft: string | null, enabled: boolean) {
  const keep = useDebouncedValue(keepRecentDraft(draft), 400);
  const preview = useQuery({
    queryKey: ["podcast-retention-preview", showId, "keep", keep],
    enabled: enabled && keep !== null,
    retry: false,
    staleTime: 10_000,
    queryFn: () =>
      api<RetentionPreview>(
        `/podcasts/${encodeURIComponent(showId)}/retention-preview?keepRecent=${encodeURIComponent(String(keep))}`
      ),
  });
  const current = keepRecentDraft(draft);
  return {
    keep,
    data: keep !== null && keep === current ? preview.data : undefined,
    sentence: keep !== null && keep === current && preview.data ? keepRecentImpact(preview.data, keep) : null,
  };
}

const REASON: Record<string, string> = {
  beyond_keep_recent: "beyond the newest kept",
  older_than_max_age: "older than the maximum age",
};
/** FE091 reasons go through the catalog (the older two keep their established wording above). */
const reasonLabel = (reason: string): string =>
  reason === "listened_days_ago" ? t("fe091.reason") : REASON[reason] ?? reason;

export function describeRetentionPreview(preview: RetentionPreview): string {
  const { rules } = preview;
  if (rules.keepRecent === null && rules.maxAgeDays === null && (rules.listenedDays ?? null) === null)
    return t("podcastRetention.noRetentionRuleIsSet");
  const protectedText = preview.favoritesProtected
    ? t("podcastRetention.favoriteSAreAlwaysKept", { favoritesProtected: preview.favoritesProtected })
    : "";
  return preview.candidateCount
    ? t("podcastRetention.ofDownloadedEpisodeSWould", { candidateCount: preview.candidateCount, downloaded: preview.downloaded, protectedText })
    : t("podcastRetention.noDownloadedEpisodeWouldBe", { protectedText });
}

/** Maximum-age and listened-only retention rules with a read-only preview of their effect. */
export function PodcastRetentionRules({
  showId,
  maxAgeDays,
  listenedOnly,
  listenedDays = null,
  disabled,
}: {
  showId: string;
  maxAgeDays: number | null;
  listenedOnly: boolean;
  /** FE091: remove an episode this many days after it was listened to; null = off */
  listenedDays?: number | null;
  disabled: boolean;
}) {
  const qc = useQueryClient();
  const [age, setAge] = useState<string | null>(null);
  const [listened, setListened] = useState<string | null>(null);
  const listenedValue = listened ?? (listenedDays == null ? "" : String(listenedDays));
  const ageValue = age ?? (maxAgeDays == null ? "" : String(maxAgeDays));
  const [previewOpen, setPreviewOpen] = useState(false);
  const preview = useQuery({
    queryKey: ["podcast-retention-preview", showId],
    enabled: previewOpen,
    retry: false,
    queryFn: () =>
      api<RetentionPreview>(`/podcasts/${encodeURIComponent(showId)}/retention-preview`),
  });
  const save = useMutation({
    mutationFn: (body: { retentionMaxAgeDays?: number | null; retentionListenedOnly?: boolean; retentionListenedDays?: number | null }) =>
      api(`/podcasts/${encodeURIComponent(showId)}`, {
        method: "PATCH",
        body: JSON.stringify(body),
      }),
    onSuccess: () => {
      setAge(null);
      setListened(null);
      void qc.invalidateQueries({ queryKey: ["podcast", showId] });
      void qc.invalidateQueries({ queryKey: ["podcast-retention-preview", showId] });
    },
  });
  return (
    <div className="grid gap-2 text-meta text-ink-2">
      <label className="grid gap-1">{t("podcastRetention.removeEpisodesOlderThanDays")}<div className="flex gap-2">
          <TextInput
            type="number"
            min={1}
            max={36500}
            value={ageValue}
            onChange={(event) => setAge(event.target.value)}
            placeholder={t("podcastRetention.noAgeLimit")}
          />
          <DirtyFormActions dirty={age !== null && age !== (maxAgeDays == null ? "" : String(maxAgeDays))} revision={age} busy={save.isPending} label={t("podcastRetention.removeEpisodesOlderThanDays")} onCancel={() => { setAge(null); save.reset(); }} className="flex flex-wrap gap-2"><Button
            variant="secondary"
            disabled={disabled || save.isPending || age === null}
            onClick={() =>
              save.mutate({ retentionMaxAgeDays: ageValue.trim() ? Number(ageValue) : null })
            }
          >{t("podcastRetention.save")}</Button></DirtyFormActions>
        </div>
      </label>
      <p className="text-meta text-ink-3">{t("podcastRetention.eitherRuleRemovesAnEpisode")}</p>
      <label className="grid gap-1">{t("fe091.label")}<div className="flex gap-2">
          <TextInput
            type="number"
            min={1}
            max={3650}
            value={listenedValue}
            onChange={(event) => setListened(event.target.value)}
            placeholder={t("fe091.off")}
          />
          <DirtyFormActions dirty={listened !== null && listened !== (listenedDays == null ? "" : String(listenedDays))} revision={listened} busy={save.isPending} label={t("fe091.label")} onCancel={() => { setListened(null); save.reset(); }} className="flex flex-wrap gap-2"><Button
            variant="secondary"
            disabled={disabled || save.isPending || listened === null}
            onClick={() =>
              save.mutate({ retentionListenedDays: listenedValue.trim() ? Number(listenedValue) : null })
            }
          >{t("podcastRetention.save")}</Button></DirtyFormActions>
        </div>
      </label>
      <p className="text-meta text-ink-3">{t("fe091.hint")}</p>
      <Toggle
        id={`podcast-listened-only-${showId}`}
        label={t("podcastRetention.onlyRemoveListenedEpisodes")}
        checked={listenedOnly}
        onChange={(value) => save.mutate({ retentionListenedOnly: value })}
        disabled={disabled || save.isPending}
      />
      {save.isError && (
        <p role="alert" className="text-danger">
          {save.error instanceof ApiRequestError ? save.error.message : t("podcastRetention.savingFailed")}
        </p>
      )}
      <div>
        <Button
          variant="ghost"
          onClick={() => (previewOpen ? void preview.refetch() : setPreviewOpen(true))}
          disabled={preview.isFetching}
        >
          {preview.isFetching ? t("podcastRetention.checking") : t("podcastRetention.previewRetention")}
        </Button>
      </div>
      {preview.isError && (
        <p role="alert" className="text-danger">{t("podcastRetention.theRetentionPreviewCouldNot")}</p>
      )}
      {preview.data && (
        <div role="status">
          <p className="text-ink">{describeRetentionPreview(preview.data)}</p>
          {preview.data.candidates.length > 0 && (
            <ul className="mt-1 space-y-0.5 text-meta">
              {preview.data.candidates.map((candidate) => (
                <li key={candidate.episodeIdentityId} className="break-words">
                  {candidate.title}
                  {candidate.publishedAt
                    ? ` · ${formatDateTime(candidate.publishedAt)}`
                    : ""} · {candidate.reasons.map(reasonLabel).join(", ")}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

/** Favorite (never removed by retention) and listened toggles for one episode. */
export function PodcastEpisodeKeep({
  showId,
  episodeId,
  title,
  favorite,
  listened,
  disabled,
  onChanged,
}: {
  showId: string;
  episodeId: string;
  title: string;
  favorite: boolean;
  listened: boolean;
  disabled: boolean;
  onChanged: () => void;
}) {
  const toggle = useMutation({
    mutationFn: (input: { flag: "favorite" | "listened"; value: boolean }) =>
      api(
        `/podcasts/${encodeURIComponent(showId)}/episodes/${encodeURIComponent(episodeId)}/${input.flag}`,
        { method: "POST", body: JSON.stringify({ [input.flag]: input.value }) }
      ),
    onSuccess: onChanged,
  });
  return (
    <>
      <Button
        variant="ghost"
        aria-pressed={favorite}
        aria-label={`${favorite ? "Unfavorite" : "Favorite"} ${title}`}
        disabled={disabled || toggle.isPending}
        onClick={() => toggle.mutate({ flag: "favorite", value: !favorite })}
      >
        {favorite ? t("podcastRetention.favorite") : t("podcastRetention.favorite2")}
      </Button>
      <Button
        variant="ghost"
        aria-pressed={listened}
        aria-label={t("podcastRetention.markAs", { title, value: listened ? t("podcastRetention.unlistened") : t("podcastRetention.listened") })}
        disabled={disabled || toggle.isPending}
        onClick={() => toggle.mutate({ flag: "listened", value: !listened })}
      >
        {listened ? t("podcastRetention.listened2") : t("podcastRetention.markListened")}
      </Button>
    </>
  );
}

/**
 * The feed replaced this episode's enclosure after it was downloaded. The file is never replaced
 * automatically: keep the downloaded version, or use "Get revised version" (the file is recycled
 * and the revision downloads; the episode stays monitored).
 */
export function PodcastEpisodeRevision({
  showId,
  episodeId,
  title,
  detectedAt,
  disabled,
  onChanged,
}: {
  showId: string;
  episodeId: string;
  title: string;
  detectedAt: string;
  disabled: boolean;
  onChanged: () => void;
}) {
  const dismiss = useMutation({
    mutationFn: () =>
      api(
        `/podcasts/${encodeURIComponent(showId)}/episodes/${encodeURIComponent(episodeId)}/revision/dismiss`,
        { method: "POST" }
      ),
    onSuccess: onChanged,
  });
  return (
    <>
      <span className="self-center text-meta text-warning">{t("podcastRetention.revisedInFeed", { slice: formatDate(detectedAt) })}
      </span>
      <Button
        variant="ghost"
        aria-label={t("podcastRetention.keepTheDownloadedVersionOf", { title })}
        disabled={disabled || dismiss.isPending}
        onClick={() => dismiss.mutate()}
      >{t("podcastRetention.keepThisVersion")}</Button>
      {dismiss.isError && (
        <span role="alert" className="basis-full text-meta text-danger">
          {dismiss.error.message}
        </span>
      )}
    </>
  );
}

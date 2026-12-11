import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiRequestError, api } from "../lib/api.js";
import { invalidateVideoMonitoring } from "../lib/video-monitoring-cache.js";
import { Button, FormField, SelectInput } from "./ui/index.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import {
  REAPPLY_MODES,
  SPECIALS_OPTIONS,
  type ReapplyMode,
  type SpecialsChoice,
} from "../lib/library-mass-edit.js";
import { t } from "../i18n/messages.js";

type Mode = ReapplyMode;

interface Review {
  mode: Mode;
  specials: SpecialsChoice;
  episodes: number;
  toMonitor: number;
  toUnmonitor: number;
  unmonitoredWithFiles: number;
  seasonChanges: { season: number; monitored: boolean }[];
  sampleMonitor: { id: string; code: string; title: string | null }[];
  sampleUnmonitor: { id: string; code: string; title: string | null }[];
  revision: string;
  reviewToken: string;
}

export function describeReapply(
  review: Pick<Review, "toMonitor" | "toUnmonitor" | "unmonitoredWithFiles" | "episodes"> & {
    specials?: SpecialsChoice;
  }
): string {
  if (!review.toMonitor && !review.toUnmonitor)
    return t("seriesMonitoringReapply.nothingChangesAllEpisodeS", { episodes: review.episodes });
  return t("residual.value0_episode_s_will_be_monitored_and_value1_unmoni_47a6fa", { value0: review.toMonitor, value1: review.toUnmonitor, value2: review.unmonitoredWithFiles
      ? t("residual.value0_of_them_have_files_which_stay_on_disk_70f4b5", { value0: review.unmonitoredWithFiles })
      : "", value3: review.specials && review.specials !== "keep" ? "" : t("residual.specials_are_not_changed_aded1c") });
}

/** Reviewed reapplication of a monitor mode to a Series' existing regular-season episodes. */
export function SeriesMonitoringReapply({
  seriesId,
  disabled,
}: {
  seriesId: string;
  disabled: boolean;
}) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<Mode>("all");
  const [specials, setSpecials] = useState<SpecialsChoice>("keep");
  const review = useQuery({
    queryKey: ["series-monitoring-review", seriesId, mode, specials],
    enabled: open,
    retry: false,
    queryFn: () =>
      api<Review>(
        `/series/${encodeURIComponent(seriesId)}/monitoring-review?mode=${mode}&specials=${specials}`
      ),
  });
  const apply = useMutation({
    mutationFn: (current: Review) =>
      api<{ monitored: number; unmonitored: number }>(
        `/series/${encodeURIComponent(seriesId)}/monitoring-apply`,
        {
          method: "POST",
          body: JSON.stringify({
            version: 1,
            mode: current.mode,
            specials: current.specials,
            expectedRevision: current.revision,
            reviewToken: current.reviewToken,
          }),
        }
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["series-monitoring-review", seriesId] });
      void invalidateVideoMonitoring(qc, "series", seriesId);
    },
  });
  const data = review.data;
  const changes = data ? data.toMonitor + data.toUnmonitor + data.seasonChanges.length : 0;
  return (
    <>
      <Button variant="secondary" onClick={() => setOpen(true)} disabled={disabled}>{t("seriesMonitoringReapply.reapplyMonitoring")}</Button>
      <WorkspaceDialog
        open={open}
        onClose={() => {
          setOpen(false);
          apply.reset();
        }}
        title={t("seriesMonitoringReapply.reapplyMonitoring2")}
        width="xl"
        closeDisabled={apply.isPending}
      >
        <div className="space-y-3 text-ui text-ink-2">
          <FormField label={t("seriesMonitoringReapply.monitor")} htmlFor="reapply-mode">
            <SelectInput
              id="reapply-mode"
              value={mode}
              onChange={(event) => {
                setMode(event.target.value as Mode);
                apply.reset();
              }}
            >
              {REAPPLY_MODES().map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </SelectInput>
          </FormField>
          <FormField label={t("seriesMonitoringReapply.specialsSeason0")} htmlFor="reapply-specials">
            <SelectInput
              id="reapply-specials"
              value={specials}
              onChange={(event) => {
                setSpecials(event.target.value as SpecialsChoice);
                apply.reset();
              }}
            >
              {SPECIALS_OPTIONS().map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </SelectInput>
          </FormField>
          {review.isPending && <p role="status">{t("seriesMonitoringReapply.checkingEpisodes")}</p>}
          {review.isError && (
            <p role="alert" className="text-danger">
              {review.error instanceof ApiRequestError
                ? review.error.message
                : t("seriesMonitoringReapply.theChangeCouldNotBe")}
            </p>
          )}
          {data && (
            <div role="status" className="space-y-2">
              <p className="text-ink">{describeReapply(data)}</p>
              {data.sampleUnmonitor.length > 0 && (
                <p>{(Boolean(data.toUnmonitor > data.sampleUnmonitor.length) ? t("seriesMonitoringReapply.unmonitor", { map: data.sampleUnmonitor.map((e) => e.code).join(", ") }) : t("seriesMonitoringReapply.unmonitor2", { map: data.sampleUnmonitor.map((e) => e.code).join(", ") }))}
                </p>
              )}
              {data.sampleMonitor.length > 0 && (
                <p>{(Boolean(data.toMonitor > data.sampleMonitor.length) ? t("seriesMonitoringReapply.monitor2", { map: data.sampleMonitor.map((e) => e.code).join(", ") }) : t("seriesMonitoringReapply.monitor3", { map: data.sampleMonitor.map((e) => e.code).join(", ") }))}
                </p>
              )}
            </div>
          )}
          {apply.isError && (
            <p role="alert" className="text-danger">
              {apply.error instanceof ApiRequestError
                ? apply.error.message
                : t("seriesMonitoringReapply.theChangeFailed")}
            </p>
          )}
          {apply.isSuccess && (
            <p role="status" className="text-success">{t("seriesMonitoringReapply.appliedMonitoredUnmonitored", { monitored: apply.data.monitored, unmonitored: apply.data.unmonitored })}</p>
          )}
          <div className="flex justify-end">
            <Button
              variant="primary"
              disabled={!data || changes === 0 || apply.isPending || apply.isSuccess}
              onClick={() => data && apply.mutate(data)}
            >
              {apply.isPending ? t("seriesMonitoringReapply.applying") : t("seriesMonitoringReapply.applyMonitoring")}
            </Button>
          </div>
        </div>
      </WorkspaceDialog>
    </>
  );
}

import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { MovieSearchWindowStatus } from "./MovieSearchWindowStatus.js";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { useSession } from "../auth.js";
import {
  availabilityChoiceDate,
  availabilitySummary,
  LEGACY_MINIMUM_AVAILABILITY,
  MINIMUM_AVAILABILITY_OPTIONS,
  type MinimumAvailability,
  type MovieAvailability,
} from "../lib/movie-availability.js";
import { Button, SectionLabel } from "./ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { onRovingKeyDown, rovingTabStop } from "../lib/roving-group.js";

const CHOICE_HINT: Record<MinimumAvailability, () => string> = {
  announced: () => t("availability.choice.announced"),
  in_cinemas: () => t("availability.choice.inCinemas"),
  released: () => t("availability.choice.released"),
};

/**
 * Per-movie minimum availability: when a monitored movie becomes wanted and searched. Each choice
 * shows what it means for this movie (FS044); a movie still on the pre-0131 rule offers a one-step
 * move to release dates, for itself or for every movie on that rule (FS043).
 */
export function MovieAvailabilityControl({
  movieId,
  availability,
}: {
  movieId: string;
  availability: (MovieAvailability & { legacyCount?: number }) | null;
}) {
  const qc = useQueryClient();
  const session = useSession();
  const mode = useObserveMode();
  const [error, setError] = useState<string | null>(null);
  const [confirmBulk, setConfirmBulk] = useState(false);
  const [bulkDone, setBulkDone] = useState<number | null>(null);
  const save = useMutation({
    mutationFn: (minimumAvailability: MinimumAvailability) =>
      api(`/movies/${movieId}`, {
        method: "PATCH",
        body: JSON.stringify({ minimumAvailability }),
      }),
    onSuccess: async () => {
      setError(null);
      await qc.invalidateQueries({ queryKey: ["movie", movieId] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : t("residual.saving_failed_18d8b1")),
  });
  const convertAll = useMutation({
    mutationFn: () =>
      api<{ updated: number }>("/movies/minimum-availability/legacy", {
        method: "POST",
        body: JSON.stringify({ minimumAvailability: "released" }),
      }),
    onSuccess: async (result) => {
      setError(null);
      setConfirmBulk(false);
      setBulkDone(result.updated);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["movie"] }),
        qc.invalidateQueries({ queryKey: ["movies"] }),
      ]);
    },
    onError: (e) => setError(e instanceof Error ? e.message : t("residual.saving_failed_18d8b1")),
  });
  if (!availability) return null;
  const disabled =
    session.data?.user.role !== "admin" ||
    !mode.isSuccess ||
    mode.data.observe ||
    save.isPending ||
    convertAll.isPending;
  const legacy = availability.minimumAvailability === LEGACY_MINIMUM_AVAILABILITY;
  const tabStop = rovingTabStop(MINIMUM_AVAILABILITY_OPTIONS.map((entry) => entry.value === availability.minimumAvailability));
  const others = Math.max(0, (availability.legacyCount ?? 1) - 1);
  return (
    <section className="mt-8" aria-label={t("movieAvailabilityControl.availability")}>
      <SectionLabel as="h2">{t("movieAvailabilityControl.availability")}</SectionLabel>
      <p className="mt-2 text-ui text-ink-2" data-testid="movie-availability-summary">
        {availabilitySummary(availability)}
      </p>
      <MovieSearchWindowStatus window={availability.searchWindow} />
      <Link to="/policy" hash="movie-search-window" className="mt-1 inline-flex min-h-8 items-center text-meta text-accent underline">{t("movieWindow.policyLink")}</Link>
      {legacy ? (
        // AU-E05: every migrated film carries this setting, so it reads as a quiet note, not a warning on each page
        <div className="mt-3 grid max-w-3xl gap-2 rounded-panel border border-rule bg-raised p-3 text-ui">
          <p>{t("availability.legacy.hint")}</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="primary" disabled={disabled} onClick={() => save.mutate("released")}>
              {t("availability.legacy.convertOne")}
            </Button>
            {others > 0 && !confirmBulk ? (
              <Button disabled={disabled} onClick={() => setConfirmBulk(true)}>
                {t("availability.legacy.convertAll", { count: others + 1 })}
              </Button>
            ) : null}
          </div>
          {confirmBulk ? (
            <div role="alert" className="flex flex-wrap items-center gap-2 text-meta">
              <span>{t("availability.legacy.confirmAll", { count: others + 1 })}</span>
              <Button variant="primary" disabled={disabled} onClick={() => convertAll.mutate()}>
                {t("availability.legacy.confirmAllButton")}
              </Button>
              <Button variant="ghost" onClick={() => setConfirmBulk(false)}>
                {t("common.cancel")}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {bulkDone !== null ? (
        <p role="status" className="mt-2 text-meta text-ink-2">
          {t("availability.legacy.convertedAll", { count: bulkDone })}
        </p>
      ) : null}
      <div
        role="radiogroup"
        onKeyDown={(event) => onRovingKeyDown(event, true)}
        aria-label={t("movieAvailabilityControl.minimumAvailability")}
        className="mt-3 grid max-w-3xl gap-2 sm:grid-cols-3"
      >
        {MINIMUM_AVAILABILITY_OPTIONS.map((option, index) => {
          const checked = availability.minimumAvailability === option.value;
          const choice = availability.choices?.find((c) => c.minimumAvailability === option.value);
          return (
            <Button
              key={option.value}
              role="radio"
              data-roving=""
              tabIndex={index === tabStop ? 0 : -1}
              aria-checked={checked}
              disabled={disabled}
              onClick={() => {
                if (!checked) save.mutate(option.value);
              }}
              className={`grid h-full content-start justify-items-start gap-0.5 whitespace-normal text-left ${checked ? "border-accent bg-accent-muted/30" : ""}`}
            >
              <span className="font-medium text-ink">{option.label}</span>
              <span className="text-meta text-ink-3">{CHOICE_HINT[option.value]()}</span>
              {choice ? (
                <span className="text-meta text-ink-2">{availabilityChoiceDate(choice)}</span>
              ) : null}
            </Button>
          );
        })}
      </div>
      {mode.data?.observe ? (
        <p className="mt-1 text-meta text-ink-3">{t("movieAvailabilityControl.observeModeChangesAreDisabled")}</p>
      ) : null}
      {error ? (
        <p role="alert" className="mt-1 text-meta text-danger">
          {error}
        </p>
      ) : null}
    </section>
  );
}

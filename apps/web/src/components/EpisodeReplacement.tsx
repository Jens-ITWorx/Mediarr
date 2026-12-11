import { useId, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { useObserveMode } from "../lib/observe-mode.js";
import {
  EPISODE_REPLACEMENT_REASONS,
  episodeReplacementOutcome,
  isEpisodeReplacementReason,
  type EpisodeReplacementReason,
} from "../lib/episode-replacement.js";
import { t } from "../i18n/messages.js";
import { Button, FormField, SelectInput, TextInput } from "./ui/index.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";

/**
 * FS092 — "Replace" on an episode that has a file: pick a reason, the bad release is blocked with
 * that reason and a new search runs. The current file stays until a better release is imported.
 */
export function EpisodeReplacement({
  seriesId,
  episodeId,
  label,
  compact = false,
}: {
  seriesId: string;
  episodeId: string;
  label: string;
  compact?: boolean;
}) {
  const session = useSession();
  const mode = useObserveMode();
  const qc = useQueryClient();
  const fieldId = useId();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<EpisodeReplacementReason>("damaged");
  const [note, setNote] = useState("");
  const replace = useMutation({
    mutationFn: () =>
      api<unknown>(`/series/${seriesId}/episodes/${episodeId}/replacement`, {
        method: "POST",
        body: JSON.stringify({ reason, ...(note.trim() ? { note: note.trim() } : {}) }),
      }),
    onSettled: () => {
      const ref = `episode:${episodeId}`;
      void qc.invalidateQueries({ queryKey: ["attempts", ref] });
      void qc.invalidateQueries({ queryKey: ["decisions", ref] });
      void qc.invalidateQueries({ queryKey: ["media-history", ref] });
    },
  });
  if (session.data?.user.role !== "admin") return null;
  const blocked = !mode.mutationsAllowed;
  const outcome = replace.isSuccess ? episodeReplacementOutcome(replace.data) : null;
  const close = () => {
    setOpen(false);
    replace.reset();
  };
  return (
    <>
      <Button
        variant="ghost"
        className={compact ? "px-2 text-meta" : ""}
        aria-label={t("episodeReplacement.openFor", { label })}
        onClick={() => setOpen(true)}
      >
        {t("episodeReplacement.action")}
      </Button>
      <WorkspaceDialog
        open={open}
        onClose={close}
        width="lg"
        {...{ title: t("episodeReplacement.title", { label }) }}
        description={t("episodeReplacement.description")}
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" onClick={close}>
              {replace.isSuccess ? t("episodeReplacement.close") : t("episodeReplacement.cancel")}
            </Button>
            {!replace.isSuccess && (
              <Button
                variant="primary"
                disabled={blocked || replace.isPending}
                onClick={() => replace.mutate()}
              >
                {replace.isPending ? t("episodeReplacement.working") : t("episodeReplacement.confirm")}
              </Button>
            )}
          </div>
        }
      >
        <div className="grid gap-3">
          <FormField label={t("episodeReplacement.reason")} htmlFor={`${fieldId}-reason`}>
            <SelectInput
              id={`${fieldId}-reason`}
              value={reason}
              disabled={replace.isPending || replace.isSuccess}
              onChange={(event) => {
                if (isEpisodeReplacementReason(event.target.value)) setReason(event.target.value);
              }}
            >
              {EPISODE_REPLACEMENT_REASONS.map((value) => (
                <option key={value} value={value}>
                  {t(`episodeReplacement.reason.${value}`)}
                </option>
              ))}
            </SelectInput>
          </FormField>
          <FormField label={t("episodeReplacement.note")} htmlFor={`${fieldId}-note`}>
            <TextInput
              id={`${fieldId}-note`}
              value={note}
              maxLength={300}
              disabled={replace.isPending || replace.isSuccess}
              onChange={(event) => setNote(event.target.value)}
            />
          </FormField>
          <p className="text-meta text-ink-3">{t("episodeReplacement.keepsFile")}</p>
          {blocked && (
            <p role="status" className="text-meta text-warning">
              {t("episodeReplacement.observe")}
            </p>
          )}
          {replace.isError && (
            <p role="alert" className="text-meta text-danger">
              {replace.error.message}
            </p>
          )}
          {outcome && (
            <div role="status" className="grid gap-1 text-meta text-ink-2">
              <p>
                {outcome.blockedTitle
                  ? t("episodeReplacement.blocked", { title: outcome.blockedTitle })
                  : t("episodeReplacement.nothingBlocked")}
              </p>
              <p>{outcome.grabbed ? t("episodeReplacement.grabbed") : t("episodeReplacement.noGrab")}</p>
            </div>
          )}
        </div>
      </WorkspaceDialog>
    </>
  );
}

import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import {
  DEFAULT_RELAXATION_HOURS,
  RELAXATION_HOURS,
  readRelaxationOptions,
  relaxationEffect,
  relaxationReasonKey,
  relaxationStatusKey,
  relaxationSupported,
} from "../lib/quality-relaxation.js";
import { confirmAction } from "./ConfirmHost.js";
import { Button, FormField, QueryErrorState, SelectInput, StateChip, type StateTone } from "./ui/index.js";

const STATUS_TONE: Record<string, StateTone> = {
  pending: "info",
  grabbed: "success",
  no_result: "warning",
  expired: "neutral",
  refused: "neutral",
};

/**
 * OP082 — "re-search with a temporarily lower quality" for ONE item. Closed by default so the page
 * fires no extra request; opening it reads the item's profile, the qualities that may be accepted
 * once, and the item's earlier exceptions. The profile itself is never changed.
 */
export function QualityRelaxation({
  resourceRef,
  representation,
  scope,
  allowed,
  onQueued,
}: {
  resourceRef: string | null;
  representation: string | null;
  scope: readonly unknown[];
  /** effectful actions only while Observe is known off and the viewer is an administrator */
  allowed: boolean;
  onQueued: (message: string) => void;
}) {
  const qc = useQueryClient();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [quality, setQuality] = useState("");
  const [hours, setHours] = useState<number>(DEFAULT_RELAXATION_HOURS);
  const key = ["recovery", "quality-relaxation", resourceRef, representation, ...scope];
  const options = useQuery({
    queryKey: key,
    enabled: open && relaxationSupported(resourceRef),
    retry: false,
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams({ resourceRef: resourceRef! });
      if (representation) params.set("representation", representation);
      return readRelaxationOptions(await api<unknown>(`/recovery/quality-relaxation?${params}`, { signal }));
    },
  });
  const create = useMutation({
    retry: false,
    mutationFn: async (vars: { quality: string; hours: number }) =>
      api<{ expiresAt: string }>("/recovery/quality-relaxation", {
        method: "POST",
        body: JSON.stringify({ resourceRef, representation, quality: vars.quality, hours: vars.hours }),
      }),
    onSuccess: (receipt, vars) => {
      onQueued(t("qualityRelax.queued", { quality: vars.quality, until: formatDateTime(receipt.expiresAt) }));
      void qc.invalidateQueries({ queryKey: key, exact: true });
    },
  });
  if (!relaxationSupported(resourceRef)) return null;
  const data = options.data;
  const chosen = data?.choices.includes(quality) ? quality : (data?.choices[0] ?? "");

  return (
    <div className="grid gap-2">
      <Button variant="ghost" aria-expanded={open} aria-controls={`${id}-panel`} onClick={() => setOpen((value) => !value)}>
        {t("qualityRelax.toggle")}
      </Button>
      {open && (
        <section id={`${id}-panel`} aria-label={t("qualityRelax.title")} className="grid gap-2 rounded-control border border-rule p-2">
          <p className="text-ink-2">{t("qualityRelax.intro")}</p>
          {options.isPending && <p role="status" className="text-ink-3">{t("common.loading")}</p>}
          {options.isError && <QueryErrorState error={options.error} onRetry={() => void options.refetch()} code="QUALITY_RELAXATION_UNAVAILABLE" />}
          {data && (
            <>
              {data.profile && (
                <p className="text-ink-2">
                  {t("qualityRelax.profile", {
                    name: data.profile.name ?? t("qualityRelax.profileUnnamed"),
                    allowed: data.profile.allowed.join(", "),
                    cutoff: data.profile.cutoff,
                  })}
                </p>
              )}
              {!data.eligible && data.reason && <p className="text-ink-3">{t(relaxationReasonKey(data.reason))}</p>}
              {data.eligible && (
                <div className="grid gap-2 sm:grid-cols-2">
                  <FormField label={t("qualityRelax.quality")} htmlFor={`${id}-quality`}>
                    <SelectInput id={`${id}-quality`} value={chosen} onChange={(event) => setQuality(event.target.value)}>
                      {data.choices.map((choice) => (
                        <option key={choice} value={choice}>{choice}</option>
                      ))}
                    </SelectInput>
                  </FormField>
                  <FormField label={t("qualityRelax.window")} htmlFor={`${id}-hours`} hint={t("qualityRelax.windowHint")}>
                    <SelectInput id={`${id}-hours`} value={String(hours)} onChange={(event) => setHours(Number(event.target.value))}>
                      {RELAXATION_HOURS.map((value) => (
                        <option key={value} value={value}>{t("qualityRelax.hours", { hours: value })}</option>
                      ))}
                    </SelectInput>
                  </FormField>
                </div>
              )}
              {data.eligible && chosen && <p className="text-ink-2">{relaxationEffect(data, chosen, hours)}</p>}
              {data.eligible && (
                <div>
                  <Button
                    variant="secondary"
                    disabled={!allowed || !chosen || create.isPending || options.isFetching}
                    onClick={async () => {
                      if (await confirmAction(relaxationEffect(data, chosen, hours), { confirmLabel: t("qualityRelax.confirm") }))
                        create.mutate({ quality: chosen, hours });
                    }}
                  >
                    {t("qualityRelax.submit")}
                  </Button>
                  {!allowed && <p className="mt-1 text-meta text-ink-3">{t("qualityRelax.notAllowed")}</p>}
                </div>
              )}
              {create.isError && <p role="alert" className="text-danger">{create.error.message}</p>}
              {data.history.length > 0 && (
                <div>
                  <p className="font-medium text-ink-2">{t("qualityRelax.history")}</p>
                  <ul className="mt-1 grid gap-1">
                    {data.history.map((entry) => (
                      <li key={entry.id} className="flex flex-wrap items-center gap-2">
                        <StateChip tone={STATUS_TONE[entry.status] ?? "neutral"}>{t(relaxationStatusKey(entry.status))}</StateChip>
                        <span className="text-ink-2">{entry.extraQuality}</span>
                        <span className="text-ink-3">{formatDateTime(entry.createdAt)}</span>
                        {entry.outcome && <span className="text-ink-3 [overflow-wrap:anywhere]">{entry.outcome}</span>}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          )}
        </section>
      )}
    </div>
  );
}

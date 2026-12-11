import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { canOperate, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { Button } from "./ui/index.js";
import { t } from "../i18n/messages.js";

interface TdarrState {
  configured: boolean;
  eligible: boolean;
  reason: string;
  derivations: { id: string; state: string; error: string | null; created_at: string }[];
}

function SlotRow({
  movieId,
  slot,
  disabled,
}: {
  movieId: string;
  slot: string;
  disabled: boolean;
}) {
  const qc = useQueryClient();
  const base = `/library/movie/${encodeURIComponent(movieId)}/representations/${encodeURIComponent(slot)}/tdarr`;
  const key = ["tdarr-version", movieId, slot];
  const state = useQuery({ queryKey: key, queryFn: () => api<TdarrState>(base) });
  const request = useMutation({
    mutationFn: () => api<{ jobId: string }>(base, { method: "POST" }),
    onSettled: () => void qc.invalidateQueries({ queryKey: key }),
  });
  if (!state.data?.configured) return null;
  const last = state.data.derivations[0];
  return (
    <li className="grid gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{slot}</span>
        <Button
          disabled={disabled || !state.data.eligible || request.isPending}
          onClick={() => request.mutate()}
        >
          {request.isPending ? t("tdarrVersions.queueing") : t("tdarrVersions.makeWithTdarr")}
        </Button>
        {!state.data.eligible && <span className="text-ink-3">{state.data.reason}</span>}
      </div>
      {last && (
        <span className="text-meta text-ink-3">{t("tdarrVersions.last", { state: last.state, value: last.error ? ` — ${last.error}` : "" })}
        </span>
      )}
      {request.error && <span role="alert">{request.error.message}</span>}
    </li>
  );
}

/**
 * Tdarr-generated secondary versions for one movie (TODO 49). Loads only when opened; slots without
 * a Tdarr configuration are hidden.
 */
export function TdarrVersions({
  movieId,
  slots,
  observe,
}: {
  movieId: string;
  slots: string[];
  observe: boolean;
}) {
  const session = useSession();
  const [open, setOpen] = useState(false);
  if (!canOperate(session.data?.user.role) || slots.length === 0) return null;
  return (
    <details
      className="mt-3 rounded-panel border border-rule p-3 text-sm"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-semibold">{t("tdarrVersions.tdarrVersions")}</summary>
      {open && (
        <ul className="mt-2 grid gap-2 text-ui">
          {slots.map((slot) => (
            <SlotRow key={slot} movieId={movieId} slot={slot} disabled={observe} />
          ))}
          <li className="text-meta text-ink-3">{t("tdarrVersions.onlySlotsWithATdarr")}</li>
        </ul>
      )}
    </details>
  );
}

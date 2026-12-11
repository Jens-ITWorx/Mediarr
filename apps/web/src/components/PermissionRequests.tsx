import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import {
  opensPermissionPanel,
  PERMISSION_REQUESTS_ANCHOR,
  requestOutcome,
  type PermissionRequestAction,
  type PermissionRequestView,
} from "../lib/permission-requests.js";
import { t } from "../i18n/messages.js";
import { Button, SectionLabel, StateChip, type StateTone } from "./ui/index.js";

const STATUS_TONE: Record<PermissionRequestView["status"], StateTone> = {
  pending: "info",
  approved: "success",
  denied: "neutral",
};

function statusLabel(status: PermissionRequestView["status"]): string {
  return t(status === "pending" ? "permissionRequests.pending" : status === "approved" ? "permissionRequests.approved" : "permissionRequests.denied");
}

/**
 * SN099: next to a button the member's role blocks. One tap sends the request to the administrator;
 * the answer is read only when the member asks for it (no request on page load).
 */
export function AskAdminButton({
  action,
  label,
  resourceRef,
}: {
  action: PermissionRequestAction;
  label: string;
  resourceRef?: string | null | undefined;
}) {
  const ask = useMutation({
    mutationFn: () =>
      api<{ id: string; status: "pending" }>("/permission-requests", {
        method: "POST",
        body: JSON.stringify({ action, label, resourceRef: resourceRef ?? null }),
      }),
  });
  const [checking, setChecking] = useState(false);
  const mine = useQuery({
    queryKey: ["permission-requests", "mine"],
    queryFn: () => api<{ requests: PermissionRequestView[] }>("/permission-requests/mine"),
    enabled: checking && ask.isSuccess,
  });
  if (ask.isSuccess) {
    const outcome = mine.data ? requestOutcome(mine.data.requests, ask.data.id) : null;
    return (
      <span className="inline-flex flex-wrap items-center gap-2 text-meta text-ink-2" role="status">
        {outcome && outcome !== "pending" ? statusLabel(outcome) : t("permissionRequests.sent")}
        <Button
          variant="ghost"
          onClick={() => {
            setChecking(true);
            void mine.refetch();
          }}
        >
          {t("permissionRequests.checkAnswer")}
        </Button>
      </span>
    );
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Button variant="ghost" disabled={ask.isPending} onClick={() => ask.mutate()}>
        {t("permissionRequests.ask")}
      </Button>
      {ask.isError && (
        <span role="alert" className="text-meta text-danger">
          {ask.error.message}
        </span>
      )}
    </span>
  );
}

/**
 * SN099: the administrator's answers. Folded until opened (or until an Attention link points here),
 * so the page does not read it on every visit. Allowing records the answer only: carry the action out
 * yourself.
 */
export function PermissionRequestsPanel({ disabled, disabledReason }: { disabled: boolean; disabledReason: string }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(() => typeof window !== "undefined" && opensPermissionPanel(window.location.hash));
  useEffect(() => {
    const follow = () => {
      if (opensPermissionPanel(window.location.hash)) setOpen(true);
    };
    window.addEventListener("hashchange", follow);
    return () => window.removeEventListener("hashchange", follow);
  }, []);
  const requests = useQuery({
    queryKey: ["permission-requests", "admin"],
    queryFn: () => api<{ requests: PermissionRequestView[] }>("/permission-requests"),
    enabled: open,
  });
  const decide = useMutation({
    mutationFn: (input: { id: string; decision: "approve" | "deny" }) =>
      api(`/permission-requests/${encodeURIComponent(input.id)}/decision`, {
        method: "POST",
        body: JSON.stringify({ decision: input.decision }),
      }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["permission-requests", "admin"] }),
  });
  const rows = requests.data?.requests ?? [];
  return (
    <section id={PERMISSION_REQUESTS_ANCHOR} aria-labelledby="permission-requests-heading" className="mt-8 scroll-mt-6">
      <SectionLabel
        trailing={
          <Button variant="ghost" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
            {open ? t("permissionRequests.hide") : t("permissionRequests.show")}
          </Button>
        }
      >
        <span id="permission-requests-heading">{t("permissionRequests.title")}</span>
      </SectionLabel>
      {open && (
        <div className="grid gap-2">
          <p className="text-meta text-ink-3">{t("permissionRequests.hint")}</p>
          {disabled && <p className="text-meta text-warning">{disabledReason}</p>}
          {requests.isPending ? (
            <p role="status" className="text-meta text-ink-3">{t("common.loading")}</p>
          ) : requests.isError ? (
            <p role="alert" className="text-meta text-danger">{t("permissionRequests.loadFailed")}</p>
          ) : rows.length === 0 ? (
            <p className="text-meta text-ink-3">{t("permissionRequests.empty")}</p>
          ) : (
            <ul className="divide-y divide-rule">
              {rows.map((row) => (
                <li key={row.id} className="flex flex-wrap items-center gap-3 py-2">
                  <StateChip tone={STATUS_TONE[row.status]}>{statusLabel(row.status)}</StateChip>
                  <span className="min-w-0 text-ui">
                    {t("permissionRequests.line", { who: row.requester ?? t("permissionRequests.unknownMember"), label: row.label })}
                  </span>
                  <span className="text-meta text-ink-3">{formatDateTime(row.createdAt)}</span>
                  {row.status === "pending" && (
                    <span className="ml-auto flex gap-2">
                      <Button
                        variant="secondary"
                        disabled={disabled || decide.isPending}
                        onClick={() => decide.mutate({ id: row.id, decision: "approve" })}
                      >
                        {t("permissionRequests.allow")}
                      </Button>
                      <Button
                        variant="ghost"
                        disabled={disabled || decide.isPending}
                        onClick={() => decide.mutate({ id: row.id, decision: "deny" })}
                      >
                        {t("permissionRequests.refuse")}
                      </Button>
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
          {decide.isError && (
            <p role="alert" className="text-meta text-danger">
              {decide.error.message}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

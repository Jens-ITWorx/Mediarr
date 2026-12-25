import { Button } from "./ui/index.js";
import type { SettingsChange } from "../lib/settings-change-review.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { settingsChangeReview, reviewRevision } from "../lib/settings-change-review.js";

/** Compact confirmation using the app's existing dialog primitives and tokens. */
export function SettingsChangeReview({
  changes,
  onConfirm,
  onCancel,
  title,
  confirmLabel,
  cancelLabel,
  unchangedLabel,
  notice,
}: {
  changes: SettingsChange[];
  onConfirm: () => void;
  onCancel: () => void;
  title: string;
  confirmLabel: string;
  cancelLabel: string;
  unchangedLabel: string;
  notice?: string | undefined;
}) {
  return (
    <WorkspaceDialog
      open
      onClose={onCancel}
      title={title}
      width="xl"
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button onClick={onCancel}>{cancelLabel}</Button>
          <Button variant="primary" disabled={!changes.length} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </div>
      }
    >
      {notice && <p className="text-ui text-warning">{notice}</p>}
      <ul className="mt-4 max-h-[55dvh] divide-y divide-rule overflow-auto">
        {changes.map((change, index) => (
          <li
            key={`${change.field}-${index}`}
            className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-3 py-3 text-ui"
          >
            <strong className="min-w-0 break-words">{change.field}</strong>
            <span className="min-w-0 break-all">
              <span>{change.oldValue}</span>
              <span aria-hidden="true"> → </span>
              <span>{change.newValue}</span>
            </span>
          </li>
        ))}
        {!changes.length && <li className="py-3 text-ui">{unchangedLabel}</li>}
      </ul>
    </WorkspaceDialog>
  );
}

/** Keeps approval in component memory and binds it to the exact current draft revision. */
export function useSettingsChangeReview({
  baseline,
  current,
  revision,
  canConfirm,
  submit,
  labels,
  title,
  confirmLabel,
  cancelLabel,
  unchangedLabel,
  notice,
  authority,
}: {
  baseline: object;
  current: object;
  revision: unknown;
  authority?: { actor?: string | undefined; role?: string | undefined } | undefined;
  canConfirm: boolean;
  submit: () => void;
  labels?: Record<string, string>;
  title: string;
  confirmLabel: string;
  cancelLabel: string;
  unchangedLabel: string;
  notice?: string | undefined;
}) {
  const qc = useQueryClient();
  const authorized = () => {
    if (!authority?.actor || !authority.role) return false;
    const session = qc.getQueryData<{ user: { id: string; role: string } }>(["session"]);
    const observe = qc.getQueryData<{ observe: boolean }>(["operations-observe"]);
    return (
      canConfirm &&
      qc.getQueryState(["session"])?.status === "success" &&
      session?.user.id === authority.actor &&
      session.user.role === authority.role &&
      authority.role === "admin" &&
      qc.getQueryState(["operations-observe"])?.status === "success" &&
      observe?.observe === false
    );
  };
  const revisionKey = reviewRevision([revision, authority]);
  const [approvedRevision, setApprovedRevision] = useState<string | null>(null);
  const changes = settingsChangeReview(baseline, current, labels);
  useEffect(() => {
    setApprovedRevision(null);
  }, [revisionKey, canConfirm]);
  const requestReview = () => {
    if (authorized() && changes.length) setApprovedRevision(revisionKey);
  };
  const cancel = () => setApprovedRevision(null);
  const confirm = () => {
    if (approvedRevision !== revisionKey || !authorized() || !changes.length) {
      cancel();
      return;
    }
    cancel();
    submit();
  };
  const dialog =
    approvedRevision === revisionKey && authorized() ? (
      <SettingsChangeReview
        changes={changes}
        onConfirm={confirm}
        onCancel={cancel}
        title={title}
        confirmLabel={confirmLabel}
        cancelLabel={cancelLabel}
        unchangedLabel={unchangedLabel}
        notice={notice}
      />
    ) : null;
  return { requestReview, dialog };
}

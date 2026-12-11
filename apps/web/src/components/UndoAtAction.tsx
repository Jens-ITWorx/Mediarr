import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { offerActive, undoOutcome, UNDO_WINDOW_MS, type UndoOutcome, type UndoReceipt } from "../lib/undo-at-action.js";
import { Button } from "./ui/index.js";

/**
 * OP120: "Undo" right next to the action that was just taken. It uses the same guarded
 * POST /operations/undo as the history on the Operations page; nothing else can be reversed here.
 */
export function UndoAtAction({ receipt, onSettled }: { receipt: UndoReceipt | null; onSettled?: () => void }) {
  const qc = useQueryClient();
  const [now, setNow] = useState(() => Date.now());
  const [outcome, setOutcome] = useState<UndoOutcome | null>(null);
  useEffect(() => {
    setOutcome(null);
    if (!receipt) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, receipt.at + UNDO_WINDOW_MS - Date.now()) + 50);
    return () => clearTimeout(timer);
  }, [receipt]);
  const undo = useMutation({
    mutationFn: async (target: UndoReceipt) =>
      undoOutcome(
        await api<unknown>("/operations/undo", {
          method: "POST",
          body: JSON.stringify({ items: [{ kind: target.kind, id: target.id }] }),
        }),
        target
      ),
    onSuccess: (result) => setOutcome(result),
    onError: (error) =>
      setOutcome({ ok: false, message: error instanceof Error ? error.message : t("undoAtAction.unknown") }),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["ops-undo"] });
      void qc.invalidateQueries({ queryKey: ["ops-mode"] });
      void qc.invalidateQueries({ queryKey: ["settings-history"] });
      onSettled?.();
    },
  });
  if (outcome)
    return (
      <p role="status" aria-live="polite" className={`mt-2 text-ui ${outcome.ok ? "text-ink" : "text-danger"}`}>
        {outcome.message}
      </p>
    );
  if (!offerActive(receipt, Math.max(now, Date.now()))) return null;
  return (
    <p role="status" aria-live="polite" className="mt-2 flex flex-wrap items-center gap-2 text-ui text-ink">
      <span>{receipt.label}</span>
      <Button variant="secondary" onClick={() => undo.mutate(receipt)} disabled={undo.isPending}>
        {t("undoAtAction.undo")}
      </Button>
    </p>
  );
}

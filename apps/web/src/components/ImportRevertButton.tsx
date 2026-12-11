import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { t, type MessageKey } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { Button } from "./ui/index.js";

interface Preview {
  possible: boolean;
  refusal: string | null;
  from: string | null;
  to: string | null;
  token: string | null;
}

/**
 * OP098: undo a moved import by moving this file back to the download folder it came from. The check
 * runs only when asked; nothing is deleted, and a copy or hardlink import has no undo.
 */
export function ImportRevertButton({ fileAssetId }: { fileAssetId: string }) {
  const qc = useQueryClient();
  const [preview, setPreview] = useState<Preview | null>(null);
  const check = useMutation({
    mutationFn: () => api<Preview>(`/files/${encodeURIComponent(fileAssetId)}/import-revert`),
    onSuccess: setPreview,
  });
  const apply = useMutation({
    mutationFn: (token: string) =>
      api<{ reverted: true; from: string; to: string }>(`/files/${encodeURIComponent(fileAssetId)}/import-revert`, {
        method: "POST",
        body: JSON.stringify({ token }),
      }),
    onSuccess: () => {
      setPreview(null);
      void qc.invalidateQueries();
    },
  });
  return (
    <div className="mt-3 space-y-1 text-meta">
      {!preview ? (
        <Button variant="ghost" onClick={() => check.mutate()} disabled={check.isPending}>
          {t("op098.check")}
        </Button>
      ) : preview.possible && preview.token ? (
        <div className="space-y-1">
          <p className="break-all text-ink-2">{t("op098.confirm", { to: preview.to ?? "" })}</p>
          <div className="flex gap-2">
            <Button variant="primary" onClick={() => apply.mutate(preview.token!)} disabled={apply.isPending}>
              {t("op098.apply")}
            </Button>
            <Button onClick={() => setPreview(null)}>{t("systemPage.cancel")}</Button>
          </div>
        </div>
      ) : (
        <p className="text-ink-3">{t(`op098.refusal.${preview.refusal ?? "no_move_import"}` as MessageKey)}</p>
      )}
      {apply.isSuccess && <p role="status" className="text-success">{t("op098.done")}</p>}
      {(check.isError || apply.isError) && (
        <p role="alert" className="text-danger">
          {(apply.error ?? check.error) instanceof Error ? (apply.error ?? check.error)!.message : t("common.error")}
        </p>
      )}
    </div>
  );
}

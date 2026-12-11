import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { Button, StateChip } from "./ui/index.js";
import { t } from "../i18n/messages.js";
import { DirtyFormActions } from "./DirtyFormActions.js";

interface AutoPurge {
  enabled: boolean;
  days: number;
}

/**
 * S2 — owner switch for permanently purging old recycle-bin items. On by default after 30 days
 * (owner decision 2026-10-29); when off, recycled files stay in `.mediarr-recycle` indefinitely.
 */
export function RecycleAutoPurgePanel() {
  const session = useSession();
  const admin = session.data?.user.role === "admin";
  const qc = useQueryClient();
  const setting = useQuery({
    queryKey: ["storage", "recycle-auto-purge"],
    queryFn: () => api<AutoPurge>("/storage/recycle-auto-purge"),
    enabled: admin,
  });
  const [enabled, setEnabled] = useState(true);
  const [days, setDays] = useState(30);
  useEffect(() => {
    if (setting.data) {
      setEnabled(setting.data.enabled);
      setDays(setting.data.days);
    }
  }, [setting.data]);
  const save = useMutation({
    mutationFn: (input: AutoPurge) =>
      api<AutoPurge>("/storage/recycle-auto-purge", {
        method: "PUT",
        body: JSON.stringify(input),
      }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["storage", "recycle-auto-purge"] }),
  });
  if (!admin) return null;
  const validDays = Number.isInteger(days) && days >= 1 && days <= 3650;
  return (
    <section
      aria-label={t("recycleAutoPurgePanel.recycleBinPurge")}
      className="mt-3 grid gap-2 rounded-panel border border-rule p-3 text-ui"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold">{t("recycleAutoPurgePanel.recycleBinPurge")}</h3>
        {setting.data && (
          <StateChip tone={setting.data.enabled ? "warning" : "neutral"}>
            {setting.data.enabled ? t("recycleAutoPurgePanel.onAfterDays", { days: setting.data.days }) : t("recycleAutoPurgePanel.off")}
          </StateChip>
        )}
      </div>
      <p className="text-ink-3">{t("recycleAutoPurgePanel.deletedAndReplacedFilesAre")}<code>{t("recycleAutoPurgePanel.mediarrRecycle")}</code>{t("recycleAutoPurgePanel.folderInsideEachLibraryRoot")}</p>
      {setting.isPending && <p role="status">{t("recycleAutoPurgePanel.loading")}</p>}
      {setting.error && <p role="alert">{t("recycleAutoPurgePanel.couldNotLoadTheSetting", { message: setting.error.message })}</p>}
      {setting.data && (
        <form
          className="flex flex-wrap items-center gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (validDays) save.mutate({ enabled, days });
          }}
        >
          <label className="flex items-center gap-1">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(event) => setEnabled(event.target.checked)}
            />
            <span>{t("recycleAutoPurgePanel.purgeAutomatically")}</span>
          </label>
          <label className="flex items-center gap-1">
            <span className="text-ink-3">{t("recycleAutoPurgePanel.after")}</span>
            <input
              type="number"
              min={1}
              max={3650}
              value={days}
              onChange={(event) => setDays(Number(event.target.value))}
              aria-invalid={!validDays}
              className="w-20 rounded-control border border-rule bg-raised px-1 py-0.5"
            />
            <span className="text-ink-3">{t("recycleAutoPurgePanel.days")}</span>
          </label>
          <DirtyFormActions dirty={enabled !== setting.data.enabled || days !== setting.data.days} revision={`${enabled}:${days}`} busy={save.isPending} label={t("recycleAutoPurgePanel.recycleBinPurge")} onCancel={() => { const saved = setting.data; if (saved) { setEnabled(saved.enabled); setDays(saved.days); } }} className="flex flex-wrap gap-2"><Button type="submit" disabled={save.isPending || !validDays}>{t("recycleAutoPurgePanel.save")}</Button></DirtyFormActions>
          {save.error && <span role="alert">{t("recycleAutoPurgePanel.notSaved", { message: save.error.message })}</span>}
          {save.isSuccess && !save.isPending && <span role="status">{t("recycleAutoPurgePanel.saved")}</span>}
        </form>
      )}
    </section>
  );
}

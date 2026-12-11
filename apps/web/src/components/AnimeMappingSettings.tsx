import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { t } from "../i18n/messages.js";

interface AnimeMappingState {
  enabled: boolean;
  source: string | null;
  defaultSource: string;
  rows: number;
  syncedAt: string | null;
}

/**
 * Cross-provider anime ids (TODO 350): off by default because the community list carries its own
 * data licence (attribution, share-alike). Loads when opened.
 */
export function AnimeMappingSettings({ disabled }: { disabled: boolean }) {
  const session = useSession();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const admin = session.data?.user.role === "admin";
  const state = useQuery({
    queryKey: ["metadata", "anime-mappings"],
    queryFn: () => api<AnimeMappingState>("/metadata/anime-mappings"),
    enabled: open && admin,
  });
  const save = useMutation({
    mutationFn: (enabled: boolean) =>
      api("/metadata/anime-mappings", { method: "PUT", body: JSON.stringify({ enabled }) }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["metadata", "anime-mappings"] }),
  });
  if (!admin) return null;
  return (
    <details
      className="mt-4 rounded-panel border border-rule p-3 text-sm"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-semibold">{t("animeMappingSettings.animeIdentityMapping")}</summary>
      <div className="mt-2 grid gap-2 text-ui">
        <p className="text-ink-3">{t("animeMappingSettings.linksAnimeSeriesKnownBy", { defaultSource: state.data?.defaultSource ?? "Fribb/anime-lists" })}</p>
        {state.isPending && open && <p role="status">{t("animeMappingSettings.loading")}</p>}
        {state.error && <p role="alert">{t("animeMappingSettings.couldNotLoadTheMapping", { message: state.error.message })}</p>}
        {state.data && (
          <>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={state.data.enabled}
                disabled={disabled || save.isPending}
                onChange={(event) => save.mutate(event.target.checked)}
              />{t("animeMappingSettings.useTheAnimeIdList")}</label>
            <p className="text-ink-3">
              {state.data.rows > 0
                ? t("animeMappingSettings.entriesSynced", { rows: state.data.rows, value: state.data.syncedAt ? formatDateTime(state.data.syncedAt) : "—" })
                : t("animeMappingSettings.notSyncedYet")}
            </p>
          </>
        )}
        {save.error && <p role="alert">{t("animeMappingSettings.couldNotSave", { message: save.error.message })}</p>}
      </div>
    </details>
  );
}

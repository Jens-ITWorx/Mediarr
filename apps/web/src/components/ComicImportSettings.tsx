import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { t } from "../i18n/messages.js";

/** Opt-in ComicInfo.xml tagging of imported library copies (TODO 303); loads when opened. */
export function ComicImportSettings({ disabled }: { disabled: boolean }) {
  const session = useSession();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const admin = session.data?.user.role === "admin";
  const settings = useQuery({
    queryKey: ["comics", "settings"],
    queryFn: () => api<{ writeComicInfo: boolean }>("/comics/settings"),
    enabled: open && admin,
  });
  const save = useMutation({
    mutationFn: (writeComicInfo: boolean) =>
      api<{ writeComicInfo: boolean }>("/comics/settings", {
        method: "PUT",
        body: JSON.stringify({ writeComicInfo }),
      }),
    onSuccess: (value) => qc.setQueryData(["comics", "settings"], value),
  });
  if (!admin) return null;
  return (
    <details
      className="mx-3 mt-6 rounded-panel border border-rule p-3 text-sm md:mx-4"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-semibold">{t("comicImportSettings.importSettings")}</summary>
      <div className="mt-2 grid gap-2">
        {settings.isPending && open && <p role="status">{t("comicImportSettings.loading")}</p>}
        {settings.error && <p role="alert">{t("comicImportSettings.couldNotLoadSettings", { message: settings.error.message })}</p>}
        {settings.data && (
          <label className="flex items-start gap-2 text-ui">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={settings.data.writeComicInfo}
              disabled={disabled || save.isPending}
              onChange={(event) => save.mutate(event.target.checked)}
            />
            <span>{t("comicImportSettings.writeSeriesAndIssueDetails")}<span className="block text-meta text-ink-3">{t("comicImportSettings.onlyTheLibraryCopyIs")}</span>
            </span>
          </label>
        )}
        {save.error && <p role="alert">{t("comicImportSettings.couldNotSave", { message: save.error.message })}</p>}
      </div>
    </details>
  );
}

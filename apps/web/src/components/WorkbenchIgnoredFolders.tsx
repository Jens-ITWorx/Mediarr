import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";

interface IgnoredFolder {
  id: string;
  rootId: string;
  relativePath: string;
  rootPath: string | null;
  createdAt: string;
}

/** OP102: every folder the Workbench hides, with a way back. Loads only when opened. */
export function WorkbenchIgnoredFolders() {
  const qc = useQueryClient();
  const observe = useObserveMode();
  const [open, setOpen] = useState(false);
  const folders = useQuery({
    queryKey: ["workbench", "ignored-folders"],
    queryFn: ({ signal }) => api<{ folders: IgnoredFolder[] }>("/workbench/ignored-folders", { signal }),
    enabled: open,
  });
  const restore = useMutation({
    mutationFn: (id: string) => api(`/workbench/ignored-folders/${id}`, { method: "DELETE" }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["workbench", "ignored-folders"] });
      await qc.invalidateQueries({ queryKey: ["workbench", "browse"] });
    },
  });
  return (
    <details
      className="rounded-panel border border-rule p-3 text-meta"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer text-ink-2 hover:text-ink">{t("workbenchIgnore.overview")}</summary>
      <div className="mt-2 grid gap-2">
        <p className="text-ink-3">{t("workbenchIgnore.overviewHelp")}</p>
        {folders.isPending && open && <p role="status">{t("workbenchIgnore.loading")}</p>}
        {folders.isError && <p role="alert" className="text-danger">{folders.error.message}</p>}
        {restore.isError && <p role="alert" className="text-danger">{restore.error.message}</p>}
        {folders.data && folders.data.folders.length === 0 && <p className="text-ink-2">{t("workbenchIgnore.none")}</p>}
        {folders.data && folders.data.folders.length > 0 && (
          <ul aria-label={t("workbenchIgnore.overview")} className="divide-y divide-rule border-y border-rule">
            {folders.data.folders.map((folder) => (
              <li key={folder.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                <span className="min-w-0 break-all text-ink">
                  {folder.relativePath}
                  <span className="block text-ink-3">
                    {folder.rootPath ?? t("workbenchIgnore.rootGone", { root: folder.rootId })}
                  </span>
                </span>
                <Button
                  variant="secondary"
                  disabled={!observe.mutationsAllowed || restore.isPending}
                  onClick={() => restore.mutate(folder.id)}
                >
                  {t("workbenchIgnore.undo")}
                </Button>
              </li>
            ))}
          </ul>
        )}
        {observe.observing && <p className="text-ink-3">{t("workbenchIgnore.observe")}</p>}
      </div>
    </details>
  );
}

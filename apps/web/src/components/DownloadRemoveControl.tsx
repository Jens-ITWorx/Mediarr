import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import {
  DEFAULT_DOWNLOAD_REMOVAL,
  downloadRemovalQuestion,
  downloadRemovalSummary,
  readDownloadRemovalReceipt,
  type DownloadRemovalChoice,
} from "../lib/download-removal.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { confirmDestructive } from "./ConfirmHost.js";
import { Button, ChoiceInput } from "./ui/index.js";

/**
 * "Remove from client" for a stuck download (admin only): the server removes the proven client job,
 * stops the grab and, when chosen, blocks the release and searches again.
 */
export function DownloadRemoveControl({ grabId, title }: { grabId: string; title: string }) {
  const session = useSession();
  if (session.data?.user.role !== "admin") return null;
  return <AdminDownloadRemoveControl grabId={grabId} title={title} />;
}

function AdminDownloadRemoveControl({ grabId, title }: { grabId: string; title: string }) {
  const qc = useQueryClient();
  const observe = useObserveMode();
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState<DownloadRemovalChoice>(DEFAULT_DOWNLOAD_REMOVAL);
  const remove = useMutation({
    retry: false,
    mutationFn: async (next: DownloadRemovalChoice) =>
      readDownloadRemovalReceipt(
        await api<unknown>(`/downloads/${encodeURIComponent(grabId)}/remove`, {
          method: "POST",
          body: JSON.stringify(next),
        }),
        grabId
      ),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["activity"] });
      void qc.invalidateQueries({ queryKey: ["downloads"] });
      void qc.invalidateQueries({ queryKey: ["blocklist"] });
    },
  });
  const blocked = !observe.mutationsAllowed;
  const submit = async () => {
    if (!(await confirmDestructive(downloadRemovalQuestion(title, choice), {
      confirmLabel: t("downloadRemove.submit"),
      cancelLabel: t("downloadRemove.keep"),
    })))
      return;
    remove.mutate(choice);
  };
  const option = (key: keyof DownloadRemovalChoice, label: string) => (
    <label className="flex items-start gap-2">
      <ChoiceInput
        type="checkbox"
        checked={choice[key]}
        disabled={remove.isPending}
        onChange={(event) => setChoice((current) => ({ ...current, [key]: event.target.checked }))}
      />
      <span>{label}</span>
    </label>
  );
  if (remove.isSuccess)
    return (
      <div role="status" className="max-w-sm whitespace-normal text-left text-meta text-ink-2">
        {downloadRemovalSummary(remove.data).map((line) => <p key={line}>{line}</p>)}
      </div>
    );
  return (
    <div className="min-w-0 text-left">
      <Button variant="ghost" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        {t("downloadRemove.open")}
      </Button>
      {open && (
        <fieldset className="mt-2 max-w-sm space-y-2 whitespace-normal border border-rule p-3 text-meta">
          <legend className="px-1 font-medium text-ink">{t("downloadRemove.title")}</legend>
          {option("deleteData", t("downloadRemove.deleteData"))}
          {option("blocklist", t("downloadRemove.blocklist"))}
          {option("searchAgain", t("downloadRemove.searchAgain"))}
          {blocked && <p>{t("downloadRemove.observeBlocked")}</p>}
          {remove.isError && (
            <p role="alert" className="text-danger">
              {remove.error instanceof Error ? remove.error.message : String(remove.error)}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button variant="danger" disabled={blocked || remove.isPending} onClick={() => void submit()}>
              {remove.isPending ? t("downloadRemove.pending") : t("downloadRemove.submit")}
            </Button>
            <Button variant="ghost" disabled={remove.isPending} onClick={() => setOpen(false)}>
              {t("downloadRemove.cancel")}
            </Button>
          </div>
        </fieldset>
      )}
    </div>
  );
}

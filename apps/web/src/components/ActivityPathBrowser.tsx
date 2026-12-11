import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { mixedReadScope, isCurrentMixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { ImportFolderBrowser } from "./ImportFolderBrowser.js";

export function ActivityPathBrowser({ path }: { path: string }) {
  const [open, setOpen] = useState(false), session = useSession(), qc = useQueryClient();
  const scope = mixedReadScope(session.data), role = session.data?.user.role;
  const current = () => Boolean(scope && session.isSuccess && role === "admin" &&
    isCurrentMixedReadScope(qc, scope) && qc.getQueryData<typeof session.data>(["session"])?.user.role === "admin");
  const location = useQuery({
    queryKey: ["activity-path-location", ...(scope ?? []), role, path], enabled: open && current(), retry: false,
    queryFn: async ({ signal }) => {
      if (!current()) throw new Error(t("videoLibrary.scopeChanged"));
      const result = await api<{ rootId: string; relative: string }>(`/activity/path-location?path=${encodeURIComponent(path)}`, { signal });
      if (!current()) throw new Error(t("videoLibrary.scopeChanged"));
      return result;
    },
  });
  if (!current()) return <p className="mt-0.5 break-all text-meta text-ink-2">{path}</p>;
  return <>
    <Button variant="ghost" className="mt-0.5 block break-all text-left text-meta text-accent underline hover:opacity-90"
      aria-label={t("activityPath.open", { path })} onClick={() => setOpen(true)}>{path}</Button>
    <WorkspaceDialog open={open} onClose={() => setOpen(false)} title={t("activityPath.title")} description={t("activityPath.readOnly")}>
      {open && location.isPending && <p role="status">{t("importFolderBrowser.loadingFolder")}</p>}
      {open && location.isError && <div role="alert"><p>{location.error.message}</p><Button onClick={() => void location.refetch()}>{t("importFolderBrowser.retryFolder")}</Button></div>}
      {open && location.isSuccess && <ImportFolderBrowser key={`${location.data.rootId}:${location.data.relative}`}
        rootId={location.data.rootId} initialRelative={location.data.relative} readOnly disabled={false} onFolder={() => undefined} onFile={() => undefined} />}
    </WorkspaceDialog>
  </>;
}

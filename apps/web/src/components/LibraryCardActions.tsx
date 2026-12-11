import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { requireLibraryBatchAuthority, isCurrentLibraryAdmin } from "../lib/library-batch-authority.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { ActionMenu, Button, MENU_LINK } from "./ui/index.js";
import { MediaSearchActions } from "./MediaSearchActions.js";
import { SeriesSearchPanel } from "./SeriesSearchPanel.js";
import type { useBulkSelection } from "./BulkSelection.js";

interface Props {
  kind: "movie" | "series";
  id: string;
  itemTitle: string;
  monitored: boolean;
  selection: ReturnType<typeof useBulkSelection>;
}

/** No session, Observe, or search-history observer is added until this card is first opened. */
export function LibraryCardActions(props: Props) {
  const [activated, setActivated] = useState(false);
  // AU-D01: on a mouse device the menu shows when the card is pointed at or focused, so the artwork
  // is not covered by a button on every poster; touch devices keep it visible.
  return <div className="card-actions absolute right-2 top-2 rounded-control bg-canvas/95 shadow-e1">
    <ActionMenu accessibleLabel={t("libraryCard.actionsFor", { title: props.itemTitle })} onOpen={() => setActivated(true)}>
      {activated && <CardActionContent {...props} />}
    </ActionMenu>
  </div>;
}

function CardActionContent(props: Props) {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope) return <p role="status">{t("common.loading")}</p>;
  return <ScopedCardActions key={JSON.stringify([...scope, session.data?.user.role, props.kind, props.id])} {...props} scope={scope} />;
}

function ScopedCardActions({ kind, id, itemTitle, monitored, selection, scope }: Props & { scope: readonly [string, boolean] }) {
  const qc = useQueryClient();
  const observe = useObserveMode();
  const session = useSession();
  const monitor = useMutation({
    retry: false,
    mutationFn: async () => {
      requireLibraryBatchAuthority(qc, scope, true);
      if (!selection.beginOperation()) throw new Error(t("libraryMassEdit.reviewRequired"));
      try {
        const result = await api<{ updated: number }>(`/${kind === "movie" ? "movies" : "series"}/bulk`, {
          method: "POST", body: JSON.stringify({ ids: [id], action: monitored ? "unmonitor" : "monitor" }),
        });
        if (result?.updated !== 1) throw new Error(t("libraryMassEdit.incompleteEvidence"));
      } finally { selection.finishOperation(); }
    },
    onSettled: () => {
      if (isCurrentLibraryAdmin(qc, scope)) return qc.invalidateQueries({ queryKey: [kind === "movie" ? "movies" : "series"] });
    },
  });
  return <>
    {kind === "movie" ? <Link to="/movie/$id" params={{ id }} className={MENU_LINK}>{t("libraryCard.open")}</Link>
      : <Link to="/series/$id" params={{ id }} className={MENU_LINK}>{t("libraryCard.open")}</Link>}
    {session.data?.user.role === "admin" && <Button variant="ghost" disabled={selection.busy || !observe.mutationsAllowed || monitor.isPending || monitor.isError}
      onClick={() => monitor.mutate()}>{monitored ? t("bulk.unmonitor") : t("bulk.monitor")}</Button>}
    {monitor.isSuccess && <p role="status" className="px-3 text-meta text-ink-2">{t("libraryCard.monitorSaved")}</p>}
    {monitor.isError && <p role="alert" className="px-3 text-meta text-danger">{t("libraryCard.reviewMonitoring", { reason: monitor.error.message })}</p>}
    <fieldset disabled={selection.busy} className="contents">{kind === "movie" ? <MediaSearchActions resourceRef={`movie:${id}`} label={itemTitle} compact /> : <SeriesSearchPanel seriesId={id} />}</fieldset>
  </>;
}

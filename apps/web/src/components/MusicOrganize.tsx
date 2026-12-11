import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import { onlineManager, useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import {
  musicOrganizationPagePath,
  parseMusicOrganizationPage,
} from "../lib/music-organization-page.js";
import { MusicRenameBatch } from "./MusicRenameBatch.js";
import { Button, QueryErrorState } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { t } from "../i18n/messages.js";

const subscribe = (listener: () => void) => onlineManager.subscribe(listener);
type Navigation = {
  scope: string;
  cursors: Array<string | null>;
  position: number;
  revision: string | null;
  epoch: number;
};
export function MusicOrganize(props: {
  resourceRef: string;
  actorId: string;
  actorRole?: string | undefined;
  actorError?: boolean | undefined;
  canMutate: boolean;
  isCurrent: () => boolean;
  verifyAccess: () => Promise<void>;
  onBusy: (busy: boolean) => void;
  onQueued: () => void;
  onBack: () => void;
}) {
  const online = useSyncExternalStore(
    subscribe,
    () => onlineManager.isOnline(),
    () => true
  );
  const actorScope = `${props.resourceRef}:${props.actorId}:${props.actorRole ?? ""}:${props.actorError === true}`;
  const authority = useRef({ scope: actorScope, generation: 0 });
  if (authority.current.scope !== actorScope) {
    authority.current.scope = actorScope;
    authority.current.generation++;
  }
  const generation = authority.current.generation;
  const [navigation, setNavigation] = useState<Navigation>({
    scope: actorScope,
    cursors: [null],
    position: 0,
    revision: null,
    epoch: 0,
  });
  const nav =
    navigation.scope === actorScope
      ? navigation
      : {
          scope: actorScope,
          cursors: [null],
          position: 0,
          revision: null,
          epoch: navigation.epoch + 1,
        };
  const live = useRef({ scope: actorScope, epoch: nav.epoch, generation });
  live.current = { scope: actorScope, epoch: nav.epoch, generation };
  const pending = useRef(0);
  const [busy, setBusy] = useState(false);
  const reportBusy = useCallback(
    (value: boolean) => {
      pending.current = Math.max(0, pending.current + (value ? 1 : -1));
      setBusy(pending.current > 0);
      props.onBusy(pending.current > 0);
    },
    [props.onBusy]
  );
  const after = nav.cursors[nav.position] ?? null;
  const preview = useQuery({
    queryKey: [
      "music-organize-preview",
      props.resourceRef,
      props.actorId,
      generation,
      after,
      nav.revision,
      nav.epoch,
    ],
    networkMode: "always",
    retry: false,
    queryFn: async ({ signal }) =>
      parseMusicOrganizationPage(
        await api<unknown>(musicOrganizationPagePath(props.resourceRef, after, nav.revision), {
          signal,
        }),
        props.resourceRef,
        nav.revision
      ),
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  const data =
    preview.isSuccess && preview.data.resourceRef === props.resourceRef ? preview.data : null;
  const fresh = !!data && online && !preview.isFetching && props.isCurrent();
  const reload = () => {
    if (
      pending.current ||
      !onlineManager.isOnline() ||
      live.current.scope !== actorScope ||
      live.current.generation !== generation ||
      live.current.epoch !== nav.epoch
    )
      return;
    live.current.epoch++;
    setNavigation({
      scope: actorScope,
      cursors: [null],
      position: 0,
      revision: null,
      epoch: live.current.epoch,
    });
  };
  const goPage = (forward: boolean) => {
    if (
      !fresh ||
      !data ||
      pending.current ||
      !onlineManager.isOnline() ||
      live.current.scope !== actorScope ||
      live.current.generation !== generation ||
      live.current.epoch !== nav.epoch
    )
      return;
    if ((forward && !data.page.nextCursor) || (!forward && nav.position === 0)) return;
    live.current.epoch++;
    setNavigation({
      scope: actorScope,
      cursors: forward
        ? [...nav.cursors.slice(0, nav.position + 1), data.page.nextCursor]
        : nav.cursors,
      position: nav.position + (forward ? 1 : -1),
      revision: data.page.revision,
      epoch: live.current.epoch,
    });
  };
  if (!data)
    return (
      <div className="space-y-4">
        <Button variant="secondary" onClick={props.onBack} disabled={busy}>
          <UiIcon name="arrow_back" />{t("musicOrganize.backToFiles")}</Button>
        {preview.isError ? (
          <QueryErrorState error={preview.error} onRetry={reload} />
        ) : (
          <p role="status">{t("musicOrganize.loadingFolderProposals")}</p>
        )}
      </div>
    );
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{t("musicOrganize.folderOrganization")}</h3>
        <div className="flex items-center gap-2">
          <span role="status" className="text-xs tabular-nums">
            {t("musicOrganize.files", { value: data.totalFiles ? data.page.offset + 1 : 0, offset: data.page.offset + data.rows.length, totalFiles: data.totalFiles })}</span>
          <Button
            variant="ghost"
            title={t("musicOrganize.previousPage")}
            aria-label={t("musicOrganize.previousPage")}
            className="h-9 w-9 p-0"
            disabled={busy || !fresh || nav.position === 0}
            onClick={() => goPage(false)}
          >
            <UiIcon name="navigate_before" />
          </Button>
          <Button
            variant="ghost"
            title={t("musicOrganize.nextPage")}
            aria-label={t("musicOrganize.nextPage")}
            className="h-9 w-9 p-0"
            disabled={busy || !fresh || !data.page.nextCursor}
            onClick={() => goPage(true)}
          >
            <UiIcon name="navigate_next" />
          </Button>
          <Button
            variant="ghost"
            title={t("musicOrganize.reloadFolderProposals")}
            aria-label={t("musicOrganize.reloadFolderProposals")}
            className="h-9 w-9 p-0"
            disabled={busy || !online}
            onClick={reload}
          >
            <UiIcon name="refresh" />
          </Button>
        </div>
      </div>
      {!online && (
        <p role="alert" className="text-sm text-danger">{t("musicOrganize.folderProposalsCouldNotBe")}</p>
      )}
      {!data.executionSupported && (
        <p role="status" className="border-l-2 border-warning pl-3 text-sm text-ink-2">{t("musicOrganize.executionUnavailableOnThisServer")}</p>
      )}
      <MusicRenameBatch
        {...props}
        mode="organize"
        rows={data.rows}
        organizationRevision={data.page.revision}
        scopeKey={`organize:${actorScope}:${generation}:${nav.epoch}:${data.page.revision}:${preview.dataUpdatedAt}`}
        canMutate={props.canMutate && data.executionSupported && fresh}
        isCurrent={() =>
          fresh &&
          live.current.scope === actorScope &&
          live.current.generation === generation &&
          live.current.epoch === nav.epoch
        }
        onBusy={reportBusy}
      />
      {data.rows
        .filter((row) => row.status !== "ready")
        .map((row) => (
          <div key={row.fileAssetId} className="border-t border-rule py-2 text-sm">
            <p className="break-all font-mono text-xs">{row.currentPath}</p>
            <p className="text-ink-3">
              {row.status === "unchanged" ? t("musicOrganize.alreadyOrganized") : t("musicOrganize.needsReview")}
            </p>
            {row.warnings.map((warning) => (
              <p key={warning} className="border-l-2 border-warning pl-3 break-words text-ink-2">
                {warning}
              </p>
            ))}
          </div>
        ))}
    </div>
  );
}

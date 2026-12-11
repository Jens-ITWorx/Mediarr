import { useRef, useState, useSyncExternalStore } from "react";
import { onlineManager, useQuery } from "@tanstack/react-query";
import { api, ApiRequestError } from "../lib/api.js";
import { formatBytes } from "../lib/format.js";
import {
  musicRenditionFilesPath,
  parseMusicRenditionFiles,
  type MusicRenditionPage,
} from "../lib/music-rendition-files.js";
import { SizeSort, useSizeSort } from "./SizeSort.js";
import { UiIcon } from "./UiIcon.js";
import { Button } from "./ui/index.js";
import { useSession } from "../auth.js";
import { MusicRenditionOrganization } from "./MusicRenditionOrganization.js";
import { MusicRenditionAudio } from "./MusicRenditionAudio.js";
import { MusicRenditionSlot } from "./MusicRenditionSlot.js";
import type { OrganizationTarget } from "../lib/music-rendition-organization.js";
import { t } from "../i18n/messages.js";

const subscribeOnline = (listener: () => void) => onlineManager.subscribe(listener);
const isOnline = () => onlineManager.isOnline();
const states = {
  get unmapped() { return t("musicRenditionFiles.unmapped"); },
  get registered() { return t("musicRenditionFiles.registered"); },
  get recorded_missing() { return t("musicRenditionFiles.registeredMissing"); },
  get needs_review() { return t("musicRenditionFiles.reviewRequired"); },
};

export function MusicRenditionFiles({
  albumId,
  representationId,
  slotLabel,
  onBack,
  onPostPending = () => undefined,
}: {
  albumId: string;
  representationId: string;
  slotLabel: string;
  onBack: () => void;
  onPostPending?: (pending: boolean) => void;
}) {
  const session = useSession();
  const online = useSyncExternalStore(subscribeOnline, isOnline, isOnline);
  const restoreFocus = useRef<{ kind: "organization" | "audio"; trackId: string } | null>(null);
  const [selected, setSelected] = useState<{
    kind: "organization" | "audio";
    target: OrganizationTarget;
    label: string;
  } | null>(null);
  const [order, setOrder] = useSizeSort("mediarr.music-rendition-files-size-order");
  const [offset, setOffset] = useState(0);
  const page: MusicRenditionPage = {
    offset,
    limit: 25,
    sort: order === "default" ? "default" : `size-${order}`,
  };
  const query = useQuery({
    enabled: selected === null,
    queryKey: ["music-rendition-files", albumId, representationId, page],
    queryFn: async ({ signal }) =>
      parseMusicRenditionFiles(
        await api<unknown>(musicRenditionFilesPath(albumId, representationId, page), { signal }),
        albumId,
        representationId,
        page
      ),
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
  });
  const current = online && query.isSuccess && query.fetchStatus === "idle" ? query.data : null;
  const paused = !online || query.fetchStatus === "paused";
  const failure =
    query.error instanceof ApiRequestError && query.error.status === 401
      ? t("musicRenditionFiles.yourSessionExpired")
      : t("musicRenditionFiles.registeredTrackInventoryCouldNot");
  if (selected) {
    const Panel = selected.kind === "audio" ? MusicRenditionAudio : MusicRenditionOrganization;
    return (
      <Panel
        key={`${selected.kind}:${JSON.stringify(selected.target)}`}
        target={selected.target}
        trackLabel={selected.label}
        parentCurrent={Boolean(
          current &&
          current.editionId === selected.target.editionId &&
          current.rows.some(
            (row) =>
              row.trackId === selected.target.trackId &&
              row.file?.id === selected.target.fileAssetId &&
              row.state === "registered"
          )
        )}
        parentRevision={query.dataUpdatedAt}
        onBack={() => {
          restoreFocus.current =
            session.isSuccess && session.data?.user.role === "admin"
              ? { kind: selected.kind, trackId: selected.target.trackId }
              : null;
          setSelected(null);
        }}
        onPostPending={onPostPending}
        onQueued={() => query.refetch()}
      />
    );
  }
  return (
    <div className="min-w-0 text-left text-meta text-ink-2">
      <div className="mb-3 flex items-center gap-2 border-b border-rule pb-3">
        <Button
          autoFocus={!restoreFocus.current}
          variant="ghost"
          className="flex w-11 shrink-0 items-center justify-center px-0"
          title={t("musicRenditionFiles.backToRepresentations")}
          aria-label={t("musicRenditionFiles.backToRepresentations")}
          onClick={onBack}
        >
          <UiIcon name="arrow_back" />
        </Button>
        <h3 className="min-w-0 flex-1 break-words text-body font-medium text-ink [overflow-wrap:anywhere]">
          {t("musicRenditionFiles.registeredTracks", { slotLabel })}</h3>
        <Button
          variant="ghost"
          className="flex w-11 shrink-0 items-center justify-center px-0"
          title={query.isError ? t("musicRenditionFiles.retryRegisteredTracks") : t("musicRenditionFiles.refreshRegisteredTracks")}
          aria-label={query.isError ? t("musicRenditionFiles.retryRegisteredTracks") : t("musicRenditionFiles.refreshRegisteredTracks")}
          disabled={query.isFetching || paused}
          onClick={() => void query.refetch()}
        >
          <UiIcon name="refresh" />
        </Button>
      </div>
      {session.isSuccess && session.data?.user.role === "admin" && (
        <MusicRenditionSlot albumId={albumId} representationId={representationId} />
      )}
      <SizeSort
        value={order}
        defaultLabel={t("residual.track_order_f0648b")}
        label={t("musicRenditionFiles.sortRegisteredTracks")}
        onChange={(value) => {
          setOffset(0);
          setOrder(value);
        }}
      />
      <div role="status" aria-live="polite" aria-busy={query.isFetching} className="py-3">
        {paused || query.isError ? (
          <div className="border-l-2 border-danger pl-3">
            <p className="font-medium text-ink">{t("musicRenditionFiles.inventoryUnknown")}</p>
            <p>{paused ? t("musicRenditionFiles.networkConnectionUnavailable") : failure}</p>
            {query.data && <p>{t("musicRenditionFiles.previousValuesAreOutOf")}</p>}
          </div>
        ) : query.isFetching || query.isPending ? (
          <p>{t("musicRenditionFiles.loadingRegisteredTracks")}</p>
        ) : current?.page.total === 0 ? (
          <p>{t("musicRenditionFiles.noTracksInThisEdition")}</p>
        ) : current?.rows.length === 0 ? (
          <p>{t("musicRenditionFiles.noTracksOnThisPage")}</p>
        ) : null}
      </div>
      {current && current.rows.length > 0 && (
        <table className="w-full table-fixed border-collapse text-left text-meta">
          <caption className="sr-only">{t("musicRenditionFiles.registeredTrackInventoryFor", { slotLabel })}</caption>
          <thead className="text-meta text-ink-3">
            <tr className="border-y border-rule">
              <th className="w-[35%] py-2 pr-2 font-medium">{t("musicRenditionFiles.track")}</th>
              <th className="py-2 pr-2 font-medium">{t("musicRenditionFiles.registration")}</th>
              <th className="w-[22%] py-2 text-right font-medium">{t("musicRenditionFiles.recordedSize")}</th>
            </tr>
          </thead>
          <tbody>
            {current.rows.map((row) => (
              <tr
                key={row.trackId}
                className="border-b border-rule align-top [overflow-wrap:anywhere]"
              >
                <td className="py-2 pr-2">
                  <span className="text-ink-3">
                    {row.disc}.{row.number}
                  </span>
                  <p className="text-ink">{row.title ?? t("musicRenditionFiles.unknownTitle")}</p>
                </td>
                <td className="py-2 pr-2">
                  <p>{states[row.state]}</p>
                  {row.file && (
                    <p className="mt-1 text-meta">
                      {row.file.fileName ?? t("musicRenditionFiles.unknownFilename")}
                    </p>
                  )}
                  {row.state === "registered" &&
                    row.file &&
                    session.isSuccess &&
                    !session.isError &&
                    session.data?.user.role === "admin" && (
                      <div className="mt-1 flex flex-wrap gap-1">
                        {(["organization", "audio"] as const).map((kind) => (
                          <Button
                            key={kind}
                            ref={(button) => {
                              if (
                                button &&
                                restoreFocus.current?.trackId === row.trackId &&
                                restoreFocus.current.kind === kind
                              ) {
                                button.focus();
                                restoreFocus.current = null;
                              }
                            }}
                            variant="ghost"
                            className="flex w-11 justify-center px-0"
                            title={
                              kind === "audio" ? t("musicRenditionFiles.reviewTrackAudio") : t("musicRenditionFiles.reviewTrackOrganization")
                            }
                            aria-label={t("musicRenditionFiles.reviewFor", { kind, fileName: row.file!.fileName ?? row.title ?? t("residual.track_2bb8bf") })}
                            onClick={() => {
                              if (
                                !row.file ||
                                !session.isSuccess ||
                                session.isError ||
                                session.data?.user.role !== "admin"
                              )
                                return;
                              setSelected({
                                kind,
                                target: {
                                  albumIdentityId: albumId,
                                  editionId: current.editionId,
                                  representationId,
                                  trackId: row.trackId,
                                  fileAssetId: row.file.id,
                                },
                                label: row.title ?? row.file.fileName ?? t("musicRenditionFiles.track"),
                              });
                            }}
                          >
                            <UiIcon name={kind === "audio" ? "graphic_eq" : "drive_file_move"} />
                          </Button>
                        ))}
                      </div>
                    )}
                </td>
                <td className="py-2 text-right tabular-nums">
                  {row.file?.sizeBytes == null ? t("musicRenditionFiles.unknown") : formatBytes(row.file.sizeBytes)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-rule pt-3">
        <span>
          {current
            ? `${current.rows.length ? offset + 1 : 0}-${current.rows.length ? offset + current.rows.length : 0} / ${current.page.total}`
            : t("musicRenditionFiles.inventoryUnknown")}
        </span>
        <div className="flex gap-1">
          <Button
            variant="ghost"
            title={t("musicRenditionFiles.previousRegisteredTracks")}
            aria-label={t("musicRenditionFiles.previousRegisteredTracks")}
            disabled={!current || offset === 0}
            onClick={() => setOffset(Math.max(0, offset - 25))}
          >
            <UiIcon name="chevron_left" />
          </Button>
          <Button
            variant="ghost"
            title={t("musicRenditionFiles.nextRegisteredTracks")}
            aria-label={t("musicRenditionFiles.nextRegisteredTracks")}
            disabled={!current?.page.hasMore}
            onClick={() => setOffset(offset + 25)}
          >
            <UiIcon name="chevron_right" />
          </Button>
        </div>
      </div>
    </div>
  );
}

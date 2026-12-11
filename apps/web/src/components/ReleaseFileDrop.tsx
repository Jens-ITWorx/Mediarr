import { useEffect, useId, useRef, useState } from "react";
import { useObserveMode } from "../lib/observe-mode.js";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { formatBytes } from "../lib/format.js";
import {
  clientsForReleaseFile,
  nzbTitle,
  pickReleaseFile,
  releaseFileKind,
  toBase64,
  torrentName,
  type DropClient,
  type ReleaseFileKind,
} from "../lib/release-file-drop.js";
import { toast } from "./ToastHost.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { FileInput, Button, FormField, QueryErrorState, SelectInput } from "./ui/index.js";

interface Dropped {
  fileName: string;
  size: number;
  kind: ReleaseFileKind;
  title: string | null;
  bytes: Uint8Array;
}

function DropDialog({ dropped, onClose }: { dropped: Dropped; onClose: () => void }) {
  const session = useSession();
  const mode = useObserveMode({ enabled: session.isSuccess && session.data?.user.role === "admin" });
  const selectId = useId();
  const clients = useQuery({
    queryKey: ["download-clients", "drop"],
    queryFn: async () => (await api<{ clients: DropClient[] }>("/download-clients")).clients,
    retry: false,
  });
  const usable = clients.isSuccess ? clientsForReleaseFile(clients.data, dropped.kind) : [];
  const [clientId, setClientId] = useState("");
  const chosen = clientId || usable[0]?.id || "";
  const canSend = session.isSuccess && session.data?.user.role === "admin" && mode.isSuccess && !mode.data.observe && clients.isSuccess && !clients.isFetching && usable.some((client) => client.id === chosen);
  const send = useMutation({
    mutationFn: () => {
      if (!canSend) throw new Error(t("settings.error.request"));
      return api<{ title: string }>(`/download-clients/${encodeURIComponent(chosen)}/add-file`, {
        method: "POST",
        body: JSON.stringify({ fileName: dropped.fileName, contentBase64: toBase64(dropped.bytes) }),
      });
    },
    onSuccess: (result) => {
      toast({ title: t("releaseDrop.sent", { title: result.title }), detail: t("releaseDrop.sentDetail") });
      onClose();
    },
  });
  const observe = (send.error as { apiError?: { code?: string } } | null)?.apiError?.code === "EFFECT_DENIED";
  return (
    <WorkspaceDialog
      open
      width="lg"
      onClose={onClose}
      closeDisabled={send.isPending}
      {...{ title: t("releaseDrop.title") }}
      description={t("releaseDrop.description")}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onClick={onClose} disabled={send.isPending}>{t("releaseDrop.cancel")}</Button>
          <Button onClick={() => send.mutate()} disabled={!canSend || send.isPending}>{t("releaseDrop.send")}</Button>
        </div>
      }
    >
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-ui">
        <dt className="text-ink-3">{t("releaseDrop.recognised")}</dt>
        <dd className="min-w-0 break-words text-ink">{dropped.title ?? t("releaseDrop.unknownTitle")}</dd>
        <dt className="text-ink-3">{t("releaseDrop.file")}</dt>
        <dd className="min-w-0 break-words text-ink-2">{t("releaseDrop.fileValue", { name: dropped.fileName, size: formatBytes(dropped.size) })}</dd>
      </dl>
      <div className="mt-4">
        {clients.isPending && <p role="status" className="text-meta text-ink-3">{t("releaseDrop.loadingClients")}</p>}
        {clients.isError && <QueryErrorState error={clients.error} onRetry={() => void clients.refetch()} />}
        {clients.isSuccess && usable.length === 0 && (
          <p className="text-meta text-ink-3">{dropped.kind === "torrent" ? t("releaseDrop.noTorrentClient") : t("releaseDrop.noUsenetClient")}</p>
        )}
        {usable.length > 0 && (
          <FormField label={t("releaseDrop.client")} htmlFor={selectId}>
            <SelectInput id={selectId} value={chosen} onChange={(event) => setClientId(event.target.value)} disabled={send.isPending}>
              {usable.map((client) => (
                <option key={client.id} value={client.id}>{client.name}</option>
              ))}
            </SelectInput>
          </FormField>
        )}
      </div>
      <p className="mt-3 text-meta text-ink-3">{t("releaseDrop.hint")}</p>
      {send.isError && (
        <p role="alert" className="mt-2 text-ui text-danger">{observe ? t("releaseDrop.observe") : send.error.message}</p>
      )}
    </WorkspaceDialog>
  );
}

/**
 * SN030: drop a .torrent or .nzb anywhere on the window. A dialog shows the recognised release and
 * a client choice; nothing starts until the operator confirms. Administrators only (the route is
 * admin-only and guarded); a drop that another drop zone already handled is left alone.
 */
const RELEASE_FILE_REQUEST = "mediarr:release-file-request";

/** Same guarded preview as a window drop, reachable by keyboard and touch. */
export function ReleaseFilePicker() {
  const session = useSession();
  const mode = useObserveMode({ enabled: session.isSuccess && session.data?.user.role === "admin" });
  const input = useRef<HTMLInputElement>(null);
  const allowed = session.isSuccess && session.data?.user.role === "admin" && mode.isSuccess && !mode.data.observe;
  if (session.data?.user.role !== "admin") return null;
  return <>
    <FileInput ref={input}  accept=".torrent,.nzb" className="hidden" aria-label={t("releaseDrop.chooseFile")} onChange={(event) => {
      const file = event.target.files?.[0];
      event.target.value = "";
      if (allowed && file) window.dispatchEvent(new CustomEvent(RELEASE_FILE_REQUEST, { detail: file }));
    }} />
    <Button disabled={!allowed} title={!allowed ? mode.isSuccess && mode.data.observe ? t("releaseDrop.observe") : t("common.loading") : undefined} onClick={() => input.current?.click()}>{t("releaseDrop.chooseFile")}</Button>
  </>;
}

export function ReleaseFileDrop() {
  const session = useSession();
  const isAdmin = session.isSuccess && session.data?.user.role === "admin";
  const mode = useObserveMode({ enabled: isAdmin });
  const allowed = isAdmin && mode.isSuccess && !mode.data.observe;
  const [dropped, setDropped] = useState<Dropped | null>(null);
  useEffect(() => {
    if (!allowed) return;
    let cancelled = false;
    const openFile = (file: File) => {
      if (!pickReleaseFile([file])) {
        toast({ title: t("releaseDrop.invalidFile"), tone: "danger" });
        return;
      }
      const kind = releaseFileKind(file.name)!;
      void file.arrayBuffer().then((buffer) => {
        if (cancelled) return;
        const bytes = new Uint8Array(buffer);
        const title = kind === "torrent" ? torrentName(bytes) : nzbTitle(new TextDecoder().decode(bytes.subarray(0, 65536)), file.name);
        setDropped({ fileName: file.name, size: file.size, kind, title, bytes });
      }).catch(() => { if (!cancelled) toast({ title: t("releaseDrop.readFailed"), tone: "danger" }); });
    };
    const onPick = (event: Event) => {
      const file = (event as CustomEvent<File>).detail;
      if (file instanceof File) openFile(file);
    };
    const hasFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes("Files");
    const onDragOver = (event: DragEvent) => {
      if (hasFiles(event) && !event.defaultPrevented) event.preventDefault();
    };
    const onDrop = (event: DragEvent) => {
      if (event.defaultPrevented || !hasFiles(event)) return;
      const file = pickReleaseFile(Array.from(event.dataTransfer?.files ?? []));
      if (!file) return;
      event.preventDefault();
      openFile(file);
    };
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("drop", onDrop);
    window.addEventListener(RELEASE_FILE_REQUEST, onPick);
    return () => {
      cancelled = true;
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener(RELEASE_FILE_REQUEST, onPick);
    };
  }, [allowed]);
  if (!dropped || !allowed) return null;
  return <DropDialog dropped={dropped} onClose={() => setDropped(null)} />;
}

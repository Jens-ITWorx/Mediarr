import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { addAllAudio, chapterPreview, isAudioFile, toggleInGroup } from "../lib/audiobook-file-grouping.js";
import { AudiobookJobStatus } from "../pages/AudiobookWorkflows.js";
import { t } from "../i18n/messages.js";
import { Button, QueryErrorState, SelectInput, Toggle } from "./ui/index.js";

interface Root { id: string; kind: string; domain: string | null; path: string }
interface FolderPage {
  relativePath: string;
  parent: string | null;
  entries: { name: string; path: string; relativePath: string; directory: boolean }[];
  nextOffset: number | null;
}

/**
 * OM052 — merge loose files (possibly from several folders) into this audiobook, or split some
 * off, with a chapter preview. Review only: the grouping lives in this page; files are placed
 * only by the existing guarded audiobook import route (journaled, refused under Observe).
 */
export function LooseAudiobookFiles({ editionId }: { editionId: string }) {
  const session = useSession();
  const [open, setOpen] = useState(false);
  if (session.data?.user.role !== "admin") return null;
  return (
    <details className="mt-6 rounded-panel border border-rule bg-raised p-4" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-ui font-semibold">{t("looseAudiobook.title")}</summary>
      <p className="mt-1 text-meta text-ink-3">{t("looseAudiobook.explain")}</p>
      {open ? <LooseFilesReview editionId={editionId} /> : null}
    </details>
  );
}

function LooseFilesReview({ editionId }: { editionId: string }) {
  const observe = useObserveMode();
  const [rootId, setRootId] = useState("");
  const [relative, setRelative] = useState("");
  const [group, setGroup] = useState<string[]>([]);
  const [jobId, setJobId] = useState<string | null>(null);
  const roots = useQuery({ queryKey: ["workbench", "roots", "loose-audiobook"], queryFn: () => api<{ roots: Root[] }>("/workbench/roots") });
  const folder = useQuery({
    queryKey: ["workbench", "browse", "loose-audiobook", rootId, relative],
    queryFn: ({ signal }) => api<FolderPage>(`/workbench/browse?rootId=${encodeURIComponent(rootId)}&relative=${encodeURIComponent(relative)}&offset=0`, { signal }),
    enabled: Boolean(rootId),
  });
  const preview = chapterPreview(group);
  const importGroup = useMutation({
    mutationFn: async () =>
      api<{ queued: boolean; jobId: string }>(`/audiobooks/${encodeURIComponent(editionId)}/import`, {
        method: "POST", body: JSON.stringify({ sourceFiles: preview.order.map((row) => row.path) }),
      }),
    onSuccess: (result) => setJobId(result.jobId),
  });
  const audioHere = (folder.data?.entries ?? []).filter((entry) => !entry.directory && isAudioFile(entry.name));
  return (
    <div className="mt-3 space-y-4 text-meta">
      {roots.isError ? <QueryErrorState error={roots.error} onRetry={() => void roots.refetch()} code="LOOSE-ROOTS" /> : (
        <label className="block text-ink-2">
          {t("looseAudiobook.root")}
          <SelectInput className="mt-1 w-full max-w-xl" value={rootId} onChange={(event) => { setRootId(event.target.value); setRelative(""); }}>
            <option value="">{t("looseAudiobook.chooseRoot")}</option>
            {(roots.data?.roots ?? []).map((root) => <option key={root.id} value={root.id}>{root.path}</option>)}
          </SelectInput>
        </label>
      )}
      {rootId && (
        <section aria-label={t("looseAudiobook.folderRegion")} className="rounded-control border border-rule p-2">
          {folder.isPending ? <p role="status">{t("common.loading")}</p> : folder.isError ? (
            <QueryErrorState error={folder.error} onRetry={() => void folder.refetch()} code="LOOSE-BROWSE" />
          ) : (
            <>
              <p className="text-ink-2">{t("looseAudiobook.folder", { path: folder.data.relativePath || "/" })}</p>
              <div className="mt-1 flex flex-wrap gap-2">
                {folder.data.parent !== null && <Button variant="ghost" onClick={() => setRelative(folder.data.parent ?? "")}>{t("looseAudiobook.up")}</Button>}
                {audioHere.length > 0 && <Button variant="secondary" onClick={() => setGroup((current) => addAllAudio(current, audioHere.map((entry) => entry.path)))}>{t("looseAudiobook.addAll", { count: audioHere.length })}</Button>}
              </div>
              <ul className="mt-2 max-h-64 space-y-1 overflow-auto">
                {folder.data.entries.filter((entry) => entry.directory).map((entry) => (
                  <li key={entry.path}><Button variant="ghost" onClick={() => setRelative(entry.relativePath)}>{entry.name}/</Button></li>
                ))}
                {audioHere.map((entry) => (
                  <li key={entry.path}>
                    <Toggle id={`loose-${entry.path}`} label={entry.name} checked={group.includes(entry.path)} onChange={(include) => setGroup((current) => toggleInGroup(current, entry.path, include))} />
                  </li>
                ))}
              </ul>
              {folder.data.nextOffset !== null && <p className="mt-1 text-ink-3">{t("looseAudiobook.moreEntries")}</p>}
            </>
          )}
        </section>
      )}
      <section aria-labelledby="loose-preview-heading">
        <h3 id="loose-preview-heading" className="text-ui font-semibold">{t("looseAudiobook.previewTitle", { count: preview.order.length })}</h3>
        {preview.order.length === 0 ? <p className="text-ink-2">{t("looseAudiobook.empty")}</p> : (
          <>
            <ol className="mt-1 max-h-64 list-decimal space-y-0.5 overflow-auto pl-6">
              {preview.order.map((row) => (
                <li key={row.path} className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 flex-1 truncate">{row.name}</span>
                  <Button variant="ghost" aria-label={t("looseAudiobook.splitOffFor", { name: row.name })} onClick={() => setGroup((current) => toggleInGroup(current, row.path, false))}>{t("looseAudiobook.splitOff")}</Button>
                </li>
              ))}
            </ol>
            {preview.folders.length > 1 && <p className="text-ink-2">{t("looseAudiobook.merged", { count: preview.folders.length })}</p>}
            {preview.duplicates.length > 0 && <p role="alert" className="text-warning">{t("looseAudiobook.duplicates", { numbers: preview.duplicates.join(", ") })}</p>}
            {preview.gaps.length > 0 && <p role="alert" className="text-warning">{t("looseAudiobook.gaps", { numbers: preview.gaps.join(", ") })}</p>}
            {preview.unnumbered > 0 && <p className="text-ink-2">{t("looseAudiobook.unnumbered", { count: preview.unnumbered })}</p>}
            <p className="text-ink-3">{t("looseAudiobook.orderNote")}</p>
            <div className="flex flex-wrap gap-2">
              <Button disabled={!observe.mutationsAllowed || importGroup.isPending || jobId !== null} onClick={() => importGroup.mutate()}>{t("looseAudiobook.import", { count: preview.order.length })}</Button>
              <Button variant="ghost" disabled={importGroup.isPending} onClick={() => { setGroup([]); setJobId(null); }}>{t("looseAudiobook.clear")}</Button>
            </div>
            {!observe.mutationsAllowed && <p>{t("looseAudiobook.observeBlocked")}</p>}
            {importGroup.isError && <p role="alert" className="text-danger">{importGroup.error instanceof Error ? importGroup.error.message : t("looseAudiobook.failed")}</p>}
          </>
        )}
        {jobId && <AudiobookJobStatus jobId={jobId} label={t("looseAudiobook.jobLabel")} editionId={editionId} />}
      </section>
    </div>
  );
}

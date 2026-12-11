import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { readComicReadingListMembers } from "../lib/comic-reading-list-members.js";
import { buildCbl, cblFileName, collectCblMembers } from "../lib/comic-cbl-export.js";
import { comicReadingListSourceLabel } from "../lib/comic-reading-lists.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { Button } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { t } from "../i18n/messages.js";

export function ComicReadingListBrowse({
  listId,
  onClose,
}: {
  listId: string;
  onClose: () => void;
}) {
  const session = useSession();
  const [offset, setOffset] = useState(0);
  const canRead = session.isSuccess && !session.isFetching && Boolean(session.data?.user.id);
  const scope = JSON.stringify([
    session.data?.user.id,
    session.data?.user.role,
    session.data?.expiresAt,
  ]);
  const query = useQuery({
    queryKey: ["comics", "reading-list-members", listId, scope, offset],
    queryFn: () => readComicReadingListMembers(listId, offset),
    enabled: canRead,
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  const page = canRead && query.isSuccess && !query.isFetching ? query.data : null;
  // OM074: the whole list as a .cbl file for an external reader
  const [exporting, setExporting] = useState(false);
  const [exportNote, setExportNote] = useState<{ tone: "info" | "danger"; text: string } | null>(null);
  const exportCbl = async () => {
    setExporting(true);
    setExportNote(null);
    try {
      const { members, truncated } = await collectCblMembers((at) => readComicReadingListMembers(listId, at));
      const name = page?.list.name || t("comicReadingListBrowse.unnamedList");
      const blob = new Blob([buildCbl(name, members)], { type: "application/xml" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = cblFileName(name);
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
      setExportNote({ tone: "info", text: t(truncated ? "comicCbl.exportedTruncated" : "comicCbl.exported", { count: members.length }) });
    } catch (cause) {
      setExportNote({ tone: "danger", text: t("comicCbl.failed", { message: cause instanceof Error ? cause.message : String(cause) }) });
    } finally {
      setExporting(false);
    }
  };
  return (
    <WorkspaceDialog open onClose={onClose} title={t("comicReadingListBrowse.readingListMembers")} width="3xl">
      <div className="grid min-w-0 gap-3">
        {!canRead ? (
          <p role="status" className="text-meta text-ink-2">{t("comicReadingListBrowse.currentSignedInAccessIs")}</p>
        ) : query.isFetching || query.isPending ? (
          <p role="status" className="py-6 text-meta text-ink-2">{t("comicReadingListBrowse.loadingMembers")}</p>
        ) : query.isError ? (
          <div role="alert" className="grid gap-2 text-meta text-danger">
            <p className="break-words">{query.error.message}</p>
            <Button variant="secondary" onClick={() => void query.refetch()}>
              <UiIcon name="refresh" />{t("comicReadingListBrowse.retry")}</Button>
          </div>
        ) : null}
        {page && (
          <>
            <header className="min-w-0 border-b border-rule pb-2">
              <h3 className="break-words text-body font-semibold">
                {page.list.name || t("comicReadingListBrowse.unnamedList")}
              </h3>
              <p className="break-words text-meta text-ink-2">
                {t("comicReadingListBrowse.readOnly", { comicReadingListSourceLabel: comicReadingListSourceLabel(page.list.source), value: page.list.archivedAt ? t("comicReadingListBrowse.archived") : t("comicReadingListBrowse.active") })}</p>
            </header>
            <ol
              tabIndex={0}
              aria-label={t("comicReadingListBrowse.readingListMemberPage")}
              className="max-h-[50vh] min-h-24 divide-y divide-rule overflow-y-auto"
            >
              {page.items.map((item, index) => (
                <li
                  key={item.position}
                  className="grid min-w-0 grid-cols-[3rem_minmax(0,1fr)] gap-2 py-2 text-meta"
                >
                  <span className="text-right text-ink-3">{offset + index + 1}</span>
                  <div className="min-w-0">
                    <p className="break-words">
                      {item.seriesTitle} #{item.issueIdentifier}
                    </p>
                    {item.linkedIssue?.state === "valid" ? (
                      <a
                        className="break-words text-accent underline"
                        href={`/comics/${encodeURIComponent(item.linkedIssue.seriesIdentityId!)}`}
                      >
                        {item.linkedIssue.seriesTitle} #{item.linkedIssue.issueIdentifier}
                      </a>
                    ) : (
                      <p className="text-ink-2">
                        {item.linkedIssue ? t("comicReadingListBrowse.linkedIssueUnavailable") : t("comicReadingListBrowse.unresolvedDescriptor")}
                      </p>
                    )}
                  </div>
                </li>
              ))}
              {page.items.length === 0 && (
                <li className="py-5 text-meta text-ink-2">{t("comicReadingListBrowse.noMembersOnThisPage")}</li>
              )}
            </ol>
          </>
        )}
        {exportNote && (
          <p
            role={exportNote.tone === "danger" ? "alert" : "status"}
            className={`text-meta ${exportNote.tone === "danger" ? "text-danger" : "text-ink-2"}`}
          >
            {exportNote.text}
          </p>
        )}
        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-rule pt-2">
          <span role="status" className="text-meta text-ink-2">
            {page
              ? page.items.length
                ? `${offset + 1}-${offset + page.items.length}`
                : t("comicReadingListBrowse.0Items")
              : ""}
          </span>
          <div className="flex items-center gap-2">
            <Button
              variant="secondary"
              disabled={!page || page.items.length === 0 || exporting}
              onClick={() => exportCbl()}
            >
              {exporting ? t("comicCbl.exporting") : t("comicCbl.export")}
            </Button>
            <Button
              variant="secondary"
              aria-label={t("comicReadingListBrowse.refreshMemberPage")}
              title={t("comicReadingListBrowse.refreshMemberPage")}
              disabled={!canRead || query.isFetching}
              onClick={() => void query.refetch()}
            >
              <UiIcon name="refresh" />
            </Button>
            <Button
              variant="secondary"
              aria-label={t("comicReadingListBrowse.previousMembers")}
              title={t("comicReadingListBrowse.previousMembers")}
              disabled={!canRead || query.isFetching || offset === 0}
              onClick={() => setOffset((current) => Math.max(0, current - 50))}
            >
              <UiIcon name="chevron_left" />
            </Button>
            <Button
              variant="secondary"
              aria-label={t("comicReadingListBrowse.nextMembers")}
              title={t("comicReadingListBrowse.nextMembers")}
              disabled={!page?.pagination.hasMore || offset + 50 > 100_000}
              onClick={() => setOffset((current) => current + 50)}
            >
              <UiIcon name="chevron_right" />
            </Button>
          </div>
        </footer>
      </div>
    </WorkspaceDialog>
  );
}

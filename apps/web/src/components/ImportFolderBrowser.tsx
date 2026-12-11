import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { mixedReadScope, isCurrentMixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { Button, StateChip } from "./ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { currentFolderIgnoreAction, visibleBrowserEntries } from "../lib/workbench-ignored-folders.js";
import { UiIcon } from "./UiIcon.js";
import { t } from "../i18n/messages.js";

interface FolderPage {
  path: string;
  relativePath: string;
  parent: string | null;
  entries: { name: string; path: string; relativePath: string; directory: boolean; ignored?: boolean }[];
  nextOffset: number | null;
  /** OP102: the ignored folder that is or contains this one */
  ignored?: { id: string; relativePath: string } | null;
}

export function ImportFolderBrowser({
  rootId,
  disabled,
  onFolder,
  onFile,
  initialRelative,
  readOnly = false,
}: {
  rootId: string;
  disabled: boolean;
  onFolder: (path: string) => void;
  onFile: (path: string) => void;
  initialRelative?: string;
  readOnly?: boolean;
}) {
  const session = useSession(),
    qc = useQueryClient(),
    scope = mixedReadScope(session.data),
    role = session.data?.user.role;
  const current = () =>
    Boolean(
      scope &&
      session.isSuccess &&
      role === "admin" &&
      isCurrentMixedReadScope(qc, scope) &&
      qc.getQueryData<typeof session.data>(["session"])?.user.role === role
    );
  const [relative, setRelative] = useState(initialRelative ?? "");
  const openedInitial = useRef(false);
  const [offset, setOffset] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const [showIgnored, setShowIgnored] = useState(false);
  const [ignoreNotice, setIgnoreNotice] = useState<string | null>(null);
  const observe = useObserveMode();
  const focusAfterNavigation = useRef(false);
  const folder = useQuery({
    queryKey: ["workbench", "browse", ...(scope ?? []), role, rootId, relative, offset],
    queryFn: async ({ signal }) => {
      if (!current()) throw new Error(t("videoLibrary.scopeChanged"));
      const result = await api<FolderPage>(
        `/workbench/browse?rootId=${encodeURIComponent(rootId)}&relative=${encodeURIComponent(relative)}&offset=${offset}`,
        { signal }
      );
      if (!current()) throw new Error(t("videoLibrary.scopeChanged"));
      return result;
    },
    enabled: current() && Boolean(rootId),
  });
  useEffect(() => {
    if (
      !readOnly && initialRelative &&
      !openedInitial.current &&
      folder.isSuccess &&
      !folder.isFetching &&
      current()
    ) {
      openedInitial.current = true;
      onFolder(folder.data.path);
    }
  }, [folder.data, folder.isSuccess, folder.isFetching, initialRelative]);
  // OP102: ignore the current folder from now on, or undo that; bookkeeping only, nothing on disk
  const ignoreFolder = useMutation({
    mutationFn: (action: { kind: "ignore"; relativePath: string } | { kind: "undo"; id: string }) =>
      action.kind === "ignore"
        ? api("/workbench/ignored-folders", { method: "POST", body: JSON.stringify({ rootId, relativePath: action.relativePath }) })
        : api(`/workbench/ignored-folders/${action.id}`, { method: "DELETE" }),
    onSuccess: async (_result, action) => {
      setIgnoreNotice(action.kind === "ignore" ? t("workbenchIgnore.ignored") : t("workbenchIgnore.restored"));
      await qc.invalidateQueries({ queryKey: ["workbench", "browse"] });
      await qc.invalidateQueries({ queryKey: ["workbench", "ignored-folders"] });
    },
    onError: (error: Error) => setIgnoreNotice(error.message),
  });
  const navigate = (next: string) => {
    setIgnoreNotice(null);
    focusAfterNavigation.current = true;
    setRelative(next);
    setOffset(0);
  };
  useEffect(() => {
    if (folder.data && focusAfterNavigation.current) {
      heading.current?.focus();
      focusAfterNavigation.current = false;
    }
  }, [folder.data]);
  return (
    <section
      aria-label={t("importFolderBrowser.importFolderExplorer")}
      className="space-y-3 rounded-panel border border-rule p-3"
    >
      <p className="text-xs text-ink-2">{t(readOnly ? "activityPath.readOnly" : "importFolderBrowser.browseAMountedFolderThen")}</p>
      <nav aria-label={t("importFolderBrowser.folderNavigation")} className="flex flex-wrap gap-2">
        <Button variant="secondary" disabled={disabled || !relative} onClick={() => navigate("")}>
          {t("importFolderBrowser.mountRoot")}
        </Button>
        <Button
          variant="secondary"
          disabled={disabled || folder.data?.parent == null}
          onClick={() => navigate(folder.data!.parent!)}
        >
          {t("importFolderBrowser.parentFolder")}
        </Button>
      </nav>
      <h3 ref={heading} tabIndex={-1} className="break-all text-sm text-ink" aria-live="polite">
        {folder.data?.path ??
          (folder.isError
            ? t("importFolderBrowser.folderUnavailable")
            : t("importFolderBrowser.loadingFolder"))}
      </h3>
      {folder.isError && (
        <div role="alert">
          <p>{folder.error.message}</p>
          <Button onClick={() => void folder.refetch()}>
            {t("importFolderBrowser.retryFolder")}
          </Button>
        </div>
      )}
      {folder.isPending ? (
        <p role="status">{t("importFolderBrowser.loadingFolder")}</p>
      ) : (
        folder.data && (
          <>
            <p className="text-xs text-ink-2">
              {t("importFolderBrowser.200EntriesPerPageGrouped")}
            </p>
            {!readOnly && <FolderIgnoreControls
              page={folder.data}
              disabled={disabled || ignoreFolder.isPending || !observe.mutationsAllowed}
              observing={observe.observing}
              notice={ignoreNotice}
              onAction={(action) => ignoreFolder.mutate(action)}
            />}
            <ul className="max-h-64 divide-y divide-rule overflow-y-auto">
              {visibleBrowserEntries(folder.data.entries, showIgnored).visible.map((entry) => (
                <li key={entry.path}>
                  <button
                    type="button"
                    disabled={disabled || readOnly && !entry.directory}
                    className="flex w-full gap-2 rounded-control px-2 py-2 text-left text-sm text-ink hover:bg-raised focus-visible:outline focus-visible:outline-2"
                    onClick={() =>
                      entry.directory ? navigate(entry.relativePath) : onFile(entry.path)
                    }
                  >
                    <UiIcon name={entry.directory ? "folder" : "draft"} />
                    <span className="break-all">{entry.name}</span>
                    {entry.ignored && <StateChip tone="neutral">{t("workbenchIgnore.chip")}</StateChip>}
                    <span className="sr-only">
                      {entry.directory
                        ? t("importFolderBrowser.openFolder")
                        : readOnly ? t("activityPath.fileReadOnly") : t("importFolderBrowser.selectFileForAnalysis")}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            {(showIgnored || visibleBrowserEntries(folder.data.entries, false).hiddenCount > 0) && (
              <Button variant="ghost" aria-expanded={showIgnored} onClick={() => setShowIgnored((value) => !value)}>
                {showIgnored
                  ? t("workbenchIgnore.hideIgnored")
                  : t("workbenchIgnore.showIgnored", { count: visibleBrowserEntries(folder.data.entries, false).hiddenCount })}
              </Button>
            )}
            {!folder.data.entries.length && (
              <p className="text-sm text-ink-2">
                {t("importFolderBrowser.thisFolderIsEmptySymbolic")}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              {!readOnly && <Button disabled={disabled} onClick={() => onFolder(folder.data!.path)}>
                {t("importFolderBrowser.inspectThisFolder")}
              </Button>}
              {offset > 0 && (
                <Button variant="secondary" onClick={() => setOffset(Math.max(0, offset - 200))}>
                  {t("importFolderBrowser.previousEntries")}
                </Button>
              )}
              {folder.data.nextOffset !== null && (
                <Button variant="secondary" onClick={() => setOffset(folder.data!.nextOffset!)}>
                  {t("importFolderBrowser.moreEntries")}
                </Button>
              )}
            </div>
          </>
        )
      )}
    </section>
  );
}

/** OP102: ignore the open folder from now on, or show why it is hidden and undo that. */
function FolderIgnoreControls({
  page,
  disabled,
  observing,
  notice,
  onAction,
}: {
  page: FolderPage;
  disabled: boolean;
  observing: boolean;
  notice: string | null;
  onAction: (action: { kind: "ignore"; relativePath: string } | { kind: "undo"; id: string }) => void;
}) {
  const action = currentFolderIgnoreAction(page);
  if (action.kind === "none" && !notice) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 text-meta text-ink-2">
      {action.kind === "undo" && (
        <>
          <p>
            {action.viaParent
              ? t("workbenchIgnore.insideIgnored", { folder: action.viaParent })
              : t("workbenchIgnore.thisIgnored")}
          </p>
          <Button variant="secondary" disabled={disabled} onClick={() => onAction({ kind: "undo", id: action.id })}>
            {t("workbenchIgnore.undo")}
          </Button>
        </>
      )}
      {action.kind === "ignore" && (
        <Button
          variant="ghost"
          disabled={disabled}
          onClick={() => onAction({ kind: "ignore", relativePath: action.relativePath })}
        >
          {t("workbenchIgnore.ignore")}
        </Button>
      )}
      {observing && action.kind !== "none" && <p className="text-ink-3">{t("workbenchIgnore.observe")}</p>}
      {notice && <p role="status">{notice}</p>}
    </div>
  );
}

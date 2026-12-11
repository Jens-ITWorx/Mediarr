import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { useReplaceUrl } from "../lib/replace-url.js";
import { createLiveBatcher, createSeenIds, liveActivityBus } from "../lib/live-updates.js";
import {
  PUSH_ACTION_PARAMS,
  importNoticeToast,
  importedRef,
  liveEventId,
  parseResourceNotices,
  pushActionFromSearch,
  pushJobRetryFromSearch,
  pushSearchOutcome,
} from "../lib/notices.js";
import { toast } from "./ToastHost.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { Button } from "./ui/index.js";
import { PushJobRetryPrompt } from "./PushJobRetryPrompt.js";

/** Imports that arrive within this window become one toast ("3 titles imported"). */
const IMPORT_BUNDLE_MS = 4_000;

/**
 * VI085: a toast after an import, with the poster, title, quality and Open; several imports in a
 * few seconds are bundled. It listens to the live streams pages already hold open (no extra
 * stream) and asks the server only for the titles it then names.
 */
function ImportToasts() {
  const router = useRouter();
  useEffect(() => {
    const seen = createSeenIds();
    const batcher = createLiveBatcher<string>(
      (refs, count) => {
        void api<unknown>(`/resource-notices?refs=${encodeURIComponent(refs.slice(0, 10).join(","))}`)
          .then(parseResourceNotices)
          .catch(() => [])
          .then((items) => {
            const notice = importNoticeToast(items, count);
            if (!notice) return;
            const href = notice.href;
            toast({
              title: notice.title,
              detail: notice.detail,
              posterUrl: notice.posterUrl,
              resourceRef: count === 1 ? refs[0] : undefined,
              tone: "success",
              action: href
                ? { label: t("toast.open"), run: () => router.history.push(href) }
                : { label: t("importNotice.activity"), run: () => router.history.push("/activity") },
            });
          });
      },
      (ref) => ref,
      IMPORT_BUNDLE_MS
    );
    const off = liveActivityBus.subscribe((data) => {
      const id = liveEventId(data);
      const ref = importedRef(data);
      if (!ref || !id || !seen.first(id)) return;
      // the batch keeps each title once; its count still says how many imports arrived
      batcher.push(ref);
    });
    return () => {
      off();
      batcher.cancel();
    };
  }, [router]);
  return null;
}

/**
 * SN086: the "Search again" button of a push opens the app here. Nothing has happened yet: the
 * person confirms, and the search runs through the normal guarded route (under Observe the server
 * refuses it and this says so).
 */
function PushSearchPrompt({ resourceRef, onClose }: { resourceRef: string; onClose: () => void }) {
  const router = useRouter(), ref = resourceRef;
  const notice = useQuery({
    queryKey: ["resource-notices", ref],
    queryFn: async () => parseResourceNotices(await api<unknown>(`/resource-notices?refs=${encodeURIComponent(ref!)}`))[0] ?? null,
    enabled: ref !== null,
  });
  const search = useMutation({
    mutationFn: () => api<{ grabbed: boolean }>("/search/acquire", { method: "POST", body: JSON.stringify({ resourceRef: ref }) }),
    onSuccess: (result) => {
      toast({ title: result.grabbed ? t("pushSearch.grabbed") : t("pushSearch.nothing"), tone: result.grabbed ? "success" : "info" });
      onClose();
    },
  });
  if (!ref) return null;
  const item = notice.data ?? null;
  const outcome = search.isError ? pushSearchOutcome(search.error) : null;
  return (
    <WorkspaceDialog
      open
      width="lg"
      onClose={onClose}
      closeDisabled={search.isPending}
      {...{ title: t("pushSearch.title") }}
      description={item ? t("pushSearch.namedBody", { title: item.title }) : t("pushSearch.body")}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          {item?.href && (
            <Button variant="secondary" onClick={() => { const href = item.href!; onClose(); router.history.push(href); }}>
              {t("toast.open")}
            </Button>
          )}
          <Button variant="secondary" onClick={onClose} disabled={search.isPending}>
            {t("pushSearch.cancel")}
          </Button>
          <Button onClick={() => search.mutate()} disabled={search.isPending}>
            {t("pushSearch.confirm")}
          </Button>
        </div>
      }
    >
      {outcome && (
        <p role="alert" className="text-ui text-danger">
          {outcome === "observe" ? t("pushSearch.observe") : t("pushSearch.failed")}
        </p>
      )}
      <p className="text-meta text-ink-3">{t("pushSearch.hint")}</p>
    </WorkspaceDialog>
  );
}

function PushActionPrompt() {
  const [action, setAction] = useState<ReturnType<typeof pushActionFromSearch> | ReturnType<typeof pushJobRetryFromSearch>>(null);
  const replaceUrl = useReplaceUrl();
  useEffect(() => {
    const next = pushJobRetryFromSearch(window.location.search) ?? pushActionFromSearch(window.location.search);
    const url = new URL(window.location.href);
    if (!PUSH_ACTION_PARAMS.some(name => url.searchParams.has(name))) return;
    for (const name of PUSH_ACTION_PARAMS) url.searchParams.delete(name);
    replaceUrl(url);
    if (next) setAction(next);
  }, [replaceUrl]);
  if (!action) return null;
  return action.kind === "retry" ? <PushJobRetryPrompt jobId={action.jobId} onClose={() => setAction(null)} /> : <PushSearchPrompt resourceRef={action.ref} onClose={() => setAction(null)} />;
}

/** App-wide notices that need no page of their own (VI085, SN086). */
export function AppNotices() {
  return (
    <>
      <ImportToasts />
      <PushActionPrompt />
    </>
  );
}

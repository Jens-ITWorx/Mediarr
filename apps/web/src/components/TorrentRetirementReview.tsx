import { useState } from "react";
import type { TorrentRetirementReview as RetirementReview, TorrentRetirementReceipt as RetirementReceipt } from "@mediarr/contracts/torrent-retirement";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";

/** Explicit review of one server-owned finding. No client hash, path or delete-data option. */
export function TorrentRetirementReview({ torrentId }: { torrentId: string }) {
  const session = useSession();
  const admin = session.data?.user.role === "admin";
  const [asked, setAsked] = useState(false);
  const client = useQueryClient();
  const endpoint = `/ownership/torrents/${encodeURIComponent(torrentId)}/retirement`;
  const review = useQuery({
    queryKey: ["ownership", "torrent-retirement", torrentId],
    queryFn: () => api<RetirementReview>(endpoint),
    enabled: admin && asked,
    retry: false,
    refetchInterval: (query) => query.state.data?.receipt?.status === "queued" ? 2_000 : false,
  });
  const mutation = useMutation({
    mutationFn: async (action: "apply" | "reconcile") => {
      if (action === "reconcile") {
        if (!review.data?.receipt?.canReconcile) throw new Error(t("torrentRetirement.refreshRequired"));
        return api<RetirementReceipt>(`${endpoint}/reconcile`, { method: "POST", body: "{}" });
      }
      if (!review.data?.canApply || !review.data.revision || review.isFetching || review.error)
        throw new Error(t("torrentRetirement.refreshRequired"));
      return api<RetirementReceipt>(endpoint, {
        method: "POST",
        body: JSON.stringify({ expectedRevision: review.data.revision }),
      });
    },
    onSuccess: async (receipt) => {
      client.setQueryData<RetirementReview>(["ownership", "torrent-retirement", torrentId], {
        torrentId, canApply: false, revision: null, reason: null, deleteData: false, receipt,
      });
      await review.refetch();
    },
  });
  if (!admin) return null;
  const receipt = review.data?.receipt;
  const busy = review.isFetching || mutation.isPending;
  return (
    <div className="mt-1 grid gap-1 text-xs">
      <div>
        <Button variant="ghost" disabled={busy} onClick={() => {
          mutation.reset();
          if (asked) void review.refetch();
          else setAsked(true);
        }}>{t("torrentRetirement.review")}</Button>
      </div>
      {asked && <p>{t("torrentRetirement.explanation")}</p>}
      {review.isFetching && <p role="status">{t("torrentRetirement.checking")}</p>}
      {(review.error || mutation.error) && <p role="alert">{(mutation.error ?? review.error)?.message}</p>}
      {receipt && <p role="status">{
        receipt.status === "retired" ? t("torrentRetirement.retired")
          : receipt.status === "queued" ? t("torrentRetirement.queued")
          : t("torrentRetirement.uncertain")
      }</p>}
      {review.data && !receipt && !review.data.canApply && <p role="status">{t("torrentRetirement.held")}</p>}
      {asked && review.data?.canApply && !receipt && <div>
        <Button variant="ghost" disabled={busy || !!review.error || !!mutation.error} onClick={() => mutation.mutate("apply")}>
          {t("torrentRetirement.apply")}
        </Button>
      </div>}
      {receipt?.canReconcile && <div>
        <Button variant="ghost" disabled={busy || !!review.error} onClick={() => mutation.mutate("reconcile")}>
          {t("torrentRetirement.reconcile")}
        </Button>
      </div>}
    </div>
  );
}

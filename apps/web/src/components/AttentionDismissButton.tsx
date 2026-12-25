import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";
import { Tooltip } from "./ui/Tooltip.js";

/** Acknowledge a finished failure so it leaves Attention; History keeps it. Admin only. */
export function AttentionDismissButton({ activityId }: { activityId: string }) {
  const session = useSession();
  const observe = useObserveMode();
  const qc = useQueryClient();
  const dismiss = useMutation({
    mutationFn: () => api(`/activity/${encodeURIComponent(activityId)}/dismiss`, { method: "POST" }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["activity"] });
      void qc.invalidateQueries({ queryKey: ["activity-detail", activityId] });
    },
  });
  if (session.data?.user.role !== "admin") return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Tooltip content={observe.mutationsAllowed ? t("attentionDismiss.hint") : t("attentionDismiss.observeBlocked")}>
        <Button
          variant="ghost"
          disabled={!observe.mutationsAllowed || dismiss.isPending || dismiss.isSuccess}
          onClick={() => dismiss.mutate()}
        >
          {dismiss.isSuccess ? t("attentionDismiss.done") : t("attentionDismiss.dismiss")}
        </Button>
      </Tooltip>
      {dismiss.isError && (
        <span role="alert" className="text-meta text-danger">
          {dismiss.error instanceof Error ? dismiss.error.message : t("attentionDismiss.failed")}
        </span>
      )}
    </span>
  );
}

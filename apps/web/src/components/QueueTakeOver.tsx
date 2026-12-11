import { useMutation } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { api } from "../lib/api.js";
import { handoffHref, handoffReasonKey, parseHandoff } from "../lib/adoption-handoff.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";

/**
 * OP047: "Take over in Mediarr" on one observed queue row. It only reads the row's handoff key and
 * opens the existing adoption review with this download pre-selected; the review's preview and its
 * confirm remain the only way anything is adopted.
 */
export function QueueTakeOver({ observationId, name }: { observationId: string; name: string }) {
  const navigate = useNavigate();
  const handoff = useMutation({
    mutationFn: async () => {
      const parsed = parseHandoff(
        await api<unknown>(`/download-clients/adoption/handoff?observationId=${encodeURIComponent(observationId)}`)
      );
      if (!parsed) throw new Error(t("takeOver.failed"));
      return parsed;
    },
    onSuccess: (result) => {
      if (result.eligible) void navigate({ href: handoffHref(result.observationKey) });
    },
  });
  return (
    <span className="flex flex-wrap items-center gap-2">
      <Button
        disabled={handoff.isPending}
        aria-label={t("takeOver.actionFor", { name })}
        onClick={() => handoff.mutate()}
      >
        {handoff.isPending ? t("takeOver.opening") : t("takeOver.action")}
      </Button>
      {handoff.isError && (
        <span role="alert" className="text-meta text-ink">
          {t("takeOver.failed")}
        </span>
      )}
      {handoff.data && !handoff.data.eligible && (
        <span role="status" className="text-meta text-ink-2">
          {t(handoffReasonKey(handoff.data.reason))}
        </span>
      )}
    </span>
  );
}

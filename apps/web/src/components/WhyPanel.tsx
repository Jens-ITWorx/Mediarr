import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { englishCatalog, t, type MessageKey } from "../i18n/messages.js";
import { statusLabel } from "../lib/status-catalog.js";

/**
 * The server explains in English with a stable code; the reader gets the sentence in their own
 * language. A code this build does not know yet keeps the server's sentence.
 */
function reasonText(code: string, fallback: string): string {
  const key = `whyPanel.code.${code}`;
  return key in englishCatalog ? t(key as MessageKey) : fallback;
}

type Explanation = {
  monitored: { value: boolean; reason: string };
  files: { present: number; expected?: number };
  search: { eligible: boolean; blockers: { code: string; text: string }[] };
  representations: { slot: string; monitored: boolean; status: string; presentFiles: number }[];
  lastDecision: {
    decidedAt: string;
    winnerTitle: string | null;
    candidates: number;
    rejected: number;
    topRejections: { reason: string; count: number }[];
  } | null;
};

/** Read-only "why is this (not) being searched?" answer, loaded only when opened. */
export function WhyPanel({ resourceRef }: { resourceRef: string }) {
  const [open, setOpen] = useState(false);
  const explanation = useQuery({
    queryKey: ["explain", resourceRef],
    enabled: open,
    retry: false,
    queryFn: () => api<Explanation>(`/explain?resourceRef=${encodeURIComponent(resourceRef)}`),
  });
  const data = explanation.data;
  return (
    <details
      open={open}
      className="mt-6 border-t border-rule pt-3 text-ui text-ink-2"
      onToggle={(event) => setOpen((event.target as HTMLDetailsElement).open)}
    >
      <summary className="cursor-pointer font-medium text-ink">{t("whyPanel.whyIsThisNotBeing")}</summary>
      {explanation.isPending && open && <p role="status">{t("whyPanel.checking")}</p>}
      {explanation.isError && (
        <p className="text-danger" role="status">{t("whyPanel.theExplanationCouldNotBe")}</p>
      )}
      {data && (
        <div className="mt-2 space-y-2" role="status">
          <p>{reasonText(data.monitored.value ? "monitored" : "unmonitored", data.monitored.reason)}</p>
          <p>
            {data.search.eligible
              ? data.files.expected !== undefined && data.files.present < data.files.expected
                ? t("whyPanel.automaticSearchWillLookFor", { expected: data.files.expected - data.files.present, present: data.files.present, expected2: data.files.expected })
                : data.files.present > 0
                  ? t("whyPanel.automaticSearchConsidersUpgradesOnly", { present: data.files.present })
                  : t("whyPanel.automaticSearchWillLookFor2")
              : t("whyPanel.automaticSearchCurrentlySkipsThis")}
          </p>
          {data.search.blockers.length > 0 && (
            <ul className="list-disc pl-5">
              {data.search.blockers.map((blocker) => (
                <li key={blocker.code}>{reasonText(blocker.code, blocker.text)}</li>
              ))}
            </ul>
          )}
          {data.representations.length > 0 && (
            <p>{t("whyPanel.slots", { map: data.representations
                .map(
                  (rep) =>
                    t("residual.value0_value1_value2_value3_file_s_723dd0", { value0: rep.slot, value1: rep.monitored ? t("podcastDetailPage.monitored") : t("adultPage.notMonitored"), value2: statusLabel(rep.status), value3: rep.presentFiles })
                )
                .join("; ") })}
            </p>
          )}
          {data.lastDecision ? (
            <p>{t("whyPanel.lastDecisionFromCandidateS", { formatDateTime: formatDateTime(data.lastDecision.decidedAt), value: data.lastDecision.winnerTitle
                ? t("residual.picked_value0_dc457a", { value0: data.lastDecision.winnerTitle })
                : t("residual.no_release_was_accepted_f49fc3"), candidates: data.lastDecision.candidates, value2: data.lastDecision.topRejections.length
                ? t("residual.most_common_rejection_value0_value1_4f6b6a", { value0: data.lastDecision.topRejections[0]!.reason, value1: data.lastDecision.topRejections[0]!.count })
                : "" })}</p>
          ) : (
            <p>{t("whyPanel.noSearchDecisionHasBeen")}</p>
          )}
        </div>
      )}
    </details>
  );
}

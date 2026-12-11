import type { ClientPathCheckSummary } from "@mediarr/contracts/list-responses";
import { t } from "../i18n/messages.js";

export type PathBadgeTone = "success" | "warning" | "neutral";

/**
 * OP056 — the client row's badge for its last path check: "Paths match", "Download folder not
 * visible to Mediarr", "No proof yet" or "Check failed". Null on older servers (field absent) so
 * the row stays as it was; "never checked" when the server says no check was ever recorded.
 */
export function clientPathBadge(check: ClientPathCheckSummary | null | undefined): { tone: PathBadgeTone; text: string } | null {
  if (check === undefined) return null;
  if (check === null) return { tone: "neutral", text: t("clientPathBadge.never") };
  switch (check.verdict) {
    case "ok":
      return { tone: "success", text: t("clientPathBadge.ok") };
    case "problems":
      return {
        tone: "warning",
        text:
          check.badFolders > 0
            ? t("clientPathBadge.invisible")
            : t("clientPathBadge.mappings", { count: check.badMappings }),
      };
    case "no_evidence":
      return { tone: "neutral", text: t("clientPathBadge.noEvidence") };
    default:
      return { tone: "warning", text: t("clientPathBadge.failed") };
  }
}

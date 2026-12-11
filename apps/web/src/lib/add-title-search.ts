import { t } from "../i18n/messages.js";
import {
  classifyAcquisitionResponse,
  type AcquisitionSearchOutcome,
} from "./acquisition-search.js";

export type AddTitleSearchOutcome =
  | { status: "not_requested" }
  | { status: "unsupported" }
  | { status: "series_registered"; requestId: string; state: string }
  | AcquisitionSearchOutcome;

export function addTitleResourceRef(domain: "movie" | "series", id: string): string {
  const normalized = id.trim();
  if (!normalized) throw new Error(t("residual.added_title_identity_is_missing_a13de6"));
  return `${domain}:${normalized}`;
}

export async function runAddTitleFollowUp(input: {
  searchAfterAdd: boolean;
  domain: "movie" | "series";
  id: string;
  request: (resourceRef: string) => Promise<unknown>;
  seriesSearch?: unknown;
}): Promise<AddTitleSearchOutcome> {
  if (!input.searchAfterAdd) return { status: "not_requested" };
  if (input.domain === "series") {
    const result = input.seriesSearch;
    if (result && typeof result === "object" && !Array.isArray(result)) {
      const row = result as Record<string, unknown>;
      if (
        row.status === "scheduled" &&
        typeof row.requestId === "string" &&
        row.requestId.trim() &&
        typeof row.state === "string" &&
        ["pending", "syncing", "ready", "searching", "completed"].includes(row.state)
      )
        return { status: "series_registered", requestId: row.requestId, state: row.state };
      if (typeof row.reason === "string" && row.reason.trim())
        return { status: "failed", message: row.reason };
    }
    return { status: "failed", get message() { return t("residual.series_search_registration_was_not_confirmed_8f97d2"); } };
  }

  const resourceRef = addTitleResourceRef(input.domain, input.id);
  try {
    const result = await input.request(resourceRef);
    return classifyAcquisitionResponse(result);
  } catch (cause) {
    return {
      status: "failed",
      message: cause instanceof Error ? cause.message : t("residual.automatic_search_failed_ae2893"),
    };
  }
}

import type { CreatorPolicyFacts } from "@mediarr/contracts/list-responses";
import { t } from "../i18n/messages.js";
import { formatDate } from "./format.js";

/**
 * OM116 — the effective source policy in one sentence, e.g. "New uploads automatically, everything
 * since 1 Jan 2024, shorts excluded". Built only from what the deciding source stores.
 */
export function creatorPolicySummary(policy: CreatorPolicyFacts): string {
  const parts: string[] = [];
  switch (policy.futureMode) {
    case "auto":
      parts.push(t("creatorPolicy.future.auto"));
      break;
    case "auto-filtered":
      parts.push(t("creatorPolicy.future.autoFiltered"));
      break;
    case "review":
      parts.push(t("creatorPolicy.future.review"));
      break;
    case "paused":
      parts.push(t("creatorPolicy.future.paused"));
      break;
    default:
      parts.push(t("creatorPolicy.future.discover"));
  }
  const history = policy.initialHistory;
  if (history.kind === "all") parts.push(t("creatorPolicy.history.all"));
  else if (history.kind === "since" && history.sinceDate)
    parts.push(t("creatorPolicy.history.since", { date: formatDate(history.sinceDate.slice(0, 10)) }));
  else if (history.kind === "newest" && history.count)
    parts.push(t("creatorPolicy.history.newest", { count: history.count }));
  else if (history.kind === "review") parts.push(t("creatorPolicy.history.review"));
  else if (history.kind === "filtered") parts.push(t("creatorPolicy.history.filtered"));
  else parts.push(t("creatorPolicy.history.futureOnly"));
  const filter = policy.filter ?? {};
  if (filter.sinceDate)
    parts.push(t("creatorPolicy.filter.since", { date: formatDate(filter.sinceDate.slice(0, 10)) }));
  if (filter.minDurationSeconds)
    parts.push(t("creatorPolicy.filter.min", { minutes: Math.round(filter.minDurationSeconds / 60) }));
  if (filter.maxDurationSeconds)
    parts.push(t("creatorPolicy.filter.max", { minutes: Math.round(filter.maxDurationSeconds / 60) }));
  const kinds = policy.contentKinds ?? {};
  const onlyKinds = filter.contentKinds;
  const shortsOut = kinds.short === "ignore" || (onlyKinds && !onlyKinds.includes("short"));
  const liveOut =
    kinds.livestream === "ignore" ||
    filter.excludeLive === true ||
    (onlyKinds && !onlyKinds.includes("livestream"));
  if (shortsOut) parts.push(t("creatorPolicy.kind.shortsExcluded"));
  else if (kinds.short === "review") parts.push(t("creatorPolicy.kind.shortsReview"));
  if (liveOut) parts.push(t("creatorPolicy.kind.liveExcluded"));
  else if (kinds.livestream === "review") parts.push(t("creatorPolicy.kind.liveReview"));
  if (policy.upgrades === "on") parts.push(t("creatorPolicy.upgrades"));
  if (policy.retention?.keepLatest)
    parts.push(t("creatorPolicy.retention.keepLatest", { count: policy.retention.keepLatest }));
  if (policy.retention?.maxAgeDays)
    parts.push(t("creatorPolicy.retention.maxAge", { days: policy.retention.maxAgeDays }));
  const sentence = parts.join(", ");
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

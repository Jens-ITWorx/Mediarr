import { readVideoUpgradeBudgetHold } from "../lib/video-upgrade-budget.js";
import { formatDateTime } from "../lib/format.js";
import { t } from "../i18n/messages.js";
export function VideoUpgradeBudgetHold({ value }: { value: unknown }) {
  const hold = readVideoUpgradeBudgetHold(value);
  if (!hold) return null;
  return <p className="mt-1 text-meta text-warning">{t(`upgradeBudget.hold.${hold.reason}`)} {hold.reason === "weekly-limit" ? t("upgradeBudget.hold.reset", { date: formatDateTime(hold.resetsAt) }) : ""}</p>;
}

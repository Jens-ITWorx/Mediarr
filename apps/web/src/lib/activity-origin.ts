import type { ActivityItem } from "@mediarr/contracts";
import { t, type MessageKey } from "../i18n/messages.js";

const ORIGIN_LABEL: Record<NonNullable<ActivityItem["origin"]>, MessageKey> = {
  automatic: "activityOrigin.automatic",
  upgrade: "activityOrigin.upgrade",
  manual: "activityOrigin.manual",
  recovery: "activityOrigin.recovery",
};

/**
 * OP017: the origin chip of an Activity row: why this was grabbed. Null when the server did not
 * know it (not a grab, an older server, or no recorded search) — then the row shows no chip.
 */
export function activityOriginLabel(origin: ActivityItem["origin"]): string | null {
  return origin ? t(ORIGIN_LABEL[origin]) : null;
}

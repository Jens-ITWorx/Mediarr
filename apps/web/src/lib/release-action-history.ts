import { t } from "../i18n/messages.js";

export interface ReleaseActionEntry {
  action: "blocked" | "forgiven" | "rehunt" | "rehunt_cleared" | string;
  occurredAt: string;
  actor: string | null;
}

/** OP121: "Forgiven by jens" / "Searched again by the system" for one history line. */
export function releaseActionText(entry: ReleaseActionEntry): string {
  const what =
    entry.action === "blocked"
      ? t("releaseActions.blocked")
      : entry.action === "forgiven"
        ? t("releaseActions.forgiven")
        : entry.action === "rehunt"
          ? t("releaseActions.rehunt")
          : entry.action === "rehunt_cleared"
            ? t("releaseActions.rehuntCleared")
            : entry.action;
  return entry.actor ? t("releaseActions.by", { what, who: entry.actor }) : t("releaseActions.byUnknown", { what });
}

/** "You forgave this release before" when the history already shows that same step. */
export function triedBefore(entries: readonly ReleaseActionEntry[], action: ReleaseActionEntry["action"]): boolean {
  return entries.some((entry) => entry.action === action);
}

import { t } from "../i18n/messages.js";

/** SN098: who did it, as the Activity row's meta line. Undefined for an older server. */
export function activityActorLabel(
  actor: { kind: "user" | "system"; name: string | null } | undefined
): string | null {
  if (!actor) return null;
  if (actor.kind === "system") return t("activity.actor.system");
  return actor.name ? t("activity.actor.user", { name: actor.name }) : t("activity.actor.removed");
}

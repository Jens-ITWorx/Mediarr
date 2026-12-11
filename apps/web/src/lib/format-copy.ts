import { t } from "../i18n/messages.js";

/**
 * ST029: a custom format copied as a starting point — same conditions, tests and domains, its own
 * id, the name plus "copy", and no TRaSH link (the copy is the operator's own, not the upstream one).
 */
export function duplicateFormat<
  T extends { id: string; name: string; trashId: string | null; updatedAt: string; spec: unknown },
>(format: T, newId: string, now: Date = new Date()): T {
  return {
    ...structuredClone(format),
    id: newId,
    name: t("formatCopy.name", { name: format.name || t("policyExperience.untitled") }),
    trashId: null,
    updatedAt: now.toISOString(),
  };
}

import { t } from "../i18n/messages.js";

/** OP036: the same item and slot downloading more than once (GET /downloads/duplicate-grabs). */
export interface DuplicateGrab {
  id: string;
  releaseTitle: string;
  status: string;
  grabbedAt: string;
  downloadClientId: string | null;
  indexerId: string | null;
}
export interface DuplicateGrabGroup {
  resourceRef: string;
  slotKey: string | null;
  grabs: DuplicateGrab[];
}
export interface DuplicateGrabSummary {
  groups: DuplicateGrabGroup[];
  truncated: boolean;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** Fail-closed; a group always has at least two grabs, or it is not a duplicate. */
export function parseDuplicateGrabs(value: unknown): DuplicateGrabSummary {
  if (!isObject(value) || !Array.isArray(value.groups) || typeof value.truncated !== "boolean")
    throw new Error(t("duplicateGrabs.invalid"));
  for (const group of value.groups)
    if (
      !isObject(group) ||
      typeof group.resourceRef !== "string" ||
      !(group.slotKey === null || typeof group.slotKey === "string") ||
      !Array.isArray(group.grabs) ||
      group.grabs.length < 2 ||
      !group.grabs.every(
        (grab) => isObject(grab) && typeof grab.id === "string" && typeof grab.releaseTitle === "string" && typeof grab.status === "string"
      )
    )
      throw new Error(t("duplicateGrabs.invalid"));
  return value as unknown as DuplicateGrabSummary;
}

/** Only worth asking when at least two transfers are active; one transfer cannot be a duplicate. */
export function shouldCheckDuplicates(activeCount: number): boolean {
  return activeCount >= 2;
}

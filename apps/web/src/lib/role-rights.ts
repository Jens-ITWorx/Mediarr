import { ROLE_ACTION_MATRIX } from "@mediarr/contracts/role-actions";
import type { MessageKey } from "../i18n/messages.js";

export const ROLES = ["admin", "operator", "user"] as const;
export type Role = (typeof ROLES)[number];
export type RoleAction = keyof typeof ROLE_ACTION_MATRIX;

/** What each enforced action means to a person, in the order of the table. */
const ACTION_LABELS: Record<RoleAction, MessageKey> = {
  READ_SEARCH: "roleRights.readSearch",
  ACQUIRE_MUTATE: "roleRights.acquire",
  JOB_CONTROL: "roleRights.jobs",
  ADMIN_CONFIGURATION: "roleRights.configuration",
  SECURITY_CONTROL: "roleRights.security",
};

/**
 * SN102: the rights table per role, read from the same matrix the server enforces, so a role is
 * chosen for what it may do rather than for its name.
 */
export function roleRightsRows(): { action: RoleAction; labelKey: MessageKey; allowed: Record<Role, boolean> }[] {
  return (Object.keys(ACTION_LABELS) as RoleAction[]).map((action) => {
    const roles: readonly string[] = ROLE_ACTION_MATRIX[action];
    return {
      action,
      labelKey: ACTION_LABELS[action],
      allowed: { admin: roles.includes("admin"), operator: roles.includes("operator"), user: roles.includes("user") },
    };
  });
}

/**
 * SN103: the viewer role (`user`) may read but not change. Controls that would only ever be
 * refused for that role are hidden rather than shown disabled; the shell says once, at the top,
 * that the account reads with read-only rights. The server still enforces every permission.
 */
export function isReadOnlyRole(role: string | null | undefined): boolean {
  return role === "user";
}

/**
 * How a mutating control should appear: hidden for a read-only role, disabled when the action is
 * not possible right now for another reason (for example Observe), enabled otherwise.
 */
export function mutationControlState(
  role: string | null | undefined,
  allowedNow: boolean
): "hidden" | "disabled" | "enabled" {
  if (isReadOnlyRole(role)) return "hidden";
  return allowedNow ? "enabled" : "disabled";
}

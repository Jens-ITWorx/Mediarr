/**
 * SN099: a member whose role blocks a button can ask the administrator for that one action. The
 * administrator allows or refuses it; a decision is a record only, nothing runs automatically.
 */
export type PermissionRequestAction = "downloads.controls" | "downloads.first" | "downloads.pause" | "library.search";
export type PermissionRequestStatus = "pending" | "approved" | "denied";

export interface PermissionRequestView {
  id: string;
  action: string;
  resourceRef: string | null;
  label: string;
  status: PermissionRequestStatus;
  decidedAt: string | null;
  createdAt: string;
  requester?: string | null;
}

/** Whether "Ask the administrator" belongs next to a blocked button: a signed-in non-admin only. */
export function canAskAdmin(role: string | undefined): boolean {
  return role === "user" || role === "operator";
}

/** The answer to the member's own request, once the list of their requests is read. */
export function requestOutcome(requests: readonly PermissionRequestView[], id: string): PermissionRequestStatus | null {
  return requests.find((request) => request.id === id)?.status ?? null;
}

/** The panel opens by itself when an Attention link points at it. */
export const PERMISSION_REQUESTS_ANCHOR = "permission-requests";
export function opensPermissionPanel(hash: string): boolean {
  return hash.replace(/^#/, "") === PERMISSION_REQUESTS_ANCHOR;
}

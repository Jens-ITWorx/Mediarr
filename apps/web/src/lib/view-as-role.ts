import type { SessionResponse } from "@mediarr/contracts";

/**
 * SN095: an administrator can look at Mediarr "as" an operator or a viewer (role `user`) to check
 * menus and buttons without a test account. It is a presentation preview only:
 *  - the server still knows the real administrator; no permission is given or taken;
 *  - while previewing, the web refuses every change request itself (read-only), except signing out;
 *  - it lives in this tab's sessionStorage and ends with the bar's "Back to administrator".
 */
export type PreviewRole = "operator" | "user";
export const PREVIEW_ROLES: readonly PreviewRole[] = ["operator", "user"];

const KEY = "mediarr.viewAsRole";
const listeners = new Set<() => void>();
let current: PreviewRole | null = read();

function read(): PreviewRole | null {
  try {
    const value = typeof sessionStorage === "undefined" ? null : sessionStorage.getItem(KEY);
    return value === "operator" || value === "user" ? value : null;
  } catch {
    return null;
  }
}

export function previewRole(): PreviewRole | null {
  return current;
}

export function setPreviewRole(role: PreviewRole | null): void {
  current = role;
  try {
    if (role) sessionStorage.setItem(KEY, role);
    else sessionStorage.removeItem(KEY);
  } catch {
    /* private mode: the preview lasts for this page load */
  }
  for (const listener of listeners) listener();
}

export function subscribePreviewRole(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Only a real administrator can preview, and only as a lower role. */
export function effectiveRole(realRole: string | null | undefined, preview: PreviewRole | null): string | null | undefined {
  return realRole === "admin" && preview ? preview : realRole;
}

/** The session as the UI should see it: the role swapped while an administrator previews. */
export function sessionAsPreviewed(session: SessionResponse | null, preview: PreviewRole | null): SessionResponse | null {
  if (!session || !preview || session.user.role !== "admin") return session;
  return { ...session, user: { ...session.user, role: preview } };
}

/** Requests that stay allowed during a preview: reads, and signing out. */
export function previewAllowsRequest(path: string, method: string | undefined, preview: PreviewRole | null): boolean {
  if (!preview) return true;
  const verb = (method ?? "GET").toUpperCase();
  if (verb === "GET" || verb === "HEAD") return true;
  return path === "/auth/logout";
}

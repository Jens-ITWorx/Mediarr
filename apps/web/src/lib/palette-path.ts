/**
 * SN055: a file path pasted into the palette (for example from a log line or a notification) is
 * looked up in Mediarr's own records: the title that owns the file opens, otherwise the palette
 * says "not managed" and offers the Import Workbench. Only absolute, single-line paths qualify.
 */
export function pastedPath(text: string): string | null {
  const value = text.trim().replace(/^["']|["']$/g, "");
  if (!value.startsWith("/") || value.startsWith("//") || value.length < 3 || value.length > 4096) return null;
  if (/[\0\r\n]/.test(value) || value.split("/").some((segment) => segment === "..")) return null;
  // one path segment with a dot or two segments: "/downloads" alone is more likely a page search
  const segments = value.split("/").filter(Boolean);
  if (segments.length < 2) return null;
  return value.replace(/\/+$/, "");
}

export type PathOwnerAnswer =
  | { state: "managed"; title: string; href: string | null; resourceRef: string; claims: number }
  | { state: "managed-unresolved"; claims: number }
  | { state: "not-found" };

/** A defensive read of GET /ownership/path; anything unexpected is treated as unknown (null). */
export function readPathOwner(value: unknown): PathOwnerAnswer | null {
  const owner = (value as { owner?: unknown } | null)?.owner as Record<string, unknown> | undefined;
  if (!owner || typeof owner !== "object") return null;
  if (owner.state === "not-found") return { state: "not-found" };
  if (owner.state === "managed-unresolved" && typeof owner.claims === "number") return { state: "managed-unresolved", claims: owner.claims };
  if (owner.state === "managed" && typeof owner.title === "string" && typeof owner.resourceRef === "string")
    return {
      state: "managed",
      title: owner.title,
      href: typeof owner.href === "string" && owner.href.startsWith("/") && !owner.href.startsWith("//") ? owner.href : null,
      resourceRef: owner.resourceRef,
      claims: typeof owner.claims === "number" ? owner.claims : 0,
    };
  return null;
}

import { isValidElement, type ReactNode } from "react";

/**
 * Memo comparison for poster cards (MA030). Pages build the state chip inline, so a plain shallow
 * compare would see a new element on every render. A chip counts as unchanged when its type and its
 * primitive props (tone, text) are; one live status change then repaints one card, not the grid.
 */
type Primitive = string | number | boolean | null | undefined;

const isPrimitive = (value: unknown): value is Primitive =>
  value === null || (typeof value !== "object" && typeof value !== "function");

export function sameNode(a: ReactNode, b: ReactNode): boolean {
  if (a === b) return true;
  if (isPrimitive(a) || isPrimitive(b)) return a === b;
  if (!isValidElement(a) || !isValidElement(b)) return false;
  if (a.type !== b.type || a.key !== b.key) return false;
  const pa = a.props as Record<string, unknown>;
  const pb = b.props as Record<string, unknown>;
  const keys = new Set([...Object.keys(pa), ...Object.keys(pb)]);
  for (const key of keys) {
    const va = pa[key];
    const vb = pb[key];
    if (va === vb) continue;
    if (key === "children" && sameNode(va as ReactNode, vb as ReactNode)) continue;
    return false;
  }
  return true;
}

function sameFlatObject(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(ra), ...Object.keys(rb)]);
  for (const key of keys) if (ra[key] !== rb[key]) return false;
  return true;
}

export function samePosterCardProps(
  a: Readonly<Record<string, unknown>>,
  b: Readonly<Record<string, unknown>>
): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (key === "state") {
      if (!sameNode(a.state as ReactNode, b.state as ReactNode)) return false;
    } else if (key === "watch") {
      // The watch badge is a small plain object pages often build per render.
      if (!sameFlatObject(a.watch, b.watch)) return false;
    } else if (a[key] !== b[key]) return false;
  }
  return true;
}

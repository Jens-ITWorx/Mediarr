/**
 * OP102 — "ignore this folder from now on" in the import browser. Ignored folders stay hidden
 * unless the operator asks to see them; the current folder offers ignore or undo.
 */
export interface BrowserEntry {
  name: string;
  path: string;
  relativePath: string;
  directory: boolean;
  ignored?: boolean;
}

export function visibleBrowserEntries<T extends BrowserEntry>(
  entries: readonly T[],
  showIgnored: boolean
): { visible: T[]; hiddenCount: number } {
  if (showIgnored) return { visible: [...entries], hiddenCount: 0 };
  const visible = entries.filter((entry) => !entry.ignored);
  return { visible, hiddenCount: entries.length - visible.length };
}

export type IgnoreAction =
  | { kind: "none" }
  | { kind: "ignore"; relativePath: string }
  | { kind: "undo"; id: string; viaParent: string | null };

/** What the current folder offers: nothing at the root, ignore, or undo (possibly via a parent). */
export function currentFolderIgnoreAction(page: {
  relativePath: string;
  ignored?: { id: string; relativePath: string } | null;
}): IgnoreAction {
  const current = page.relativePath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (page.ignored)
    return {
      kind: "undo",
      id: page.ignored.id,
      viaParent: page.ignored.relativePath === current ? null : page.ignored.relativePath,
    };
  return current ? { kind: "ignore", relativePath: current } : { kind: "none" };
}

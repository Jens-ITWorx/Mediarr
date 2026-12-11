import { t, type MessageKey } from "../i18n/messages.js";
/**
 * Keyboard-first navigation (master TODO 327). Single keys and `g`-prefixed sequences, never while
 * typing in a field and never with Ctrl/Alt/Meta (those stay with the browser and the palette).
 */
export type ShortcutAction =
  | { kind: "navigate"; to: string }
  | { kind: "palette" }
  | { kind: "help" }
  /** SN058/MA106: focus the page's own search field; without one, open the palette. */
  | { kind: "filter" };

export interface ShortcutDefinition {
  keys: string;
  description: string;
  action: ShortcutAction;
}

const go = (key: string, to: string, label: MessageKey): ShortcutDefinition => ({
  keys: `g ${key}`,
  get description() { return t("residual.go_to_label_f9eaa3", { label: t(label) }); },
  action: { kind: "navigate", to },
});

export const SHORTCUTS: readonly ShortcutDefinition[] = [
  { keys: "?", get description() { return t("residual.show_keyboard_shortcuts_3d0ced"); }, action: { kind: "help" } },
  { keys: "/", get description() { return t("shortcuts.slashFilter"); }, action: { kind: "filter" } },
  go("h", "/", "nav.home"),
  go("m", "/movies", "takeoverPanel.movies"),
  go("s", "/series", "studioPage.series"),
  go("u", "/music", "existingLibraryPanel.music"),
  go("b", "/books", "studioPage.books"),
  go("a", "/audiobooks", "existingLibraryPanel.audiobooks"),
  go("p", "/podcasts", "podcastDetailPage.podcasts"),
  go("w", "/wanted", "comicsPage.wanted2"),
  go("c", "/calendar", "calendar.title"),
  go("d", "/downloads", "downloads.title"),
  go("y", "/activity", "musicTrackFiles.activity"),
  go("k", "/workbench", "residual.workbench_a4e733"),
  go("i", "/indexers", "homePage.indexers"),
  go("t", "/settings", "settingsPage.settings"),
  go("x", "/system", "settingsPage.system"),
  // SN057: the remaining main pages
  go("e", "/explorer", "nav.explorer"),
  go("l", "/collections", "nav.collections"),
  go("g", "/games", "nav.games"),
  go("o", "/comics", "nav.comics"),
];

/**
 * ST009: keys that work inside a settings editor with unsaved changes. Listed in the help dialog;
 * handled by the editor's own action bar, which presses its real Save or Discard control.
 */
export const EDITOR_SHORTCUTS: readonly { keys: string; description: string }[] = [
  { keys: "Ctrl+S", get description() { return t("shortcuts.editorSave"); } },
  { keys: "Esc", get description() { return t("shortcuts.editorDiscard"); } },
];

export interface EditorKeyEvent {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  defaultPrevented: boolean;
  repeat?: boolean;
  isComposing?: boolean;
}

/** ST009: Ctrl+S (Cmd+S on a Mac) saves, a bare Escape asks to discard; anything else is not ours. */
export function editorShortcutIntent(event: EditorKeyEvent): "save" | "discard" | null {
  if (event.defaultPrevented || event.isComposing) return null;
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "s")
    return "save";
  if (event.key === "Escape" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && !event.repeat)
    return "discard";
  return null;
}

/** SN060: shortcuts whose keys or description contain every word of the query. */
export function filterShortcuts<T extends { keys: string; description: string }>(
  shortcuts: readonly T[],
  query: string
): T[] {
  const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...shortcuts];
  return shortcuts.filter((shortcut) => {
    const haystack = `${shortcut.keys} ${shortcut.description}`.toLocaleLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

interface SearchFieldCandidate {
  disabled?: boolean;
  readOnly?: boolean;
  getClientRects(): { length: number };
  closest(selector: string): unknown;
}

/**
 * SN058/MA106: the page's own search or filter field, if one is on screen: the first enabled,
 * visible `type="search"` field (or one marked `data-page-search`) inside the main region.
 */
export function findPageSearchField<T extends SearchFieldCandidate>(root: {
  querySelectorAll(selector: string): ArrayLike<T>;
} | null): T | null {
  if (!root) return null;
  const fields = Array.from(root.querySelectorAll('input[type="search"], [data-page-search]'));
  return (
    fields.find(
      (field) =>
        !field.disabled &&
        !field.readOnly &&
        field.getClientRects().length > 0 &&
        !field.closest("[inert], [aria-hidden='true']")
    ) ?? null
  );
}

/** Whether a key event comes from a place where keys are text, not commands. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== "function") return false;
  const element = target as HTMLElement;
  return Boolean(
    element.closest(
      "input, textarea, select, [contenteditable=''], [contenteditable='true'], [contenteditable='plaintext-only'], [role='textbox'], [role='combobox']"
    )
  );
}

/**
 * Resolve one key press given the pending prefix (`"g"` after a `g`). Returns the action to run, or
 * the prefix to wait on; anything else resets.
 */
export function resolveShortcut(
  pending: string | null,
  key: string,
  shortcuts: readonly ShortcutDefinition[] = SHORTCUTS
): { action: ShortcutAction | null; pending: string | null } {
  const sequence = pending ? `${pending} ${key}` : key;
  const exact = shortcuts.find((shortcut) => shortcut.keys === sequence);
  if (exact) return { action: exact.action, pending: null };
  if (!pending && shortcuts.some((shortcut) => shortcut.keys.startsWith(`${key} `)))
    return { action: null, pending: key };
  return { action: null, pending: null };
}

/** SN059: one key, or one key after a prefix ("g f"); lowercase letters, digits, "?" and "/". */
const OWN_KEYS = /^[a-z0-9?/](?: [a-z0-9])?$/;

/** A typed combination in the stored form ("G  F" → "g f"), or null when it is not usable. */
export function normalizeShortcutKeys(input: string): string | null {
  const keys = input.trim().toLowerCase().split(/\s+/).join(" ");
  return OWN_KEYS.test(keys) ? keys : null;
}

/**
 * SN059: the shortcuts with the account's own keys applied (default keys → chosen keys). An
 * override for an unknown shortcut, or one that would collide, is ignored, so a stale or damaged
 * choice can never make two actions share a key.
 */
export function applyShortcutOverrides(
  overrides: Readonly<Record<string, string>> | undefined,
  shortcuts: readonly ShortcutDefinition[] = SHORTCUTS
): ShortcutDefinition[] {
  const result = shortcuts.map((shortcut) => ({ shortcut, keys: shortcut.keys }));
  for (const [from, to] of Object.entries(overrides ?? {})) {
    const entry = result.find((item) => item.shortcut.keys === from);
    if (!entry || !normalizeShortcutKeys(to)) continue;
    if (shortcutConflict(result.map((item) => ({ ...item.shortcut, keys: item.keys })), from, to, shortcuts)) continue;
    entry.keys = to;
  }
  return result.map(({ shortcut, keys }) =>
    keys === shortcut.keys
      ? shortcut
      : Object.defineProperties({ keys, action: shortcut.action } as ShortcutDefinition, {
          description: { get: () => shortcut.description, enumerable: true },
        })
  );
}

/**
 * The shortcut that already uses `keys` (or would make it unreachable, like "g" against "g m"),
 * ignoring the one being changed (identified by its default keys); null when the keys are free.
 */
export function shortcutConflict(
  effective: readonly ShortcutDefinition[],
  changing: string,
  keys: string,
  defaults: readonly ShortcutDefinition[] = SHORTCUTS
): ShortcutDefinition | null {
  const index = defaults.findIndex((shortcut) => shortcut.keys === changing);
  return (
    effective.find((shortcut, i) => {
      if (i === index) return false;
      return shortcut.keys === keys || shortcut.keys.startsWith(`${keys} `) || keys.startsWith(`${shortcut.keys} `);
    }) ?? null
  );
}

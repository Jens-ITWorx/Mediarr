import { describe, expect, it } from "vitest";
import { applyShortcutOverrides, normalizeShortcutKeys, resolveShortcut, shortcutConflict, SHORTCUTS } from "./shortcuts.js";
import { initialShellPreferences, normalizeShellPreferences } from "./shell-preferences.js";

describe("SN059 own shortcut keys", () => {
  it("normalizes typed keys and refuses unusable ones", () => {
    expect(normalizeShortcutKeys("  G   F ")).toBe("g f");
    expect(normalizeShortcutKeys("?")).toBe("?");
    expect(normalizeShortcutKeys("ctrl+k")).toBeNull();
    expect(normalizeShortcutKeys("g f x")).toBeNull();
  });

  it("applies an own key and the old one stops working", () => {
    const effective = applyShortcutOverrides({ "g m": "g f" });
    expect(resolveShortcut("g", "f", effective).action).toEqual({ kind: "navigate", to: "/movies" });
    expect(resolveShortcut("g", "m", effective).action).toBeNull();
    expect(effective.find((s) => s.keys === "g f")?.description).toBe(SHORTCUTS.find((s) => s.keys === "g m")?.description);
  });

  it("finds conflicts, including a prefix that would hide a sequence", () => {
    expect(shortcutConflict(SHORTCUTS, "g m", "g s")?.keys).toBe("g s");
    expect(shortcutConflict(SHORTCUTS, "?", "g")?.keys.startsWith("g ")).toBe(true);
    expect(shortcutConflict(SHORTCUTS, "g m", "g m")).toBeNull();
    expect(shortcutConflict(SHORTCUTS, "g m", "g f")).toBeNull();
  });

  it("ignores a stored choice that collides or names an unknown shortcut", () => {
    const effective = applyShortcutOverrides({ "g m": "g s", "z z": "g q" });
    expect(effective.map((s) => s.keys)).toEqual(SHORTCUTS.map((s) => s.keys));
  });
});

describe("shell preferences", () => {
  it("keeps only well-formed fields", () => {
    expect(normalizeShellPreferences({ shortcuts: { "g m": "g f", bad: "x" }, navOrder: ["/movies", "//evil", "/movies"], tourDone: true, whatsNewSeen: "2026-11", other: 1 })).toEqual({
      shortcuts: { "g m": "g f" },
      navOrder: ["/movies"],
      tourDone: true,
      whatsNewSeen: "2026-11",
    });
    expect(normalizeShellPreferences(null)).toEqual({});
  });

  it("prefers the account copy over the browser copy once one exists", () => {
    expect(initialShellPreferences({ tourDone: true }, { tourDone: false })).toEqual({ tourDone: true });
    expect(initialShellPreferences(null, { tourDone: false })).toEqual({ tourDone: false });
    expect(initialShellPreferences(null, null)).toEqual({});
  });
});

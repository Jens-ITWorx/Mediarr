import { describe, expect, it } from "vitest";
import { SHORTCUTS, filterShortcuts, findPageSearchField, isTypingTarget, resolveShortcut } from "./shortcuts.js";

describe("keyboard shortcut map", () => {
  it("resolves g-sequences, single keys and resets on anything else", () => {
    expect(resolveShortcut(null, "g")).toEqual({ action: null, pending: "g" });
    expect(resolveShortcut("g", "m")).toEqual({
      action: { kind: "navigate", to: "/movies" },
      pending: null,
    });
    expect(resolveShortcut("g", "z")).toEqual({ action: null, pending: null });
    expect(resolveShortcut(null, "?").action).toEqual({ kind: "help" });
    expect(resolveShortcut(null, "/").action).toEqual({ kind: "filter" });
    expect(resolveShortcut(null, "m")).toEqual({ action: null, pending: null });
  });

  it("has no duplicate key sequences", () => {
    const keys = SHORTCUTS.map((shortcut) => shortcut.keys);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("finds the page's own visible, enabled search field for / (SN058)", () => {
    const field = (name: string, options: { disabled?: boolean; visible?: boolean; hidden?: boolean } = {}) => ({
      name,
      disabled: options.disabled ?? false,
      readOnly: false,
      getClientRects: () => ({ length: options.visible === false ? 0 : 1 }),
      closest: () => (options.hidden ? {} : null),
    });
    const root = (fields: ReturnType<typeof field>[]) => ({ querySelectorAll: () => fields });
    expect(findPageSearchField(root([field("a", { disabled: true }), field("b", { visible: false }), field("c", { hidden: true }), field("d")]))?.name).toBe("d");
    expect(findPageSearchField(root([]))).toBeNull();
    expect(findPageSearchField(null)).toBeNull();
  });

  it("jumps to the pages that had no shortcut yet (SN057)", () => {
    expect(resolveShortcut("g", "e").action).toEqual({ kind: "navigate", to: "/explorer" });
    expect(resolveShortcut("g", "g").action).toEqual({ kind: "navigate", to: "/games" });
  });

  it("filters the overview on keys and description words (SN060)", () => {
    expect(filterShortcuts(SHORTCUTS, "")).toHaveLength(SHORTCUTS.length);
    expect(filterShortcuts(SHORTCUTS, "g d").map((s) => s.keys)).toContain("g d");
    expect(filterShortcuts(SHORTCUTS, "zzzz-nothing")).toEqual([]);
  });

  it("treats fields and comboboxes as typing targets", () => {
    const element = (match: boolean) =>
      ({ closest: () => (match ? {} : null) }) as unknown as EventTarget;
    expect(isTypingTarget(element(true))).toBe(true);
    expect(isTypingTarget(element(false))).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });
});

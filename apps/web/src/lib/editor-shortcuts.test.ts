import { describe, expect, it } from "vitest";
import { EDITOR_SHORTCUTS, SHORTCUTS, editorShortcutIntent, filterShortcuts, type EditorKeyEvent } from "./shortcuts.js";

const key = (overrides: Partial<EditorKeyEvent>): EditorKeyEvent => ({
  key: "s",
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  defaultPrevented: false,
  ...overrides,
});

describe("ST009 editor shortcuts", () => {
  it("saves on Ctrl+S and Cmd+S, whatever the letter case", () => {
    expect(editorShortcutIntent(key({ ctrlKey: true }))).toBe("save");
    expect(editorShortcutIntent(key({ metaKey: true, key: "S" }))).toBe("save");
  });

  it("leaves other combinations and plain typing alone", () => {
    expect(editorShortcutIntent(key({}))).toBeNull();
    expect(editorShortcutIntent(key({ ctrlKey: true, shiftKey: true }))).toBeNull();
    expect(editorShortcutIntent(key({ ctrlKey: true, altKey: true }))).toBeNull();
    expect(editorShortcutIntent(key({ ctrlKey: true, defaultPrevented: true }))).toBeNull();
    expect(editorShortcutIntent(key({ ctrlKey: true, isComposing: true }))).toBeNull();
  });

  it("asks to discard on a bare Escape only", () => {
    expect(editorShortcutIntent(key({ key: "Escape" }))).toBe("discard");
    expect(editorShortcutIntent(key({ key: "Escape", repeat: true }))).toBeNull();
    expect(editorShortcutIntent(key({ key: "Escape", ctrlKey: true }))).toBeNull();
    expect(editorShortcutIntent(key({ key: "Escape", defaultPrevented: true }))).toBeNull();
  });

  it("lists both keys in the shortcut overview without clashing with the navigation keys", () => {
    const all = [...SHORTCUTS, ...EDITOR_SHORTCUTS];
    expect(new Set(all.map((shortcut) => shortcut.keys)).size).toBe(all.length);
    expect(filterShortcuts(all, "ctrl+s").map((shortcut) => shortcut.keys)).toEqual(["Ctrl+S"]);
  });
});

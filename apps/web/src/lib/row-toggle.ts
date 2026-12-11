/**
 * MA071: a tap anywhere on a row toggles its checkbox, so selecting dozens of episodes is no
 * precision work. A tap on something that acts on its own (a button, link, field or label) is
 * left to that control.
 */
export const ROW_TOGGLE_IGNORE = "button, a, input, select, textarea, label, summary, [role='button'], [role='menuitem']";

export function rowClickToggles(target: { closest(selector: string): unknown } | null | undefined, selectingText = false): boolean {
  if (!target || selectingText) return false;
  return target.closest(ROW_TOGGLE_IGNORE) === null;
}
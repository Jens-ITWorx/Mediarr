/**
 * MA062: a form dialog only focuses its first field with a precise pointer. On a touch screen that
 * focus opens the keyboard over half the dialog before the person has read it. Dialogs where typing
 * is the only action (a search step, sign-in) keep their plain `autoFocus`.
 */
export function autoFocusWithFinePointer(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  return window.matchMedia("(pointer: fine)").matches;
}

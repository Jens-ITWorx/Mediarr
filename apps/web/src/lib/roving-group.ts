import type { KeyboardEvent } from "react";

/**
 * MA097: a chip or toggle group is one Tab stop; the arrow keys move between its options, Home and
 * End jump to the ends, and movement wraps. Returns null for any other key.
 */
export function rovingIndex(current: number, count: number, key: string): number | null {
  if (count <= 0 || current < 0) return null;
  switch (key) {
    case "ArrowRight":
    case "ArrowDown":
      return (current + 1) % count;
    case "ArrowLeft":
    case "ArrowUp":
      return (current - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

/**
 * The option that carries the group's Tab stop: the selected one, else the first enabled one.
 * `selected` and `disabled` are per option, in order.
 */
export function rovingTabStop(selected: readonly boolean[], disabled: readonly boolean[] = []): number {
  const chosen = selected.findIndex((value, index) => value && !disabled[index]);
  if (chosen >= 0) return chosen;
  const first = selected.findIndex((_, index) => !disabled[index]);
  return first >= 0 ? first : 0;
}

/**
 * Key handler for the group element: moves focus among its enabled options (`[data-roving]`) and,
 * for a radio group (`select`), activates the newly focused option as the ARIA radio pattern asks.
 */
export function onRovingKeyDown(event: KeyboardEvent<HTMLElement>, select = false): void {
  const options = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("[data-roving]")).filter(
    (option) => !option.matches(":disabled")
  );
  const current = options.indexOf(document.activeElement as HTMLElement);
  const next = rovingIndex(current, options.length, event.key);
  if (next === null) return;
  event.preventDefault();
  options[next]?.focus();
  if (select) options[next]?.click();
}

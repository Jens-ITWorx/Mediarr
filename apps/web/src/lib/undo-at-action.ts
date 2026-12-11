import { t } from "../i18n/messages.js";

/** OP120: one reversible action the operator just took, undoable right where it happened. */
export interface UndoReceipt {
  kind: "config-change" | "recycle-item";
  id: string;
  /** What was done, in words, shown next to the undo control. */
  label: string;
  /** When the action happened; the inline offer expires after UNDO_WINDOW_MS. */
  at: number;
}

/** The inline offer stays this long; afterwards the action is undone from Operations → history. */
export const UNDO_WINDOW_MS = 2 * 60 * 1000;

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** Reads `{ change: { changed, changeId } }` from PUT /operations/mode; null when nothing changed. */
export function modeChangeReceipt(response: unknown, label: string, now: number): UndoReceipt | null {
  if (!isObject(response) || !isObject(response.change)) return null;
  const change = response.change;
  if (change.changed !== true || typeof change.changeId !== "string" || change.changeId.length === 0) return null;
  return { kind: "config-change", id: change.changeId, label, at: now };
}

export function offerActive(receipt: UndoReceipt | null, now: number): receipt is UndoReceipt {
  return receipt !== null && now - receipt.at < UNDO_WINDOW_MS;
}

export interface UndoOutcome {
  ok: boolean;
  message: string;
}

/** Reads the POST /operations/undo result for exactly this receipt; anything unclear is a failure. */
export function undoOutcome(response: unknown, receipt: UndoReceipt): UndoOutcome {
  if (!isObject(response) || !Array.isArray(response.results))
    return { ok: false, message: t("undoAtAction.unknown") };
  const result = response.results.find(
    (entry) => isObject(entry) && entry.kind === receipt.kind && entry.id === receipt.id
  ) as Record<string, unknown> | undefined;
  if (!result || typeof result.ok !== "boolean") return { ok: false, message: t("undoAtAction.unknown") };
  return {
    ok: result.ok,
    message: result.ok
      ? t("undoAtAction.done")
      : t("undoAtAction.refused", { reason: typeof result.message === "string" ? result.message : "" }),
  };
}

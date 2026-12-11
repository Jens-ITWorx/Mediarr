import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";

/** Optional button labels, so a question can name its outcome ("Stop", "Keep running"). */
export interface ConfirmLabels {
  /** The button text; by default the verb of the question ("…verwijderen?" gives "Verwijderen"). */
  confirmLabel?: string | undefined;
  cancelLabel?: string | undefined;
}

interface ConfirmRequest extends ConfirmLabels {
  message: string;
  destructive: boolean;
  resolve: (confirmed: boolean) => void;
}

let show: ((request: ConfirmRequest) => void) | null = null;

function request(message: string, destructive: boolean, labels: ConfirmLabels = {}): Promise<boolean> {
  return new Promise((resolve) => {
    // Without a mounted host nothing can be reviewed, so the action fails closed.
    if (!show) resolve(false);
    else show({ message, destructive, resolve, ...labels });
  });
}

/**
 * A confirmation names what it asks and the button says what happens: the opening question
 * ("Indexer “X” verwijderen?") becomes the title, what follows becomes the explanation, and the
 * question's closing verb becomes the button. Without a question, the generic wording stays.
 */
export function confirmParts(
  message: string,
  destructive: boolean,
  confirmLabel?: string
): { title: string; body: string | null; confirm: string } {
  const question = /^(.+?\?)(?:\s+([\s\S]*))?$/.exec(message.trim());
  const title = question ? question[1]! : t("ux.confirm.title");
  const body = question ? question[2]?.trim() || null : message;
  const verb = question ? /([\p{L}-]+en)\?$/u.exec(question[1]!)?.[1] : undefined;
  const fallback = destructive ? t("ux.confirm.delete") : t("ux.confirm.ok");
  return {
    title,
    body,
    confirm: confirmLabel ?? (verb ? verb.charAt(0).toUpperCase() + verb.slice(1) : fallback),
  };
}

/** Asks for confirmation in the app's own dialog; resolves true only after an explicit yes. */
export function confirmAction(message: string, labels?: ConfirmLabels): Promise<boolean> {
  return request(message, false, labels);
}

/** The same question for an action that removes something, so the yes-button reads as dangerous. */
export function confirmDestructive(message: string, labels?: ConfirmLabels): Promise<boolean> {
  return request(message, true, labels);
}

export function ConfirmHost() {
  const [current, setCurrent] = useState<ConfirmRequest | null>(null);
  useEffect(() => {
    show = (next) =>
      setCurrent((previous) => {
        // Only one question at a time: an unanswered earlier one counts as no.
        previous?.resolve(false);
        return next;
      });
    return () => {
      show = null;
    };
  }, []);
  const answer = (confirmed: boolean) => {
    current?.resolve(confirmed);
    setCurrent(null);
  };
  if (!current) return null;
  const parts = confirmParts(current.message, current.destructive, current.confirmLabel);
  // On the body, so it opens on top of any other dialog that asked the question.
  return createPortal(
    <WorkspaceDialog
      open={current !== null}
      onClose={() => answer(false)}
      title={parts.title}
      description={parts.body ?? undefined}
      width="lg"
    >
      {/* MA070: on a phone the answer sits on top and Cancel at the bottom, full width and apart,
          so a thumb that misses lands on Cancel. */}
      <div className="mt-4 flex flex-col-reverse gap-4 sm:flex-row sm:flex-wrap sm:justify-end sm:gap-2 [&>button]:w-full sm:[&>button]:w-auto">
        <Button onClick={() => answer(false)}>{current?.cancelLabel ?? t("ux.confirm.cancel")}</Button>
        <Button
          variant={current?.destructive ? "danger" : "primary"}
          onClick={() => answer(true)}
        >
          {parts.confirm}
        </Button>
      </div>
    </WorkspaceDialog>,
    document.body
  );
}

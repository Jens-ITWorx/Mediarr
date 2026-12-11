import { useId, useState, type ReactNode } from "react";
import { Button, FormField, TextInput } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { t } from "../i18n/messages.js";

/**
 * Shared confirmation contract for irreversible actions: the consequence is stated explicitly, the
 * operator may be asked to type the exact name, and the dialog cannot be closed while the request
 * is in flight or its outcome is unconfirmed. Callers own the actual request.
 */
export function IrreversibleActionDialog({
  open,
  title,
  consequence,
  children,
  confirmLabel,
  typedName,
  irreversible,
  pending,
  disabled = false,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  /** One sentence naming exactly what cannot be undone (or what stays recoverable). */
  consequence: string;
  children?: ReactNode;
  confirmLabel: string;
  /** When set, the confirm button stays disabled until this exact text is typed. */
  typedName?: string | null;
  irreversible: boolean;
  pending: boolean;
  disabled?: boolean;
  onConfirm: (typed: string | undefined) => void;
  onClose: () => void;
}) {
  const inputId = useId();
  const [typed, setTyped] = useState("");
  const typedOk = !typedName || typed === typedName;
  return (
    <WorkspaceDialog open={open} onClose={onClose} title={title} width="xl" closeDisabled={pending}>
      <div className="min-w-0 space-y-3 text-left text-ui text-ink-2">
        <p
          className={`break-words border-l-2 py-2 pl-3 [overflow-wrap:anywhere] ${irreversible ? "border-danger" : "border-warning"}`}
          role="note"
        >
          <span className="font-medium text-ink">
            {irreversible ? t("irreversibleActionDialog.thisCannotBeUndone") : t("irreversibleActionDialog.recoverableForALimitedTime")}
          </span>
          {consequence}
        </p>
        {children}
        {typedName && (
          <FormField
            label={t("irreversibleActionDialog.typeToConfirm", { typedName })}
            htmlFor={inputId}
            hint={t("irreversibleActionDialog.theExactTitleIsRequired")}
          >
            <TextInput
              id={inputId}
              value={typed}
              autoComplete="off"
              spellCheck={false}
              disabled={pending}
              onChange={(event) => setTyped(event.target.value)}
            />
          </FormField>
        )}
        {/* MA070: on a phone the dangerous button sits on top, Cancel at the bottom near the thumb. */}
        <div className="flex flex-col gap-4 border-t border-rule pt-3 sm:flex-row sm:flex-wrap sm:gap-2 [&>button]:w-full sm:[&>button]:w-auto">
          <Button
            variant="danger"
            disabled={pending || disabled || !typedOk}
            onClick={() => onConfirm(typedName ? typed : undefined)}
          >
            <UiIcon name="delete" />
            {pending ? t("irreversibleActionDialog.working") : confirmLabel}
          </Button>
          <Button variant="ghost" disabled={pending} onClick={onClose}>{t("irreversibleActionDialog.cancel")}</Button>
        </div>
      </div>
    </WorkspaceDialog>
  );
}

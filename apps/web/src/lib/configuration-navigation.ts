import { useLayoutEffect, useRef } from "react";
import { confirmDestructive } from "../components/ConfirmHost.js";
import { useBlocker } from "@tanstack/react-router";
import { t } from "../i18n/messages.js";

/** Mounted editors with a dirty draft whose own route guard asks before discarding it. */
const discardGuards = new Set<symbol>();

/**
 * How many dirty drafts currently have their own discard confirmation on route navigation. The
 * shared dirty-form boundary defers to these instead of refusing outright, so the operator keeps
 * the explicit "keep editing / discard and leave" choice.
 */
export function configurationDiscardGuardCount(): number {
  return discardGuards.size;
}

/** Retain configuration drafts on route/back navigation and while an edit is in flight. */
export function useConfigurationNavigationGuard(
  dirty: boolean,
  pending: boolean,
  message: string
): void {
  const key = useRef(Symbol("configuration-discard-guard"));
  useLayoutEffect(() => {
    if (!dirty || pending) return;
    const own = key.current;
    discardGuards.add(own);
    return () => {
      discardGuards.delete(own);
    };
  }, [dirty, pending]);
  useBlocker({
    shouldBlockFn: async () => pending || (dirty && !(await confirmDestructive(message, { confirmLabel: t("ux.confirm.discard") }))),
    enableBeforeUnload: dirty || pending,
    disabled: !dirty && !pending,
    withResolver: false,
  });
}

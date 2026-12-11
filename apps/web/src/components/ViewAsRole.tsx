import { useEffect, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { SessionResponse } from "@mediarr/contracts";
import { useSession } from "../auth.js";
import { PREVIEW_ROLES, previewRole, setPreviewRole, subscribePreviewRole, type PreviewRole } from "../lib/view-as-role.js";
import { isReadOnlyRole } from "../lib/read-only-role.js";
import { t } from "../i18n/messages.js";
import { Button, SelectInput } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";

function usePreviewRole(): PreviewRole | null {
  return useSyncExternalStore(subscribePreviewRole, previewRole, () => null);
}

/** The real (un-previewed) role, straight from the cached session. */
function useRealRole(): string | null {
  const qc = useQueryClient();
  useSession();
  return qc.getQueryData<SessionResponse | null>(["session"])?.user.role ?? null;
}

/**
 * SN095: the bar across the page while an administrator views Mediarr as another role, with the
 * way back. A preview that does not belong to an administrator (another account signed in on this
 * tab) ends by itself.
 */
export function ViewAsRoleBar() {
  const preview = usePreviewRole();
  const realRole = useRealRole();
  useEffect(() => {
    if (preview && realRole !== null && realRole !== "admin") setPreviewRole(null);
  }, [preview, realRole]);
  if (!preview || realRole !== "admin") return null;
  return (
    <section
      aria-label={t("sn095.region")}
      className="flex flex-wrap items-center justify-center gap-3 border-b border-accent/50 bg-accent-muted px-4 py-2 text-meta text-ink"
    >
      <span className="inline-flex items-center gap-1.5">
        <UiIcon name="visibility" />
        {t("sn095.viewing", { role: t(`sn095.role.${preview}`) })}
      </span>
      <span className="text-ink-2">{t("sn095.readOnlyNote")}</span>
      <Button variant="secondary" onClick={() => setPreviewRole(null)}>{t("sn095.back")}</Button>
    </section>
  );
}

/** SN095: the chooser in the account area; only a real administrator sees it. */
export function ViewAsRoleChooser() {
  const preview = usePreviewRole();
  const realRole = useRealRole();
  if (realRole !== "admin") return null;
  return (
    <label className="flex items-center justify-between gap-1.5">
      {t("sn095.choose")}
      <SelectInput
        value={preview ?? ""}
        onChange={(event) => setPreviewRole((event.target.value || null) as PreviewRole | null)}
        className="min-h-11 w-auto min-w-0 px-1.5 text-meta text-ink-2 md:min-h-6"
      >
        <option value="">{t("sn095.role.admin")}</option>
        {PREVIEW_ROLES.map((role) => (
          <option key={role} value={role}>{t(`sn095.role.${role}`)}</option>
        ))}
      </SelectInput>
    </label>
  );
}

/**
 * SN103: a viewer (role `user`) reads with read-only rights; one line says so at the top instead
 * of leaving a screen of greyed-out buttons unexplained.
 */
export function ReadOnlyRoleNote() {
  const session = useSession();
  if (!isReadOnlyRole(session.data?.user.role)) return null;
  return (
    <p role="note" className="border-b border-rule bg-raised px-4 py-1.5 text-center text-meta text-ink-2">
      <UiIcon name="visibility" className="mr-1.5 align-[-0.2em] text-ink-3" />
      {t("sn103.note")}
    </p>
  );
}

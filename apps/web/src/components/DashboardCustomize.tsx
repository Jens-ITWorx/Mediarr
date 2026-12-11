import {
  DASHBOARD_BLOCKS,
  moveBlock,
  type DashboardBlockId,
  type DashboardLayout,
  type DashboardLayoutSync,
} from "../lib/dashboard-layout.js";
import { Button } from "./ui/index.js";
import { t } from "../i18n/messages.js";

/** Show, hide and reorder the Home dashboard blocks (SN004: saved per account, browser fallback). */
export function DashboardCustomize({
  layout,
  onChange,
  unavailable = [],
  sync = "local",
  phone,
}: {
  /** SN005: on a phone the list edits the phone layout; `custom` = one is saved */
  phone?: { custom: boolean; reset: () => void } | undefined;
  layout: DashboardLayout;
  onChange: (next: DashboardLayout) => void;
  /** blocks that do not apply right now are not offered (SN119) */
  unavailable?: readonly DashboardBlockId[];
  /** SN004: where the layout is kept right now */
  sync?: DashboardLayoutSync;
}) {
  const label = (id: DashboardBlockId) =>
    DASHBOARD_BLOCKS.find((block) => block.id === id)?.label ?? id;
  return (
    <details className="mt-6 border-t border-rule pt-3 text-ui">
      <summary className="flex min-h-11 cursor-pointer items-center text-ink-2 md:min-h-0">{t("dashboardCustomize.customizeDashboard")}</summary>
      <p className="mt-1 text-meta text-ink-3" role="status">{t(`homeLayoutSync.${sync}`)}</p>
      {phone && (
        <p className="mt-1 flex flex-wrap items-center gap-2 text-meta text-ink-2">
          <span>{phone.custom ? t("sn005.phoneCustom") : t("sn005.phoneDerived")}</span>
          {phone.custom && <Button variant="ghost" onClick={phone.reset}>{t("sn005.phoneReset")}</Button>}
        </p>
      )}
      <ol className="mt-2 space-y-1">
        {layout.order.map((id, index) => {
          if (unavailable.includes(id)) return null;
          const shown = !layout.hidden.includes(id);
          return (
            <li key={id} className="flex flex-wrap items-center gap-2">
              <label className="flex min-h-11 flex-1 items-center gap-2 md:min-h-0">
                <input
                  type="checkbox"
                  checked={shown}
                  onChange={(event) =>
                    onChange({
                      ...layout,
                      hidden: event.target.checked
                        ? layout.hidden.filter((hidden) => hidden !== id)
                        : [...layout.hidden, id],
                    })
                  }
                  className="h-4 w-4 accent-[var(--color-accent)]"
                />
                {label(id)}
              </label>
              <Button
                variant="ghost"
                aria-label={t("dashboardCustomize.moveUp", { label: label(id) })}
                disabled={index === 0}
                onClick={() => onChange(moveBlock(layout, id, -1))}
              >{t("dashboardCustomize.up")}</Button>
              <Button
                variant="ghost"
                aria-label={t("dashboardCustomize.moveDown", { label: label(id) })}
                disabled={index === layout.order.length - 1}
                onClick={() => onChange(moveBlock(layout, id, 1))}
              >{t("dashboardCustomize.down")}</Button>
            </li>
          );
        })}
      </ol>
    </details>
  );
}

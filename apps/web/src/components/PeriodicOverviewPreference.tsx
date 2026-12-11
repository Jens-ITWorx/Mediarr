import { useId, useSyncExternalStore } from "react";
import { useSession } from "../auth.js";
import {
  checkPeriodicOverview,
  periodicOverviewServerState,
  periodicOverviewState,
  setPeriodicOverviewEnabled,
  subscribePeriodicOverview,
} from "../lib/periodic-overview.js";
import { formatDateTime } from "../lib/format.js";
import { t } from "../i18n/messages.js";
import { Button, ExactTime, Toggle } from "./ui/index.js";
export function PeriodicOverviewPreference() {
  const session = useSession(),
    id = useId(),
    state = useSyncExternalStore(
      subscribePeriodicOverview,
      periodicOverviewState,
      periodicOverviewServerState
    );
  if (!session.isSuccess || !session.data?.user) return null;
  return (
    <section className="space-y-2 border-t border-rule pt-2">
      <p className="text-meta font-medium text-ink-2">{t("periodicOverview.title")}</p>
      <p className="text-meta text-ink-3">{t("periodicOverview.scope")}</p>
      {state.phase === "ready" && state.enabled !== null ? (
        <Toggle
          id={`${id}-enabled`}
          checked={state.enabled}
          disabled={state.busy}
          label={t("periodicOverview.enable")}
          onChange={(enabled) => void setPeriodicOverviewEnabled(enabled)}
        />
      ) : (
        <p role="status" className="text-meta text-ink-3">
          {t(`periodicOverview.phase.${state.phase === "ready" ? "checking" : state.phase}`)}
        </p>
      )}
      {state.busy && (
        <p role="status" className="text-meta">
          {t("periodicOverview.busy")}
        </p>
      )}
      {state.phase === "ready" && (
        <p className="text-meta text-ink-3">
          {t(state.enabled ? "periodicOverview.enabled" : "periodicOverview.off")}
        </p>
      )}
      {state.lastUpdatedAt !== null && (
        <p className="text-meta">
          {t("periodicOverview.updated")}{" "}
          <ExactTime at={new Date(state.lastUpdatedAt).toISOString()}>
            {formatDateTime(new Date(state.lastUpdatedAt).toISOString())}
          </ExactTime>
        </p>
      )}
      {state.enabled && state.lastUpdatedAt === null && (
        <p className="text-meta text-ink-3">{t("periodicOverview.noReceipt")}</p>
      )}
      {state.lastFailure && (
        <p role="status" className="text-meta text-warning">
          {t("periodicOverview.failed")}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button variant="ghost" disabled={state.busy} onClick={() => void checkPeriodicOverview()}>
          {t("periodicOverview.check")}
        </Button>
        {(state.hasPreference || state.enabled === true || state.phase === "unavailable") && (
          <Button
            variant="ghost"
            disabled={state.busy}
            onClick={() => void setPeriodicOverviewEnabled(false)}
          >
            {t("periodicOverview.clear")}
          </Button>
        )}
      </div>
      <details className="text-meta text-ink-3">
        <summary className="min-h-11 cursor-pointer md:min-h-0">
          {t("periodicOverview.details")}
        </summary>
        <p className="mt-1">{t("periodicOverview.boundary")}</p>
      </details>
    </section>
  );
}

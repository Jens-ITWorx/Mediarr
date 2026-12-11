import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import {
  MAX_INSTANCES,
  MIGRATION_APPS,
  readSelection,
  setInstances,
  toggleApp,
  writeSelection,
  type AppSelection,
} from "../lib/migration-app-selection.js";
import {
  currentStepIndex,
  stepStateLabel,
  stepTitle,
  wizardApps,
  type StepState,
  type WizardInstance,
} from "../lib/migration-wizard.js";
import { appName, useSourceReadiness } from "./CutoverReadiness.js";
import { QueryErrorState, SectionLabel, StateChip, TextInput, Toggle, type StateTone } from "./ui/index.js";

const STATE_TONE: Record<StepState, StateTone> = {
  done: "success",
  attention: "warning",
  next: "info",
  todo: "neutral",
};

/** Step 1's choice, remembered per actor in this browser; the server's `optedIn` stays the truth. */
export function useAppSelection(): [AppSelection | null, (next: AppSelection) => void] {
  const session = useSession();
  const actor = session.data?.user.id ?? null;
  const [selection, setSelection] = useState<AppSelection | null>(null);
  useEffect(() => {
    setSelection(actor ? readSelection(actor) : null);
  }, [actor]);
  const update = (next: AppSelection) => {
    setSelection(next);
    if (actor) writeSelection(actor, next);
  };
  return [selection, update];
}

function StepList({ instance }: { instance: WizardInstance }) {
  const current = currentStepIndex(instance.steps);
  return (
    <ol className="mt-1">
      {instance.steps.map((step, index) => {
        const title = stepTitle(step.id);
        const isCurrent = index === current;
        return (
          <li
            key={step.id}
            aria-current={isCurrent ? "step" : undefined}
            className={`flex flex-wrap items-start gap-x-3 gap-y-1 border-b border-rule py-2 pl-3 last:border-b-0 ${isCurrent ? "border-l-4 border-l-accent bg-accent-muted" : "border-l-4 border-l-transparent"}`}
          >
            <span className="text-meta tabular-nums text-ink-3" aria-hidden="true">
              {index + 1}.
            </span>
            <div className="min-w-0 flex-1 basis-48">
              <p className="text-ui font-medium text-ink">{title}</p>
              <p className="text-meta text-ink-2">{step.detail}</p>
            </div>
            <StateChip tone={STATE_TONE[step.state]}>{stepStateLabel(step.state)}</StateChip>
            <Link
              to={step.anchor.to}
              {...(step.anchor.hash ? { hash: step.anchor.hash } : {})}
              className="text-meta text-accent underline"
            >
              {t("migrationWizard.goTo")}
              <span className="sr-only">: {title}</span>
            </Link>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * ST114: the migration center as a guided flow. Step 1 asks which old apps the operator runs (opt-in
 * per app); step 2 lists each chosen app's steps with their state, linking into the existing panels
 * below, which keep every capability. Read-only: it only reads GET /migration/source-readiness.
 */
export function MigrationWizard({
  selection,
  onChange,
}: {
  selection: AppSelection | null;
  onChange: (next: AppSelection) => void;
}) {
  const session = useSession();
  const admin = session.data?.user.role === "admin";
  const readiness = useSourceReadiness();
  if (!admin) return null;
  const now = Date.now();
  const apps = wizardApps(readiness.data ?? null, selection, now);
  return (
    <section id="migration-wizard" className="mt-8 scroll-mt-6" aria-labelledby="migration-wizard-title">
      <SectionLabel as="h2">
        <span id="migration-wizard-title">{t("migrationWizard.title")}</span>
      </SectionLabel>
      <fieldset className="min-w-0">
        <legend className="text-ui font-semibold text-ink">{t("migrationWizard.step1.title")}</legend>
        <p className="mt-1 text-meta text-ink-2">{t("migrationWizard.step1.hint")}</p>
        <ul className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4" aria-label={t("migrationWizard.step1.legend")}>
          {MIGRATION_APPS.map((app) => {
            const ticked = !!selection?.apps[app];
            return (
              <li key={app} className="flex min-w-0 flex-wrap items-center gap-2 rounded-panel border border-rule bg-raised px-3 py-1">
                <div className="flex min-h-11 flex-1 items-center">
                  <Toggle
                    id={`migration-app-${app}`}
                    label={appName(app)}
                    checked={ticked}
                    onChange={(checked) => onChange(toggleApp(selection, app, checked))}
                  />
                </div>
                {ticked && (
                  <TextInput
                    type="number"
                    min={1}
                    max={MAX_INSTANCES}
                    inputMode="numeric"
                    value={selection!.apps[app]!.instances}
                    onChange={(event) => {
                      const value = Number(event.target.value);
                      if (event.target.value !== "" && Number.isFinite(value))
                        onChange(setInstances(selection, app, value));
                    }}
                    aria-label={t("migrationWizard.step1.instances", { app: appName(app) })}
                    className="w-16"
                  />
                )}
              </li>
            );
          })}
        </ul>
      </fieldset>

      <nav className="mt-6" aria-label={t("migrationWizard.nav")}>
        <h3 className="text-ui font-semibold text-ink">{t("migrationWizard.step2.title")}</h3>
        <p className="mt-1 text-meta text-ink-2">{t("migrationWizard.step2.hint")}</p>
        {readiness.isPending && (
          <p className="py-3 text-ui text-ink-3" role="status" aria-live="polite">
            {t("migrationWizard.loading")}
          </p>
        )}
        {readiness.isError && <QueryErrorState error={readiness.error} onRetry={() => void readiness.refetch()} />}
        {apps.length === 0 ? (
          <p className="py-3 text-ui text-ink-3">{t("migrationWizard.step1.none")}</p>
        ) : (
          <ul className="mt-3 grid gap-3 lg:grid-cols-2">
            {apps.map((entry) => (
              <li key={entry.app} className="min-w-0 rounded-panel border border-rule bg-raised p-4">
                <h4 className="text-ui font-semibold text-ink">{appName(entry.app)}</h4>
                {entry.includedByApply && (
                  <p className="mt-1 text-meta text-ink-2">{t("migrationWizard.includedByApply")}</p>
                )}
                {entry.instances.map((instance) => (
                  <div key={instance.location ?? "not-connected"} className="mt-2">
                    {(entry.instances.length > 1 || instance.location === null) && (
                      <p className="text-meta text-ink-2 [overflow-wrap:anywhere]">
                        {instance.location ?? t("migrationWizard.instanceNotConnected")}
                      </p>
                    )}
                    <StepList instance={instance} />
                  </div>
                ))}
                {entry.notConnected > 0 && (
                  <p className="mt-2 text-meta text-ink-2">
                    {t("migrationWizard.notConnected", { count: entry.notConnected })}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
      </nav>
    </section>
  );
}

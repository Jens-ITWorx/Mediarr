import { t } from "../i18n/messages.js";
import { blockerText, type SourceApp, type SourceBlocker, type SourceInstance, type SourceReadiness } from "./cutover-readiness.js";
import { formatRecent } from "./format.js";
import { MIGRATION_APPS, type AppSelection, type MigrationApp } from "./migration-app-selection.js";

/** ST114: the migration center as steps per old app, read from GET /migration/source-readiness. */
export type StepId = "connect" | "apply" | "files" | "reconcile" | "shadow" | "takeover";
/** `next` is the one step to do now (aria-current); `todo` comes later. */
export type StepState = "done" | "attention" | "next" | "todo";

export interface StepAnchor {
  to: "/migration" | "/shadow";
  hash?: string;
}

export interface WizardStep {
  id: StepId;
  state: StepState;
  /** Plain-language detail: the age when done, the reason when it needs attention. */
  detail: string;
  anchor: StepAnchor;
}

export interface WizardInstance {
  /** Null for an app that was ticked but never connected. */
  location: string | null;
  steps: WizardStep[];
}

export interface WizardApp {
  app: string;
  ticked: boolean;
  /** Not ticked, but its settings were applied: applied evidence is never hidden. */
  includedByApply: boolean;
  instances: WizardInstance[];
  /** Instances the operator said they run that Mediarr has no report for yet. */
  notConnected: number;
}

export const STEP_ANCHORS: Record<StepId, StepAnchor> = {
  connect: { to: "/migration", hash: "migration-source" },
  apply: { to: "/migration", hash: "migration-apply" },
  files: { to: "/migration", hash: "migration-files" },
  reconcile: { to: "/migration", hash: "migration-prowlarr" },
  shadow: { to: "/shadow" },
  takeover: { to: "/migration", hash: "takeover" },
};

/** The steps that apply to one app; steps that do not apply are not shown at all. */
export function stepsFor(app: string): StepId[] {
  return [
    "connect",
    "apply",
    // Same rule as the server's requiresFileReconciliation.
    ...(/^(radarr|sonarr|lidarr)$/.test(app) ? (["files"] as const) : []),
    ...(app === "prowlarr" ? (["reconcile"] as const) : []),
    // The decision comparison exists for Radarr and Sonarr only.
    ...(app === "radarr" || app === "sonarr" ? (["shadow"] as const) : []),
    "takeover",
  ];
}

const CONFIG_CODES = new Set(["config_apply_failed", "config_apply_stale", "mylar_issues_incomplete", "mylar_files_missing"]);
const FILE_CODES = new Set(["files_apply_failed", "files_apply_incomplete", "files_apply_stale", "files_before_config"]);

function blockersFor(step: StepId, instance: SourceInstance): SourceBlocker[] {
  const malformedAt = (at: string | undefined) => (blocker: SourceBlocker) =>
    blocker.code === "report_malformed" && at !== undefined && blocker.at === at;
  switch (step) {
    case "apply":
      return instance.blockers.filter(
        (blocker) => CONFIG_CODES.has(blocker.code) || malformedAt(instance.configApply?.at)(blocker)
      );
    case "files":
      return instance.blockers.filter(
        (blocker) => FILE_CODES.has(blocker.code) || malformedAt(instance.filesApply?.at)(blocker)
      );
    case "reconcile":
      return instance.blockers.filter((blocker) => blocker.code === "prowlarr_indexers_missing");
    default:
      return [];
  }
}

const done = (at: string, now: number) => t("migrationWizard.doneAgo", { age: formatRecent(at, now) });

function rawStep(id: StepId, instance: SourceInstance | null, now: number): Omit<WizardStep, "anchor"> {
  const todo = { id, state: "todo" as const, detail: t(`migrationWizard.todo.${id}`) };
  if (!instance) return todo;
  const attention = (blockers: SourceBlocker[]) => ({
    id,
    state: "attention" as const,
    detail: blockers.map((blocker) => blockerText(blocker, now)).join(" "),
  });
  switch (id) {
    case "connect": {
      if (!instance.lastPreview) return instance.configApply ? { id, state: "done", detail: t("migrationWizard.connectedByApply") } : todo;
      if (instance.openConflicts.length > 0)
        return {
          id,
          state: "attention",
          detail: t("migrationWizard.openConflicts", {
            count: instance.openConflicts.length,
            name: instance.openConflicts[0]!.name,
          }),
        };
      return { id, state: "done", detail: done(instance.lastPreview.at, now) };
    }
    case "apply":
    case "files":
    case "reconcile": {
      const evidence =
        id === "apply" ? instance.configApply : id === "files" ? instance.filesApply : instance.prowlarrReconcile;
      if (!evidence) return todo;
      const blockers = blockersFor(id, instance);
      return blockers.length > 0 ? attention(blockers) : { id, state: "done", detail: done(evidence.at, now) };
    }
    case "shadow":
      return instance.shadowComparison
        ? { id, state: "done", detail: done(instance.shadowComparison.at, now) }
        : todo;
    case "takeover":
      // The takeover itself is switched in the Takeover panel; the steps never claim it happened.
      return instance.optedIn && instance.ready
        ? { id, state: "todo", detail: t("migrationWizard.takeoverReady") }
        : { id, state: "todo", detail: t("migrationWizard.todo.takeover") };
  }
}

/** The step list of one instance: the first step that is not done is the current one. */
export function instanceSteps(app: string, instance: SourceInstance | null, now: number = Date.now()): WizardStep[] {
  const steps = stepsFor(app).map((id) => ({ ...rawStep(id, instance, now), anchor: STEP_ANCHORS[id] }));
  const current = steps.findIndex((step) => step.state !== "done");
  if (current >= 0 && steps[current]!.state === "todo") steps[current] = { ...steps[current]!, state: "next" };
  return steps;
}

/** Index of the step to mark aria-current, or -1 when every step is done. */
export const currentStepIndex = (steps: WizardStep[]): number =>
  steps.findIndex((step) => step.state === "next" || step.state === "attention");

/** The apps the wizard shows: ticked ones, plus any whose settings were applied. Nothing else. */
export function wizardApps(
  readiness: SourceReadiness | null,
  selection: AppSelection | null,
  now: number = Date.now()
): WizardApp[] {
  const byApp = new Map<string, SourceApp>((readiness?.apps ?? []).map((app) => [app.app, app]));
  const extra = [...byApp.keys()].filter((app) => !(MIGRATION_APPS as readonly string[]).includes(app)).sort();
  const out: WizardApp[] = [];
  for (const app of [...MIGRATION_APPS, ...extra]) {
    const server = byApp.get(app);
    const ticked = !!selection?.apps[app as MigrationApp];
    const applied = !!server?.instances.some((instance) => instance.optedIn);
    if (!ticked && !applied) continue;
    const known = server?.instances ?? [];
    const declared = selection?.apps[app as MigrationApp]?.instances ?? 0;
    out.push({
      app,
      ticked,
      includedByApply: !ticked && applied,
      instances:
        known.length > 0
          ? known.map((instance) => ({ location: instance.location, steps: instanceSteps(app, instance, now) }))
          : [{ location: null, steps: instanceSteps(app, null, now) }],
      notConnected: known.length > 0 ? Math.max(0, declared - known.length) : Math.max(0, declared - 1),
    });
  }
  return out;
}

/** The apps whose readiness cards to show: ticked or applied. Unticked apps never read as missing. */
export function visibleApps(readiness: SourceReadiness | null, selection: AppSelection | null): Set<string> {
  return new Set(wizardApps(readiness, selection).map((app) => app.app));
}

export function stepStateLabel(state: StepState): string {
  return t(`migrationWizard.state.${state}`);
}

export function stepTitle(id: StepId): string {
  return t(`migrationWizard.step.${id}`);
}

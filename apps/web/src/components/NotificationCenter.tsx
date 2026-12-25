import { TelegramAdminActionsSettings } from "./TelegramAdminActionsSettings.js";
import { DigitalReleaseReminders } from "./DigitalReleaseReminders.js";
import { statusLabel } from "../lib/status-catalog.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { NotificationMessagePreview } from "./NotificationMessagePreview.js";
import { NotificationPublicUrl } from "./NotificationPublicUrl.js";
import { useEffect, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatClockTime, formatDateTime, formatRecent } from "../lib/format.js";
import { notificationPauseState, notificationTestState } from "../lib/notification-test.js";
import { matrixCell, toggleMatrixCell, type MatrixPatch } from "../lib/notification-matrix.js";
import { mediaKindIcon } from "../lib/media-icons.js";
import { isNewSince, newestSeen, readSeenMark, writeSeenMark } from "../lib/notification-seen.js";
import { isMutableTitleRef, mutedRefs, MUTE_CHOICES } from "../lib/notification-mutes.js";
import { UiIcon } from "./UiIcon.js";
import {
  Button,
  EmptyState,
  ExactTime,
  FormField,
  LedgerRow,
  Panel,
  SecretInput,
  SectionLabel,
  SelectInput,
  StateChip,
  TextInput,
  Toggle,
  type StateTone,
} from "./ui/index.js";
import { Tooltip } from "./ui/Tooltip.js";
import { t } from "../i18n/messages.js";
import { confirmDestructive } from "./ConfirmHost.js";
import {
  NOTIFICATION_FIELDS,
  hasStoredSecret,
  isNotificationKind,
  missingNotificationFields,
  notificationEditSettings,
  notificationEditValues,
} from "../lib/notification-fields.js";
import { QuietHoursField } from "./QuietHoursField.js";
import { formatQuietHours, parseQuietHours, quietHoursShort, type QuietHours } from "../lib/quiet-hours.js";

/**
 * Notification Center (§5).
 *
 * The two questions an operator actually has are "is this channel working?" and "why did/didn't I get
 * that?". So this surface leads with delivery health and makes ROUTING RULES first-class and
 * editable, rather than hiding a wildcard event string behind an Add form. Incidents are shown as the
 * evidence trail: what was grouped, deferred, digested or delivered.
 */

export interface NotificationTarget {
  id: string;
  kind: string;
  name: string;
  events: string[];
  enabled: boolean;
  health: "unknown" | "healthy" | "degraded" | "failing";
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  /** ST087: set when the target paused itself after repeated failures */
  pausedAt?: string | null;
  pauseAfterFailures?: number;
  /** ST089: compact (title + one line) or extended (full message); absent on older servers */
  messageFormat?: "compact" | "extended";
  /** provider settings; stored secrets arrive as the write-only marker */
  settings?: Record<string, unknown>;
}

interface Rule {
  id: string;
  targetId: string;
  name: string;
  enabled: boolean;
  priority: number;
  eventClasses: string[];
  minSeverity: "info" | "warning" | "critical";
  domains: string[];
  quietHours: string | null;
  quietHoursBypassCritical: boolean;
  groupWindowSeconds: number;
  digest: boolean;
  /** FE067: absent on servers without the option */
  watchedSeriesOnly?: boolean;
}

interface EventClassDescriptor {
  id: string;
  label: string;
  severity: "info" | "warning" | "critical";
  meaning: string;
  adminOnly: boolean;
  digestEligible: boolean;
}

interface Incident {
  id: string;
  eventClass: string;
  severity: "info" | "warning" | "critical";
  title: string;
  domain: string | null;
  resourceRef: string | null;
  occurrences: number;
  firstSeenAt: string;
  lastSeenAt: string;
  delivered: boolean;
  digestPending: boolean;
  deferredUntil: string | null;
}

const HEALTH_TONE: Record<NotificationTarget["health"], StateTone> = {
  unknown: "neutral",
  healthy: "success",
  degraded: "warning",
  failing: "danger",
};

const SEVERITY_TONE: Record<Incident["severity"], StateTone> = {
  info: "info",
  warning: "warning",
  critical: "danger",
};

function describeGrouping(rule: Rule): string {
  if (rule.digest) return "digest";
  if (rule.groupWindowSeconds === 0) return "every event";
  const minutes = Math.round(rule.groupWindowSeconds / 60);
  return `group ${minutes >= 1 ? `${minutes}m` : `${rule.groupWindowSeconds}s`}`;
}

interface DigestPreviewResponse {
  windowStart: string;
  windowEnd: string;
  truncated: boolean;
  preview: { title: string; body: string; totalIncidents: number } | null;
}

/**
 * SN090: "this is what your digest of the last day looked like", composed on the server by the real
 * digest builder from the incidents this rule really routed. Loaded only when asked for.
 */
function DigestPreview({ ruleId }: { ruleId: string }) {
  const [shown, setShown] = useState(false);
  const preview = useQuery({
    queryKey: ["notification-digest-preview", ruleId],
    queryFn: () =>
      api<DigestPreviewResponse>(`/notifications/rules/${encodeURIComponent(ruleId)}/digest-preview`),
    enabled: shown,
  });
  return (
    <div className="w-full">
      <Button onClick={() => setShown((value) => !value)} aria-expanded={shown}>
        {shown ? t("digestPreview.hide") : t("digestPreview.show")}
      </Button>
      {shown && (
        <div className="mt-2 rounded-control border border-rule bg-canvas px-3 py-2" aria-live="polite">
          {preview.isPending ? (
            <p className="text-meta text-ink-3">{t("digestPreview.loading")}</p>
          ) : preview.isError ? (
            <p role="alert" className="text-meta text-danger">
              {t("digestPreview.failed")}
            </p>
          ) : preview.data.preview === null ? (
            <p className="text-meta text-ink-3">{t("digestPreview.empty")}</p>
          ) : (
            <>
              <p className="text-meta text-ink-3">
                {t("digestPreview.window", {
                  from: formatDateTime(preview.data.windowStart),
                  to: formatDateTime(preview.data.windowEnd),
                })}
              </p>
              <p className="mt-1 text-ui font-medium">{preview.data.preview.title}</p>
              <p className="mt-1 whitespace-pre-wrap break-words text-meta text-ink-2">
                {preview.data.preview.body}
              </p>
              {preview.data.truncated && (
                <p className="mt-1 text-meta text-ink-3">{t("digestPreview.truncated")}</p>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** One routing rule, inline-editable. Rules are ordered by priority, so the order shown is real. */
function RuleRow({
  rule,
  classes,
  effectsDisabled,
  disabledReason,
}: {
  rule: Rule;
  classes: EventClassDescriptor[];
  effectsDisabled: boolean;
  disabledReason: string;
}) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [quiet, setQuiet] = useState<QuietHours | null>(() => parseQuietHours(rule.quietHours));
  const invalidate = () => qc.invalidateQueries({ queryKey: ["notification-rules"] });
  const update = useMutation({
    mutationFn: (patch: Partial<Rule>) =>
      api(`/notifications/rules/${rule.id}`, { method: "PUT", body: JSON.stringify(patch) }),
    onSettled: invalidate,
  });
  const remove = useMutation({
    mutationFn: () => api(`/notifications/rules/${rule.id}`, { method: "DELETE" }),
    onSettled: invalidate,
  });

  const coverage =
    rule.eventClasses.length === 0
      ? t("notificationCenter.allEvents", { minSeverity: rule.minSeverity })
      : t("residual.value0_of_value1_events_value2_885f0a", { value0: rule.eventClasses.length, value1: classes.length, value2: rule.minSeverity });

  return (
    <div className="border-b border-rule last:border-b-0">
      {update.isError && <p role="alert" className="mt-2 text-ui text-danger">{update.error.message || t("settings.error.request")}</p>}
      {remove.isError && <p role="alert" className="mt-2 text-ui text-danger">{remove.error.message || t("settings.error.request")}</p>}
      <LedgerRow
        state={
          <StateChip tone={rule.enabled ? "info" : "neutral"}>
            {rule.enabled ? t("notificationCenter.active") : t("notificationCenter.off")}
          </StateChip>
        }
        metrics={describeGrouping(rule)}
      >
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-meta text-ink-3">#{rule.priority}</span>
          <span className="text-ui font-medium">{rule.name}</span>
          <span className="text-meta text-ink-3">{coverage}</span>
          {rule.domains.length > 0 && (
            <span className="text-meta text-ink-3">{rule.domains.join(" ")}</span>
          )}
          {rule.quietHours && (
            <span className="text-meta text-ink-3">{t("notificationCenter.quiet", { quietHours: quietHoursShort(rule.quietHours) ?? rule.quietHours, value: rule.quietHoursBypassCritical ? t("notificationCenter.criticalPasses") : "" })}
            </span>
          )}
          <span className="ml-auto flex gap-2">
            <Button onClick={() => setOpen((v) => !v)} aria-expanded={open}>
              {open ? t("notificationCenter.close") : t("notificationCenter.edit")}
            </Button>
            <Button
              onClick={async () => {
                if ((await confirmDestructive(t("notificationCenter.deleteTheNotificationRule", { name: rule.name })))) remove.mutate();
              }}
              disabled={effectsDisabled || remove.isPending}
              title={effectsDisabled ? disabledReason : undefined}
            >{t("notificationCenter.delete")}</Button>
          </span>
        </div>
      </LedgerRow>

      {open && (
        <form
          className="grid gap-3 border-t border-rule bg-interactive/40 px-3 py-3 sm:grid-cols-2"
          onSubmit={(e: FormEvent<HTMLFormElement>) => {
            e.preventDefault();
            if (effectsDisabled) return;
            const data = new FormData(e.currentTarget);
            update.mutate({
              name: String(data.get("name") ?? rule.name),
              priority: Number(data.get("priority") ?? rule.priority),
              minSeverity: String(
                data.get("minSeverity") ?? rule.minSeverity
              ) as Rule["minSeverity"],
              domains: String(data.get("domains") ?? "")
                .split(/[,\s]+/)
                .filter(Boolean),
              quietHours: quiet ? formatQuietHours(quiet) : null,
              groupWindowSeconds: Number(data.get("groupWindowSeconds") ?? rule.groupWindowSeconds),
              eventClasses: data.getAll("eventClasses").map(String),
            }, { onSuccess: () => setOpen(false) });
          }}
        >
          <label className="text-meta text-ink-2">{t("notificationCenter.name")}<TextInput name="name" defaultValue={rule.name} className="mt-1" />
          </label>
          <label className="text-meta text-ink-2">{t("notificationCenter.priorityLowerWinsTies")}<TextInput
              name="priority"
              type="number"
              min={0}
              defaultValue={String(rule.priority)}
              className="mt-1"
            />
          </label>
          <label className="text-meta text-ink-2">{t("notificationCenter.minimumSeverity")}<SelectInput name="minSeverity" defaultValue={rule.minSeverity} className="mt-1">
              <option value="info">{t("notificationCenter.infoEverything")}</option>
              <option value="warning">{t("notificationCenter.warningNeedsAttention")}</option>
              <option value="critical">{t("notificationCenter.criticalActNow")}</option>
            </SelectInput>
          </label>
          <label className="text-meta text-ink-2">{t("notificationCenter.domainsBlankAll")}<TextInput
              name="domains"
              defaultValue={rule.domains.join(" ")}
              placeholder={t("notificationCenter.seriesMovieBook")}
              className="mt-1"
            />
          </label>
          <QuietHoursField value={quiet} onChange={setQuiet} />
          <label className="text-meta text-ink-2">{t("notificationCenter.groupingWindowSeconds")}<TextInput
              name="groupWindowSeconds"
              type="number"
              min={0}
              defaultValue={String(rule.groupWindowSeconds)}
              className="mt-1"
            />
          </label>
          <fieldset className="sm:col-span-2">
            <legend className="mb-1.5 text-meta text-ink-2">{t("notificationCenter.eventCoverageNoneSelectedMeans")}</legend>
            <div className="grid max-h-52 grid-cols-1 gap-1 overflow-y-auto sm:grid-cols-2">
              {classes.map((cls) => (
                <label key={cls.id} className="flex items-start gap-2 text-meta text-ink-2">
                  <input
                    type="checkbox"
                    name="eventClasses"
                    value={cls.id}
                    defaultChecked={rule.eventClasses.includes(cls.id)}
                    className="mt-0.5"
                  />
                  <span>
                    <span className="font-medium">{cls.label}</span>
                    <span className="block text-meta text-ink-3">{cls.meaning}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
            {effectsDisabled ? (
              <p className="w-full text-meta text-warning">{disabledReason}</p>
            ) : null}
            <Toggle
              id={`rule-enabled-${rule.id}`}
              label={t("notificationCenter.ruleEnabled")}
              checked={rule.enabled}
              disabled={effectsDisabled || update.isPending}
              onChange={(checked) => update.mutate({ enabled: checked })}
            />
            <Toggle
              id={`rule-digest-${rule.id}`}
              label={t("notificationCenter.holdForDigestInsteadOf")}
              checked={rule.digest}
              disabled={effectsDisabled || update.isPending}
              onChange={(checked) => update.mutate({ digest: checked })}
            />
            <Toggle
              id={`rule-bypass-${rule.id}`}
              label={t("notificationCenter.criticalBypassesQuietHours")}
              checked={rule.quietHoursBypassCritical}
              disabled={effectsDisabled || update.isPending}
              onChange={(checked) => update.mutate({ quietHoursBypassCritical: checked })}
            />
            {rule.digest && <DigestPreview ruleId={rule.id} />}
            {rule.watchedSeriesOnly !== undefined ? (
              <div className="grid gap-0.5">
                <Toggle
                  id={`rule-watched-${rule.id}`}
                  label={t("notificationCenter.watchedSeriesOnly")}
                  checked={rule.watchedSeriesOnly}
                  disabled={effectsDisabled || update.isPending}
                  onChange={(checked) => update.mutate({ watchedSeriesOnly: checked })}
                />
                <p className="text-meta text-ink-3">{t("notificationCenter.watchedSeriesOnlyHint")}</p>
              </div>
            ) : null}
            <DirtyFormActions native nativeBaselineKey={JSON.stringify(classes.map(item => item.id))} additionalDirty={JSON.stringify(quiet) !== JSON.stringify(parseQuietHours(rule.quietHours))} busy={update.isPending} label={rule.name} cancel onCancel={() => setQuiet(parseQuietHours(rule.quietHours))} className="flex flex-wrap gap-2"><Button
              type="submit"
              variant="primary"
              disabled={effectsDisabled || update.isPending}
              title={effectsDisabled ? disabledReason : undefined}
            >{t("notificationCenter.saveRule")}</Button></DirtyFormActions>
          </div>
        </form>
      )}
    </div>
  );
}

/**
 * Edit a target's name, whether it sends, and its provider settings. Secrets are write-only: a
 * stored secret is never shown and a blank secret field keeps it.
 */
function TargetEditForm({
  target,
  disabled,
  disabledReason,
  onDone,
}: {
  target: NotificationTarget;
  disabled: boolean;
  disabledReason: string;
  onDone: () => void;
}) {
  const qc = useQueryClient();
  const [name, setName] = useState(target.name);
  const [enabled, setEnabled] = useState(target.enabled);
  const [values, setValues] = useState<Record<string, string>>(() => notificationEditValues(target.kind, target.settings));
  const [problem, setProblem] = useState<string | null>(null);
  const fields = isNotificationKind(target.kind) ? NOTIFICATION_FIELDS[target.kind] : [];
  const save = useMutation({
    mutationFn: () =>
      api(`/notifications/targets/${encodeURIComponent(target.id)}`, {
        method: "PUT",
        body: JSON.stringify({
          name: name.trim(),
          enabled,
          ...(fields.length > 0 && target.settings
            ? { settings: notificationEditSettings(target.kind, target.settings, values) }
            : {}),
        }),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["notification-targets"] });
      void qc.invalidateQueries({ queryKey: ["notification-preview", target.id] });
      onDone();
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (disabled || save.isPending) return;
    const missing = [
      ...(name.trim() ? [] : [t("notificationEdit.name")]),
      ...(target.settings ? missingNotificationFields(target.kind, target.settings, values) : []),
    ];
    if (missing.length > 0) {
      setProblem(t("notificationEdit.missing", { fields: missing.join(", ") }));
      return;
    }
    setProblem(null);
    save.mutate();
  };
  return (
    <form onSubmit={submit} className="mb-3 grid gap-3 border border-rule p-3" aria-label={t("notificationEdit.title", { name: target.name })}>
      <div className="grid gap-3 md:grid-cols-2">
        <FormField label={t("notificationEdit.name")} htmlFor={`notification-edit-${target.id}-name`}>
          <TextInput
            id={`notification-edit-${target.id}-name`}
            value={name}
            maxLength={80}
            onChange={(event) => setName(event.target.value)}
            disabled={disabled}
          />
        </FormField>
        <div className="flex items-end">
          <Toggle
            id={`notification-edit-${target.id}-enabled`}
            label={t("notificationEdit.enabled")}
            checked={enabled}
            onChange={setEnabled}
            disabled={disabled}
          />
        </div>
      </div>
      {fields.length > 0 && target.settings && (
        <div className="grid gap-3 md:grid-cols-2">
          {fields.map((field) => {
            const id = `notification-edit-${target.id}-${field.key}`;
            const stored = hasStoredSecret(target.settings, field.key);
            const change = (value: string) => setValues((current) => ({ ...current, [field.key]: value }));
            return (
              <FormField
                key={field.key}
                label={field.label}
                htmlFor={id}
                hint={stored ? t("notificationEdit.secretKept") : undefined}
              >
                {field.options ? (
                  <SelectInput
                    id={id}
                    value={values[field.key] || field.options[0]!.value}
                    onChange={(event) => change(event.target.value)}
                    disabled={disabled}
                  >
                    {field.options.map((option) => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </SelectInput>
                ) : stored || field.type === "password" ? (
                  <SecretInput
                    id={id}
                    value={values[field.key] ?? ""}
                    autoComplete="off"
                    placeholder={stored ? t("notificationEdit.secretPlaceholder") : field.placeholder}
                    onChange={(event) => change(event.target.value)}
                    disabled={disabled}
                  />
                ) : (
                  <TextInput
                    id={id}
                    type={field.type ?? "text"}
                    value={values[field.key] ?? ""}
                    placeholder={field.placeholder}
                    onChange={(event) => change(event.target.value)}
                    disabled={disabled}
                  />
                )}
              </FormField>
            );
          })}
        </div>
      )}
      {disabled && <p className="text-meta text-warning">{disabledReason}</p>}
      {(problem || save.isError) && (
        <p role="alert" className="text-meta text-danger">
          {problem ?? (save.error instanceof Error ? save.error.message : t("settings.error.request"))}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Tooltip content={disabled ? disabledReason : undefined}>
          <Button type="submit" variant="primary" disabled={disabled || save.isPending}>
            {save.isPending ? t("notificationEdit.saving") : t("notificationEdit.save")}
          </Button>
        </Tooltip>
        <Button variant="ghost" disabled={save.isPending} onClick={onDone}>
          {t("notificationEdit.cancel")}
        </Button>
      </div>
    </form>
  );
}

function TargetCard({
  target,
  rules,
  classes,
  observeActive,
  effectsDisabled,
  disabledReason,
}: {
  target: NotificationTarget;
  rules: Rule[];
  classes: EventClassDescriptor[];
  observeActive: boolean;
  effectsDisabled: boolean;
  disabledReason: string;
}) {
  const qc = useQueryClient();
  const [adminProtected, setAdminProtected] = useState(false);
  const cardDisabled = effectsDisabled || adminProtected;
  const cardReason = adminProtected ? t("settingsPanels.finishFirst") : disabledReason;
  const parentReady = () => {
    const state = qc.getQueryState<{targets: NotificationTarget[]}>(["notification-targets"]);
    return state?.status === "success" && !state.isInvalidated && state.data?.targets.some(row => row.id === target.id && row.kind === target.kind && row.enabled === target.enabled) === true;
  };
  // SN093: the moment the service answered, and (push only) whether this person saw it arrive
  const [answeredAt, setAnsweredAt] = useState(0);
  const [receipt, setReceipt] = useState<{ got: boolean; at: number } | null>(null);
  const test = useMutation({
    // ST084: "latest" replays the newest real event this target received
    mutationFn: (source: "synthetic" | "latest" = "synthetic") =>
      api<{ ok: boolean; error?: string; noRealEvent?: boolean; replayed?: { title: string } }>(
        `/notifications/targets/${target.id}/test${source === "latest" ? "?source=latest" : ""}`,
        { method: "POST" }
      ),
    onMutate: () => setReceipt(null),
    onSuccess: () => setAnsweredAt(Date.now()),
    onSettled: () => qc.invalidateQueries({ queryKey: ["notification-targets"] }),
  });
  const testState = notificationTestState(test.data, answeredAt, target.kind);
  const pause = notificationPauseState(target);
  const resume = useMutation({
    mutationFn: () => api(`/notifications/targets/${target.id}/resume`, { method: "POST" }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["notification-targets"] }),
  });
  const remove = useMutation({
    mutationFn: () => api(`/notifications/targets/${target.id}`, { method: "DELETE" }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["notification-targets"] }),
  });
  // ST089: compact or extended messages for this target
  const format = useMutation({
    mutationFn: (value: "compact" | "extended") =>
      api(`/notifications/targets/${target.id}/format`, { method: "PUT", body: JSON.stringify({ format: value }) }),
    onSettled: async () => {
      await qc.invalidateQueries({ queryKey: ["notification-targets"] });
      await qc.invalidateQueries({ queryKey: ["notification-preview", target.id] });
    },
  });
  const addRule = useMutation({
    mutationFn: () =>
      api("/notifications/rules", {
        method: "POST",
        body: JSON.stringify({
          targetId: target.id,
          name: t("residual.new_rule_99cd24"),
          eventClasses: [],
          minSeverity: "warning",
          domains: [],
          groupWindowSeconds: 300,
        }),
      }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["notification-rules"] }),
  });

  const mine = rules.filter((r) => r.targetId === target.id);
  const [editing, setEditing] = useState(false);

  return (
    <Panel
      title={`${target.name} · ${statusLabel(target.kind)}`}
      description={
        mine.length === 0
          ? t("notificationCenter.noRoutingRulesThisTarget")
          : (Boolean(mine.length === 1) ? t("notificationCenter.routingRule", { length: mine.length }) : t("notificationCenter.routingRules", { length: mine.length }))
      }
    >
      {test.isError && <p role="alert" className="mt-2 text-ui text-danger">{test.error.message || t("settings.error.request")}</p>}
      {remove.isError && <p role="alert" className="mt-2 text-ui text-danger">{remove.error.message || t("settings.error.request")}</p>}
      {addRule.isError && <p role="alert" className="mt-2 text-ui text-danger">{addRule.error.message || t("settings.error.request")}</p>}
      <div className="flex flex-wrap items-center gap-3 pb-3">
        <StateChip tone={HEALTH_TONE[target.health]}>{target.health.toUpperCase()}</StateChip>
        <StateChip tone={target.enabled ? "info" : "neutral"}>
          {target.enabled ? t("notificationCenter.enabled") : t("notificationCenter.disabled")}
        </StateChip>
        <span className="text-meta text-ink-3">{t("notificationCenter.lastDelivery", { value: target.lastSuccessAt ? formatDateTime(target.lastSuccessAt) : t("desiredState.never") })}
        </span>
        {target.lastFailureAt && (
          <span className="text-meta text-ink-3">{t("notificationCenter.lastFailure", { formatDateTime: formatDateTime(target.lastFailureAt) })}
          </span>
        )}
        {target.consecutiveFailures > 0 && (
          <span className="text-meta text-danger">
            {(Boolean(target.consecutiveFailures === 1) ? t("notificationCenter.consecutiveFailureRetrying", { consecutiveFailures: target.consecutiveFailures }) : t("notificationCenter.consecutiveFailuresRetrying", { consecutiveFailures: target.consecutiveFailures }))}</span>
        )}
        <span className="ml-auto flex flex-wrap gap-2">
          <Button
            onClick={() => test.mutate("synthetic")}
            aria-busy={test.isPending} disabled={cardDisabled || test.isPending}
            title={cardDisabled ? cardReason : undefined}
          >
            {observeActive ? t("notificationCenter.testDeniedInObserve") : t("notificationCenter.sendTest") + (test.isPending ? ` · ${t("common.loading")}` : "")}
          </Button>
          {target.kind !== "webpush" && !observeActive && (
            <Button
              variant="ghost"
              onClick={() => test.mutate("latest")}
              aria-busy={test.isPending} disabled={cardDisabled || test.isPending}
            >
              {t("st084.testLatest")}
            </Button>
          )}
          <Button
            variant="ghost"
            aria-expanded={editing}
            onClick={() => setEditing((value) => !value)}
          >{t("notificationEdit.edit")}</Button>
          <Button
            onClick={() => addRule.mutate()}
            disabled={cardDisabled || addRule.isPending}
            title={cardDisabled ? cardReason : undefined}
          >{t("notificationCenter.addRule")}</Button>
          <Button
            onClick={async () => {
              if (
                (await confirmDestructive(
                  t("notificationCenter.deleteTheNotificationTargetNotifications", { name: target.name })
                ))
              )
                remove.mutate();
            }}
            disabled={cardDisabled || remove.isPending}
            title={cardDisabled ? cardReason : undefined}
          >{t("notificationCenter.removeTarget")}</Button>
        </span>
      </div>

      {editing && (
        <TargetEditForm
          target={target}
          disabled={cardDisabled}
          disabledReason={cardReason}
          onDone={() => setEditing(false)}
        />
      )}

      {pause.kind === "paused" ? (
        <div className="mb-3 flex flex-wrap items-center gap-3 border-l-4 border-warning bg-warning/10 px-3 py-2" role="status">
          <p className="min-w-0 flex-1 text-meta text-ink">
            {t("st087.paused", { count: target.consecutiveFailures, since: formatDateTime(pause.since) })}
          </p>
          <Button
            variant="secondary"
            onClick={() => resume.mutate()}
            disabled={cardDisabled || resume.isPending}
          >
            {resume.isPending ? t("st087.resuming") : t("st087.resume")}
          </Button>
          {resume.isError && <p role="alert" className="w-full text-meta text-danger">{t("st087.resumeFailed")}</p>}
        </div>
      ) : pause.kind === "nearPause" ? (
        <p className="mb-3 text-meta text-ink-3">{t("st087.nearPause", { count: pause.failuresLeft })}</p>
      ) : null}
      {target.lastError && (
        <p className="mb-3 border-l-4 border-danger bg-danger/10 px-3 py-2 text-meta">
          {target.lastError}
        </p>
      )}
      {testState && (
        <div className="mb-3" role="status">
          {/* SN093: when the service accepted it, or the service's exact error */}
          <p className={`text-meta ${testState.kind === "delivered" ? "text-success" : testState.kind === "noRealEvent" ? "text-ink-2" : "text-danger"}`}>
            {testState.kind === "delivered"
              ? testState.replayedTitle
                ? t("st084.replayedAt", { title: testState.replayedTitle, time: formatClockTime(testState.at) })
                : t("notificationCenter.testDeliveredAt", { time: formatClockTime(testState.at) })
              : testState.kind === "noRealEvent"
                ? t("st084.noRealEvent")
                : t("notificationCenter.testFailed", { error: testState.error ?? t("residual.unknown_error_3e4443") })}
          </p>
          {testState.kind === "delivered" && testState.askReceipt && (
            receipt === null ? (
              <span className="mt-1 flex flex-wrap items-center gap-2">
                <Button variant="ghost" onClick={() => setReceipt({ got: true, at: Date.now() })}>{t("notificationCenter.gotIt")}</Button>
                <Button variant="ghost" onClick={() => setReceipt({ got: false, at: Date.now() })}>{t("notificationCenter.notReceived")}</Button>
              </span>
            ) : (
              <p className="mt-1 text-meta text-ink-2">
                {receipt.got
                  ? t("notificationCenter.receiptConfirmed", { time: formatClockTime(receipt.at) })
                  : t("notificationCenter.notReceivedHint")}
              </p>
            )
          )}
        </div>
      )}

      {target.messageFormat && target.kind !== "webpush" ? (
        <div className="mb-3 max-w-md">
          <FormField label={t("notificationFormat.label")} htmlFor={`${target.id}-message-format`} hint={t(target.messageFormat === "compact" ? "notificationFormat.compactHint" : "notificationFormat.extendedHint")}>
            <SelectInput
              id={`${target.id}-message-format`}
              value={target.messageFormat}
              disabled={cardDisabled || format.isPending}
              onChange={(event) => format.mutate(event.target.value as "compact" | "extended")}
            >
              <option value="extended">{t("notificationFormat.extended")}</option>
              <option value="compact">{t("notificationFormat.compact")}</option>
            </SelectInput>
          </FormField>
          {format.isError ? <p role="alert" className="mt-1 text-meta text-danger">{format.error.message}</p> : null}
        </div>
      ) : null}
      {target.kind === "telegram" && <TelegramAdminActionsSettings targetId={target.id} targetEnabled={target.enabled} parentReady={parentReady} onProtectedChange={setAdminProtected} />}
      <NotificationMessagePreview targetId={target.id} targetName={target.name} />
      {mine.length === 0 ? (
        <p className="text-ui text-ink-3">{t("notificationCenter.addARuleToDecide")}</p>
      ) : (
        <div>
          {mine.map((rule) => (
            <RuleRow
              key={rule.id}
              rule={rule}
              classes={classes}
              effectsDisabled={cardDisabled}
              disabledReason={cardReason}
            />
          ))}
        </div>
      )}
    </Panel>
  );
}

/**
 * ST085: every routing rule summarised as targets (columns) × event classes (rows). A cell flips
 * through the same rule PUT the rule editor uses; the rule's minimum severity still applies.
 */
function RoutingMatrix({
  targets,
  rules,
  classes,
  effectsDisabled,
}: {
  targets: NotificationTarget[];
  rules: Rule[];
  classes: EventClassDescriptor[];
  effectsDisabled: boolean;
}) {
  const qc = useQueryClient();
  const allClassIds = classes.map((c) => c.id);
  const flip = useMutation({
    mutationFn: async (patches: MatrixPatch[]) => {
      for (const { ruleId, ...patch } of patches)
        await api(`/notifications/rules/${ruleId}`, { method: "PUT", body: JSON.stringify(patch) });
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ["notification-rules"] }),
  });
  if (targets.length === 0 || classes.length === 0) return null;
  return (
    <section aria-label={t("st085.title")} className="space-y-2">
      <SectionLabel>{t("st085.title")}</SectionLabel>
      <p className="text-meta text-ink-3">{t("st085.hint")}</p>
      <div className="overflow-x-auto rounded-control border border-rule">
        <table className="w-full min-w-max text-meta">
          <caption className="sr-only">{t("st085.title")}</caption>
          <thead>
            <tr className="border-b border-rule bg-shell/35">
              <th scope="col" className="px-3 py-2 text-left font-semibold">{t("st085.eventClass")}</th>
              {targets.map((target) => (
                <th key={target.id} scope="col" className="px-3 py-2 text-left font-semibold">
                  {target.name}
                  <span className="block font-normal text-ink-3">{statusLabel(target.kind)}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {classes.map((eventClass) => (
              <tr key={eventClass.id} className="border-b border-rule last:border-b-0">
                <th scope="row" className="px-3 py-1.5 text-left font-normal text-ink-2">{eventClass.label}</th>
                {targets.map((target) => {
                  const cell = matrixCell(rules, target.id, eventClass.id);
                  if (cell === "noRule")
                    return <td key={target.id} className="px-3 py-1.5 text-ink-3">{t("st085.noRule")}</td>;
                  const routed = cell === "routed";
                  return (
                    <td key={target.id} className="px-3 py-1 text-center">
                      <Button
                        variant="ghost"
                        aria-pressed={routed}
                        aria-label={t(routed ? "st085.turnOff" : "st085.turnOn", { event: eventClass.label, target: target.name })}
                        disabled={effectsDisabled || flip.isPending}
                        onClick={() => {
                          const patches = toggleMatrixCell(rules, target.id, eventClass.id, allClassIds);
                          if (patches) flip.mutate(patches);
                        }}
                      >
                        {routed ? t("st085.on") : t("st085.off")}
                      </Button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {flip.isError && <p role="alert" className="text-meta text-danger">{t("st085.failed")}</p>}
    </section>
  );
}

function safeLocalStorage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

interface TitleMute {
  id: string;
  resourceRef: string;
  title: string;
  mutedUntil: string | null;
  createdAt: string;
}

/** SN089: the titles muted from a notification, each with a way back. */
function MutedTitles({
  mutes,
  disabled,
  disabledReason,
}: {
  mutes: TitleMute[];
  disabled: boolean;
  disabledReason: string;
}) {
  const qc = useQueryClient();
  const lift = useMutation({
    mutationFn: (id: string) => api(`/notifications/mutes/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["notification-mutes"] }),
  });
  if (mutes.length === 0) return null;
  return (
    <section aria-labelledby="muted-titles-heading" className="mt-4">
      <h3 id="muted-titles-heading" className="text-meta font-medium text-ink-2">
        {t("notificationMutes.heading", { count: mutes.length })}
      </h3>
      {disabled && <p className="text-meta text-warning">{disabledReason}</p>}
      {lift.isError && (
        <p role="alert" className="text-meta text-danger">
          {lift.error.message}
        </p>
      )}
      <ul className="mt-1 divide-y divide-rule">
        {mutes.map((mute) => (
          <li key={mute.id} className="flex flex-wrap items-center gap-3 py-2">
            <span className="text-ui">{mute.title}</span>
            <span className="text-meta text-ink-3">
              {mute.mutedUntil
                ? t("notificationMutes.until", { date: formatDateTime(mute.mutedUntil) })
                : t("notificationMutes.forever")}
            </span>
            <Button
              className="ml-auto"
              variant="ghost"
              disabled={disabled || lift.isPending}
              onClick={() => lift.mutate(mute.id)}
            >
              {t("notificationMutes.lift")}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Recent incidents — the audit trail behind "why did I get this?". */
function IncidentLedger({
  disabled = false,
  disabledReason = "",
}: {
  disabled?: boolean;
  disabledReason?: string;
}) {
  const qc = useQueryClient();
  const incidents = useQuery({
    queryKey: ["notification-incidents"],
    queryFn: () => api<{ incidents: Incident[] }>("/notifications/incidents"),
  });
  const mutes = useQuery({
    queryKey: ["notification-mutes"],
    queryFn: () => api<{ mutes: TitleMute[] }>("/notifications/mutes"),
  });
  const mute = useMutation({
    mutationFn: (input: { incidentId: string; days: number | null }) =>
      api("/notifications/mutes", { method: "POST", body: JSON.stringify(input) }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["notification-mutes"] }),
  });
  const quiet = mutedRefs(mutes.data?.mutes ?? []);
  // VI086: the mark of the previous visit is read once; the list then moves it to the newest incident.
  const [previousMark] = useState(() =>
    readSeenMark(typeof window === "undefined" ? undefined : safeLocalStorage())
  );
  const loadedTimes = incidents.data?.incidents.map((incident) => incident.lastSeenAt);
  useEffect(() => {
    const newest = loadedTimes ? newestSeen(loadedTimes) : null;
    if (newest !== null && (previousMark === null || newest > previousMark))
      writeSeenMark(safeLocalStorage(), newest);
  }, [loadedTimes?.join("|"), previousMark]);
  if (incidents.isPending) {
    return <p className="py-3 text-ui text-ink-3">{t("notificationCenter.loadingRecentIncidents")}</p>;
  }
  if (incidents.isError) {
    return (
      <div className="py-3">
        <p role="alert" className="text-ui text-danger">{t("notificationCenter.recentNotificationIncidentsCouldNot")}</p>
        <Button className="mt-2" onClick={() => void incidents.refetch()}>{t("notificationCenter.retryIncidents")}</Button>
      </div>
    );
  }
  const rows = incidents.data?.incidents ?? [];
  const mutedList = (
    <MutedTitles mutes={mutes.data?.mutes ?? []} disabled={disabled} disabledReason={disabledReason} />
  );
  if (rows.length === 0) {
    return (
      <>
        <EmptyState
          title={t("notificationCenter.noNotificationIncidentsYet")}
          description={t("notificationCenter.onceEventsAreRoutedEach")}
        />
        {mutedList}
      </>
    );
  }
  return (
    <div>
      {mute.isError && (
        <p role="alert" className="text-meta text-danger">
          {mute.error.message}
        </p>
      )}
      {rows.slice(0, 25).map((incident) => {
        const fresh = isNewSince(incident.lastSeenAt, previousMark);
        return (
        <LedgerRow
          key={incident.id}
          id={
            <span className="relative inline-grid h-8 w-8 place-items-center rounded-control bg-interactive text-ink-2">
              <UiIcon name={mediaKindIcon(incident.resourceRef ?? incident.domain)} className="text-ui" />
              {fresh && (
                <span
                  aria-hidden="true"
                  className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full bg-info ring-2 ring-canvas"
                />
              )}
            </span>
          }
          state={
            <StateChip tone={SEVERITY_TONE[incident.severity]}>
              {incident.delivered
                ? t("notificationCenter.delivered")
                : incident.digestPending
                  ? t("notificationCenter.digest")
                  : incident.deferredUntil
                    ? t("notificationCenter.deferred")
                    : t("notificationCenter.pending")}
            </StateChip>
          }
          metrics={incident.occurrences > 1 ? `${incident.occurrences}×` : ""}
        >
          <div className="flex flex-wrap items-center gap-3">
            {/* Severity is stated in TEXT as well as tone — colour alone is not an encoding. */}
            <span className="text-label uppercase tracking-label text-ink-3">
              {incident.severity}
            </span>
            <span className="text-meta text-ink-3">{incident.eventClass}</span>
            <span className="text-ui">{incident.title}</span>
            {incident.resourceRef && (
              <span className="text-meta text-ink-3">{incident.resourceRef}</span>
            )}
            {fresh && <span className="text-meta font-medium text-info">{t("vima.notifications.new")}</span>}
            <ExactTime at={incident.lastSeenAt} className="ml-auto text-meta text-ink-3">
              {formatRecent(incident.lastSeenAt)}
            </ExactTime>
          </div>
          {isMutableTitleRef(incident.resourceRef) && (
            <div className="mt-1 flex flex-wrap items-center gap-2">
              {quiet.has(incident.resourceRef) ? (
                <StateChip tone="neutral">{t("notificationMutes.muted")}</StateChip>
              ) : (
                MUTE_CHOICES.map((choice) => (
                  <Button
                    key={choice.key}
                    variant="ghost"
                    disabled={disabled || mute.isPending || mutes.isPending}
                    onClick={() => mute.mutate({ incidentId: incident.id, days: choice.days })}
                  >
                    {t(choice.key === "forever" ? "notificationMutes.muteForever" : "notificationMutes.muteThirtyDays")}
                  </Button>
                ))
              )}
            </div>
          )}
        </LedgerRow>
        );
      })}
      {disabled && <p className="mt-2 text-meta text-warning">{disabledReason}</p>}
      {mutedList}
    </div>
  );
}

interface Delivery {
  id: string;
  kind: string;
  status: "pending" | "delivering" | "delivered" | "dead";
  attempt: number;
  maxAttempts: number;
  nextAttemptAt: string;
  lastError: string | null;
  createdAt: string;
  deliveredAt: string | null;
  summary: string | null;
}

const DELIVERY_TONE: Record<Delivery["status"], StateTone> = {
  pending: "info",
  delivering: "info",
  delivered: "success",
  dead: "danger",
};

/** Outbound delivery history with the dead-letter queue: retry a dead letter or resend any. */
function DeliveryHistory({
  disabled,
  disabledReason,
}: {
  disabled: boolean;
  disabledReason: string;
}) {
  const qc = useQueryClient();
  const [status, setStatus] = useState<"" | Delivery["status"]>("");
  const deliveries = useQuery({
    queryKey: ["notification-deliveries", status],
    queryFn: () =>
      api<{ deliveries: Delivery[] }>(
        `/notifications/deliveries?limit=50${status ? `&status=${status}` : ""}`
      ),
  });
  const act = useMutation({
    mutationFn: (input: { id: string; action: "retry" | "resend" }) =>
      api(`/notifications/deliveries/${encodeURIComponent(input.id)}/${input.action}`, {
        method: "POST",
      }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["notification-deliveries"] }),
  });
  const rows = deliveries.data?.deliveries ?? [];
  const deadIds = rows.filter((delivery) => delivery.status === "dead").map((delivery) => delivery.id);
  // ST086: after an outage is fixed, every dead letter in view goes back in one action.
  const retryAll = useMutation({
    mutationFn: async (ids: string[]) => {
      const outcome = { retried: 0, failed: 0 };
      for (const id of ids) {
        try {
          await api(`/notifications/deliveries/${encodeURIComponent(id)}/retry`, { method: "POST" });
          outcome.retried += 1;
        } catch {
          outcome.failed += 1;
        }
      }
      return outcome;
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: ["notification-deliveries"] }),
  });
  return (
    <div>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 py-2 text-meta text-ink-2">{t("notificationCenter.status")}<SelectInput
            value={status}
            onChange={(event) => setStatus(event.target.value as typeof status)}
            aria-label={t("notificationCenter.filterDeliveriesByStatus")}
          >
            <option value="">{t("notificationCenter.all")}</option>
            <option value="dead">{t("notificationCenter.deadLetters")}</option>
            <option value="pending">{t("notificationCenter.pending2")}</option>
            <option value="delivered">{t("notificationCenter.delivered2")}</option>
          </SelectInput>
        </label>
        {deadIds.length > 1 && (
          <Button
            disabled={disabled || retryAll.isPending || act.isPending}
            onClick={() => retryAll.mutate(deadIds)}
          >
            {t("deadLetters.retryAll", { count: deadIds.length })}
          </Button>
        )}
        {retryAll.isSuccess && (
          <span role="status" className={`text-meta ${retryAll.data.failed ? "text-danger" : "text-ink-2"}`}>
            {retryAll.data.failed
              ? t("deadLetters.retriedSome", { retried: retryAll.data.retried, failed: retryAll.data.failed })
              : t("deadLetters.retried", { retried: retryAll.data.retried })}
          </span>
        )}
      </div>
      {deliveries.isError && (
        <p role="alert" className="text-ui text-danger">{t("notificationCenter.deliveryHistoryCouldNotBe")}</p>
      )}
      {act.isError && (
        <p role="alert" className="text-ui text-danger">
          {act.error.message}
        </p>
      )}
      {deliveries.isSuccess && rows.length === 0 && (
        <EmptyState
          title={t("notificationCenter.noDeliveries")}
          description={t("notificationCenter.notificationsWebhooksAndMediaServer")}
        />
      )}
      {rows.map((delivery) => (
        <LedgerRow
          key={delivery.id}
          state={
            <StateChip tone={DELIVERY_TONE[delivery.status]}>
              {delivery.status === "dead" ? t("notificationCenter.deadLetter") : delivery.status.toUpperCase()}
            </StateChip>
          }
          metrics={`${delivery.attempt}/${delivery.maxAttempts}`}
        >
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-meta text-ink-3">{statusLabel(delivery.kind)}</span>
            <span className="min-w-0 text-ui">{delivery.summary ?? t("notificationCenter.delivery")}</span>
            {delivery.lastError && (delivery.status !== "delivered" || !delivery.deliveredAt) && (
              <span className="min-w-0 break-words text-meta text-danger">
                {delivery.lastError}
              </span>
            )}
            <span className="ml-auto text-meta text-ink-3">
              {formatDateTime(delivery.deliveredAt ?? delivery.createdAt)}
            </span>
            {delivery.status === "dead" && (
              <Button
                disabled={disabled || act.isPending}
                title={disabled ? disabledReason : undefined}
                onClick={() => act.mutate({ id: delivery.id, action: "retry" })}
              >{t("notificationCenter.retry")}</Button>
            )}
            {(delivery.status === "dead" || delivery.status === "delivered") && (
              <Button
                variant="ghost"
                disabled={disabled || act.isPending}
                title={disabled ? disabledReason : undefined}
                onClick={() => act.mutate({ id: delivery.id, action: "resend" })}
              >{t("notificationCenter.resend")}</Button>
            )}
          </div>
        </LedgerRow>
      ))}
    </div>
  );
}

export function NotificationCenter({
  targets,
  loading,
  loadError,
  retryTargets,
  observeActive,
  effectsDisabled,
  disabledReason,
}: {
  targets: NotificationTarget[];
  loading: boolean;
  loadError: string | null;
  retryTargets: () => void;
  observeActive: boolean;
  effectsDisabled: boolean;
  disabledReason: string;
}) {
  const qc = useQueryClient();
  const rules = useQuery({
    queryKey: ["notification-rules"],
    queryFn: () => api<{ rules: Rule[] }>("/notifications/rules"),
  });
  const classes = useQuery({
    queryKey: ["notification-event-classes"],
    queryFn: () => api<{ classes: EventClassDescriptor[] }>("/notifications/event-classes"),
  });
  const sweep = useMutation({
    mutationFn: () => api("/notifications/sweep", { method: "POST" }),
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ["notification-incidents"] });
      qc.invalidateQueries({ queryKey: ["notification-targets"] });
    },
  });
  const configurationPending = loading || rules.isPending || classes.isPending;
  const configurationError = loadError !== null || rules.isError || classes.isError;
  const configurationDisabled = effectsDisabled || configurationPending || configurationError;
  const configurationDisabledReason = effectsDisabled
    ? disabledReason
    : configurationError
      ? t("notificationCenter.notificationConfigurationCouldNotBe")
      : t("notificationCenter.notificationConfigurationMustFinishLoadi");

  return (
    <div className="space-y-4">
      {observeActive ? (
        <p className="border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui">{t("notificationCenter.shadowObserveIsActiveEvents")}</p>
      ) : effectsDisabled ? (
        <p className="border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui">
          {disabledReason}
        </p>
      ) : null}

      {/* Loading is NOT emptiness: showing "no targets" while the request is in flight tells the
          operator their configuration is gone. */}
      {loadError ? (
        <div className="py-5">
          <p role="alert" className="text-ui text-danger">
            {loadError}
          </p>
          <Button className="mt-3" onClick={retryTargets}>{t("notificationCenter.retryNotificationTargets")}</Button>
        </div>
      ) : loading ? (
        <p className="py-6 text-center text-ui text-ink-3">{t("notificationCenter.loadingNotificationTargets")}</p>
      ) : rules.isError || classes.isError ? (
        <div className="border-l-4 border-danger bg-danger/10 px-3 py-2 text-ui">
          <p role="alert">{t("notificationCenter.notificationRulesOrEventClasses")}</p>
          <Button
            className="mt-2"
            onClick={() => {
              void rules.refetch();
              void classes.refetch();
            }}
          >{t("notificationCenter.retryRoutingData")}</Button>
        </div>
      ) : rules.isPending || classes.isPending ? (
        <p className="text-ui text-ink-3">{t("notificationCenter.loadingRoutingRulesAndEvent")}</p>
      ) : targets.length === 0 ? (
        <EmptyState
          title={t("notificationCenter.noNotificationTargets")}
          description={t("notificationCenter.addATargetBelowThen")}
        />
      ) : (
        <>
        <RoutingMatrix
          targets={targets}
          rules={rules.data?.rules ?? []}
          classes={classes.data?.classes ?? []}
          effectsDisabled={configurationDisabled}
        />
        {targets.map((target) => (
          <TargetCard
            key={target.id}
            target={target}
            rules={rules.data?.rules ?? []}
            classes={classes.data?.classes ?? []}
            observeActive={observeActive}
            effectsDisabled={configurationDisabled}
            disabledReason={configurationDisabledReason}
          />
        ))}
        </>
      )}

      <section className="mt-8">
        <SectionLabel>{t("st124.title")}</SectionLabel>
        <NotificationPublicUrl disabled={configurationDisabled} disabledReason={configurationDisabledReason} />
        <DigitalReleaseReminders disabled={configurationDisabled} disabledReason={configurationDisabledReason} />
      </section>

      <section className="mt-8">
        <SectionLabel
          trailing={
            <Button
              onClick={() => sweep.mutate()}
              disabled={configurationDisabled || sweep.isPending}
              title={configurationDisabled ? configurationDisabledReason : undefined}
            >{t("notificationCenter.flushDigests")}</Button>
          }
        >{t("notificationCenter.recentIncidents")}</SectionLabel>
        {sweep.isError && <p role="alert" className="mt-2 text-ui text-danger">{sweep.error.message || t("settings.error.request")}</p>}
        <IncidentLedger disabled={configurationDisabled} disabledReason={configurationDisabledReason} />
      </section>

      <section className="mt-8">
        <SectionLabel>{t("notificationCenter.deliveryHistory")}</SectionLabel>
        <DeliveryHistory
          disabled={configurationDisabled}
          disabledReason={configurationDisabledReason}
        />
      </section>
    </div>
  );
}

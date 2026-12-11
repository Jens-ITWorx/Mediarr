import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { t, type MessageKey } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import {
  CONDITION_KINDS,
  MAX_CONDITIONS,
  definitionToDraft,
  describeRule,
  draftToDefinition,
  emptyDraft,
  readAutomationSettings,
  readRuleList,
  readRulePreview,
  stallMinutes,
  type ConditionKind,
  type RuleDefinition,
  type RuleDomain,
  type RuleDraft,
  type RuleMatch,
  type RulePreview,
} from "../lib/new-item-rules.js";
import { confirmDestructive } from "./ConfirmHost.js";
import { Button, FormField, QueryErrorState, SectionLabel, SelectInput, StateChip, TextInput, Toggle } from "./ui/index.js";

interface TagCatalog {
  catalog: { id: number; label: string }[];
}

/**
 * Automation (FE069 + FE009), on the Operations page next to the health tools. Closed by default,
 * so the page fires no extra request until an administrator opens it. Both automations are off
 * until switched on: the stalled-download replacement is a setting, rules start as an empty list.
 */
export function AutomationSettings({ scope, isAdmin, mutationsAllowed }: {
  scope: readonly unknown[];
  isAdmin: boolean;
  mutationsAllowed: boolean;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  if (!isAdmin) return null;
  return (
    <section aria-labelledby={`${id}-title`} className="mb-6">
      <SectionLabel>
        <span id={`${id}-title`}>{t("automation.title")}</span>
      </SectionLabel>
      <p className="mb-2 text-meta text-ink-3">{t("automation.intro")}</p>
      <Button variant="secondary" aria-expanded={open} aria-controls={`${id}-body`} onClick={() => setOpen((value) => !value)}>
        {open ? t("automation.hide") : t("automation.show")}
      </Button>
      {open && (
        <div id={`${id}-body`} className="mt-3 grid gap-4">
          <StalledReplaceSetting scope={scope} mutationsAllowed={mutationsAllowed} />
          <RedownloadFailedSetting scope={scope} mutationsAllowed={mutationsAllowed} />
          <NewItemRules scope={scope} mutationsAllowed={mutationsAllowed} />
        </div>
      )}
    </section>
  );
}

function StalledReplaceSetting({ scope, mutationsAllowed }: { scope: readonly unknown[]; mutationsAllowed: boolean }) {
  const qc = useQueryClient();
  const id = useId();
  const key = ["automation", "settings", ...scope];
  const settings = useQuery({ queryKey: key, retry: false, queryFn: async ({ signal }) => readAutomationSettings(await api<unknown>("/automation/settings", { signal })) });
  const save = useMutation({
    retry: false,
    mutationFn: (stalledAutoReplace: boolean) =>
      api<unknown>("/automation/settings", { method: "PUT", body: JSON.stringify({ stalledAutoReplace }) }),
    onSettled: () => void qc.invalidateQueries({ queryKey: key, exact: true }),
  });
  return (
    <div className="grid gap-1.5 rounded-control border border-rule p-3">
      <p className="text-ui font-medium text-ink">{t("automation.stalled.title")}</p>
      {settings.isError && <QueryErrorState error={settings.error} onRetry={() => void settings.refetch()} code="AUTOMATION_SETTINGS_UNAVAILABLE" />}
      {settings.data && (
        <>
          <Toggle
            id={`${id}-stalled`}
            label={t("automation.stalled.toggle")}
            checked={settings.data.stalledAutoReplace}
            disabled={!mutationsAllowed || save.isPending || settings.isFetching}
            onChange={(checked) => save.mutate(checked)}
          />
          <p className="text-meta text-ink-2">{t("automation.stalled.effect", { minutes: stallMinutes(settings.data) })}</p>
          <p className="text-meta text-ink-3">{t("automation.stalled.safety")}</p>
        </>
      )}
      {!mutationsAllowed && <p className="text-meta text-ink-3">{t("automation.observe")}</p>}
      {save.isError && <p role="alert" className="text-meta text-danger">{save.error.message}</p>}
    </div>
  );
}

/** Radarr/Sonarr "Redownload failed": search again when the download client reports a failure. */
function RedownloadFailedSetting({ scope, mutationsAllowed }: { scope: readonly unknown[]; mutationsAllowed: boolean }) {
  const qc = useQueryClient();
  const id = useId();
  const key = ["automation", "settings", ...scope];
  const settings = useQuery({ queryKey: key, retry: false, queryFn: async ({ signal }) => readAutomationSettings(await api<unknown>("/automation/settings", { signal })) });
  const save = useMutation({
    retry: false,
    mutationFn: (redownloadFailed: { movie: boolean; series: boolean }) =>
      api<unknown>("/automation/settings", { method: "PUT", body: JSON.stringify({ redownloadFailed }) }),
    onSettled: () => void qc.invalidateQueries({ queryKey: key, exact: true }),
  });
  const current = settings.data?.redownloadFailed;
  if (!current) return null;
  const disabled = !mutationsAllowed || save.isPending || settings.isFetching;
  const library = (app: string): "movie" | "series" | null => (app === "radarr" ? "movie" : app === "sonarr" ? "series" : null);
  return (
    <div className="grid gap-1.5 rounded-control border border-rule p-3">
      <p className="text-ui font-medium text-ink">{t("automation.redownload.title")}</p>
      <Toggle
        id={`${id}-movie`}
        label={t("automation.redownload.movies")}
        checked={current.movie}
        disabled={disabled}
        onChange={(checked) => save.mutate({ movie: checked, series: current.series })}
      />
      <Toggle
        id={`${id}-series`}
        label={t("automation.redownload.series")}
        checked={current.series}
        disabled={disabled}
        onChange={(checked) => save.mutate({ movie: current.movie, series: checked })}
      />
      <p className="text-meta text-ink-2">{t("automation.redownload.effect")}</p>
      {current.donors.map((donor) => {
        const target = library(donor.app);
        if (!target) return null;
        const same = current[target] === donor.enabled;
        return (
          <p key={`${donor.app}:${donor.location}`} className="flex flex-wrap items-center gap-2 text-meta text-ink-2">
            <span>
              {t(donor.enabled ? "automation.redownload.donorOn" : "automation.redownload.donorOff", {
                app: t(donor.app === "radarr" ? "automation.redownload.appRadarr" : "automation.redownload.appSonarr"),
              })}
            </span>
            {!same && (
              <Button disabled={disabled} onClick={() => save.mutate({ ...current, [target]: donor.enabled })}>
                {t("automation.redownload.use")}
              </Button>
            )}
          </p>
        );
      })}
      {save.isError && <p role="alert" className="text-meta text-danger">{save.error.message}</p>}
    </div>
  );
}

function NewItemRules({ scope, mutationsAllowed }: { scope: readonly unknown[]; mutationsAllowed: boolean }) {
  const qc = useQueryClient();
  const key = ["automation", "new-item-rules", ...scope];
  const rules = useQuery({ queryKey: key, retry: false, queryFn: async ({ signal }) => readRuleList(await api<unknown>("/automation/new-item-rules", { signal })) });
  const tags = useQuery({ queryKey: ["library", "tag-catalog", ...scope], retry: false, queryFn: ({ signal }) => api<TagCatalog>("/library/tag-catalog", { signal }) });
  const [editing, setEditing] = useState<{ id: string | null; draft: RuleDraft } | null>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: key, exact: true });
  const toggle = useMutation({
    retry: false,
    mutationFn: (rule: { id: string; name: string; enabled: boolean; definition: RuleDefinition }) =>
      api<unknown>(`/automation/new-item-rules/${rule.id}`, { method: "PUT", body: JSON.stringify({ name: rule.name, enabled: rule.enabled, definition: rule.definition }) }),
    onSettled: refresh,
  });
  const remove = useMutation({
    retry: false,
    mutationFn: (ruleId: string) => api<unknown>(`/automation/new-item-rules/${ruleId}`, { method: "DELETE" }),
    onSettled: refresh,
  });
  const tagLabel = (tagId: number) => tags.data?.catalog.find((tag) => tag.id === tagId)?.label ?? null;
  const ruleName = (ruleId: string) => rules.data?.rules.find((rule) => rule.id === ruleId)?.name ?? t("newItemRules.removedRule");

  return (
    <div className="grid gap-2 rounded-control border border-rule p-3">
      <p className="text-ui font-medium text-ink">{t("newItemRules.title")}</p>
      <p className="text-meta text-ink-2">{t("newItemRules.intro")}</p>
      <p className="text-meta text-ink-3">{t("newItemRules.scope")}</p>
      {rules.isError && <QueryErrorState error={rules.error} onRetry={() => void rules.refetch()} code="NEW_ITEM_RULES_UNAVAILABLE" />}
      {tags.isError && <QueryErrorState error={tags.error} onRetry={() => void tags.refetch()} code="TAG_CATALOG_UNAVAILABLE" />}
      {rules.data && rules.data.rules.length === 0 && <p className="text-meta text-ink-3">{t("newItemRules.none")}</p>}
      {rules.data && rules.data.rules.length > 0 && (
        <ul className="grid gap-2">
          {rules.data.rules.map((rule) => (
            <li key={rule.id} className="grid gap-1 border-b border-rule pb-2 last:border-b-0">
              <p className="flex flex-wrap items-center gap-2 text-ui text-ink">
                <span className="font-medium">{rule.name}</span>
                <StateChip tone={rule.enabled ? "success" : "neutral"}>{rule.enabled ? t("newItemRules.on") : t("newItemRules.off")}</StateChip>
              </p>
              <p className="text-meta text-ink-2">{describeRule(rule.definition, tagLabel(rule.definition.action.tagId))}</p>
              <div className="flex flex-wrap gap-2">
                <Button variant="ghost" disabled={!mutationsAllowed || toggle.isPending} onClick={() => toggle.mutate({ ...rule, enabled: !rule.enabled })}>
                  {rule.enabled ? t("newItemRules.disable") : t("newItemRules.enable")}
                </Button>
                <Button variant="ghost" disabled={!mutationsAllowed} onClick={() => setEditing({ id: rule.id, draft: definitionToDraft(rule.name, rule.enabled, rule.definition) })}>
                  {t("newItemRules.edit")}
                </Button>
                <Button
                  variant="ghost"
                  disabled={!mutationsAllowed || remove.isPending}
                  onClick={async () => {
                    if (await confirmDestructive(t("newItemRules.deleteConfirm", { name: rule.name }), { confirmLabel: t("newItemRules.delete") }))
                      remove.mutate(rule.id);
                  }}
                >
                  {t("newItemRules.delete")}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {(toggle.isError || remove.isError) && <p role="alert" className="text-meta text-danger">{(toggle.error ?? remove.error)?.message}</p>}
      {!editing && (
        <div>
          <Button variant="secondary" disabled={!mutationsAllowed || !tags.data || (rules.data?.rules.length ?? 0) >= 50} onClick={() => setEditing({ id: null, draft: emptyDraft() })}>
            {t("newItemRules.add")}
          </Button>
          {tags.data?.catalog.length === 0 && <p className="mt-1 text-meta text-ink-3">{t("newItemRules.noTags")}</p>}
        </div>
      )}
      {editing && tags.data && (
        <RuleEditor
          key={editing.id ?? "new"}
          ruleId={editing.id}
          initial={editing.draft}
          tags={tags.data.catalog}
          mutationsAllowed={mutationsAllowed}
          onDone={() => {
            setEditing(null);
            refresh();
          }}
        />
      )}
      {rules.data && rules.data.applications.length > 0 && (
        <div>
          <p className="text-meta font-medium text-ink-2">{t("newItemRules.recent")}</p>
          <ul className="mt-1 grid gap-0.5">
            {rules.data.applications.map((entry) => (
              <li key={`${entry.ruleId}:${entry.resourceRef}`} className="flex flex-wrap gap-x-2 text-meta text-ink-2">
                <span>{formatDateTime(entry.evaluatedAt)}</span>
                <span className="font-medium">{ruleName(entry.ruleId)}</span>
                <span>{t(`newItemRules.outcome.${entry.outcome}` as MessageKey)}</span>
                <span className="text-ink-3 [overflow-wrap:anywhere]">{entry.resourceRef}</span>
                {entry.detail && <span className="text-ink-3 [overflow-wrap:anywhere]">{entry.detail}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function RuleEditor({ ruleId, initial, tags, mutationsAllowed, onDone }: {
  ruleId: string | null;
  initial: RuleDraft;
  tags: { id: number; label: string }[];
  mutationsAllowed: boolean;
  onDone: () => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState<RuleDraft>(() => ({ ...initial, tagId: initial.tagId ?? tags[0]?.id ?? null }));
  const [preview, setPreview] = useState<RulePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const result = draftToDefinition(draft);
  const change = (patch: Partial<RuleDraft>) => {
    setDraft((old) => ({ ...old, ...patch }));
    setPreview(null);
  };
  const setCondition = (index: number, patch: Partial<{ kind: ConditionKind; value: string }>) =>
    change({ conditions: draft.conditions.map((c, i) => (i === index ? { ...c, ...patch } : c)) });
  const runPreview = useMutation({
    retry: false,
    mutationFn: async (definition: RuleDefinition) =>
      readRulePreview(await api<unknown>(`/automation/new-item-rules/preview?${new URLSearchParams({ rule: JSON.stringify(definition) })}`)),
    onSuccess: (value) => setPreview(value),
  });
  const save = useMutation({
    retry: false,
    mutationFn: (definition: RuleDefinition) =>
      api<unknown>(ruleId ? `/automation/new-item-rules/${ruleId}` : "/automation/new-item-rules", {
        method: ruleId ? "PUT" : "POST",
        body: JSON.stringify({ name: draft.name.trim(), enabled: draft.enabled, definition }),
      }),
    onSuccess: onDone,
  });

  return (
    <form
      aria-label={ruleId ? t("newItemRules.editTitle") : t("newItemRules.addTitle")}
      className="grid gap-2 rounded-control border border-rule-strong p-3"
      onSubmit={(event) => {
        event.preventDefault();
        setError(null);
        if (!draft.name.trim()) return setError(t("newItemRules.error.noName"));
        if (!result.ok) return setError(t(result.error));
        save.mutate(result.definition);
      }}
    >
      <div className="grid gap-2 sm:grid-cols-3">
        <FormField label={t("newItemRules.name")} htmlFor={`${id}-name`}>
          <TextInput id={`${id}-name`} value={draft.name} maxLength={120} onChange={(event) => change({ name: event.target.value })} />
        </FormField>
        <FormField label={t("newItemRules.domainLabel")} htmlFor={`${id}-domain`}>
          <SelectInput id={`${id}-domain`} value={draft.domain} onChange={(event) => change({ domain: event.target.value as RuleDomain })}>
            {(["any", "movie", "series"] as const).map((domain) => (
              <option key={domain} value={domain}>{t(`newItemRules.domain.${domain}`)}</option>
            ))}
          </SelectInput>
        </FormField>
        <FormField label={t("newItemRules.matchLabel")} htmlFor={`${id}-match`}>
          <SelectInput id={`${id}-match`} value={draft.match} onChange={(event) => change({ match: event.target.value as RuleMatch })}>
            <option value="all">{t("newItemRules.match.all")}</option>
            <option value="any">{t("newItemRules.match.any")}</option>
          </SelectInput>
        </FormField>
      </div>
      <fieldset className="grid gap-2">
        <legend className="text-meta font-medium text-ink-2">{t("newItemRules.conditions")}</legend>
        {draft.conditions.map((condition, index) => (
          <div key={index} className="grid gap-2 sm:grid-cols-[12rem_1fr_auto] sm:items-end">
            <FormField label={t("newItemRules.conditionField", { index: index + 1 })} htmlFor={`${id}-field-${index}`}>
              <SelectInput id={`${id}-field-${index}`} value={condition.kind} onChange={(event) => setCondition(index, { kind: event.target.value as ConditionKind })}>
                {CONDITION_KINDS.map((kind) => (
                  <option key={kind} value={kind}>{t(`newItemRules.kind.${kind}`)}</option>
                ))}
              </SelectInput>
            </FormField>
            <FormField label={t("newItemRules.conditionValue", { index: index + 1 })} htmlFor={`${id}-value-${index}`}>
              <TextInput
                id={`${id}-value-${index}`}
                value={condition.value}
                inputMode={condition.kind === "yearFrom" || condition.kind === "yearTo" ? "numeric" : undefined}
                onChange={(event) => setCondition(index, { value: event.target.value })}
              />
            </FormField>
            <Button
              variant="ghost"
              disabled={draft.conditions.length <= 1}
              aria-label={t("newItemRules.removeCondition", { index: index + 1 })}
              onClick={() => change({ conditions: draft.conditions.filter((_, i) => i !== index) })}
            >
              {t("newItemRules.remove")}
            </Button>
          </div>
        ))}
        <div>
          <Button variant="ghost" disabled={draft.conditions.length >= MAX_CONDITIONS} onClick={() => change({ conditions: [...draft.conditions, { kind: "genre", value: "" }] })}>
            {t("newItemRules.addCondition")}
          </Button>
        </div>
      </fieldset>
      <div className="grid gap-2 sm:grid-cols-2">
        <FormField label={t("newItemRules.actionLabel")} htmlFor={`${id}-tag`} hint={t("newItemRules.actionHint")}>
          <SelectInput id={`${id}-tag`} value={draft.tagId === null ? "" : String(draft.tagId)} onChange={(event) => change({ tagId: event.target.value ? Number(event.target.value) : null })}>
            {tags.length === 0 && <option value="">{t("newItemRules.noTagsOption")}</option>}
            {tags.map((tag) => (
              <option key={tag.id} value={tag.id}>{tag.label}</option>
            ))}
          </SelectInput>
        </FormField>
        <div className="self-end">
          <Toggle id={`${id}-enabled`} label={t("newItemRules.enabledLabel")} checked={draft.enabled} onChange={(checked) => change({ enabled: checked })} />
        </div>
      </div>
      {result.ok && <p className="text-meta text-ink-2">{describeRule(result.definition, tags.find((tag) => tag.id === result.definition.action.tagId)?.label ?? null)}</p>}
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" disabled={!result.ok || runPreview.isPending} onClick={() => result.ok && runPreview.mutate(result.definition)}>
          {t("newItemRules.preview")}
        </Button>
        <Button type="submit" variant="primary" disabled={!mutationsAllowed || save.isPending}>{t("newItemRules.save")}</Button>
        <Button variant="ghost" onClick={onDone}>{t("newItemRules.cancel")}</Button>
      </div>
      {preview && (
        <div role="status" className="grid gap-1 text-meta text-ink-2">
          <p>{t("newItemRules.previewSummary", { matched: preview.matched, evaluated: preview.evaluated, days: preview.days })}</p>
          {preview.withoutGenres > 0 && <p className="text-ink-3">{t("newItemRules.previewWithoutGenres", { count: preview.withoutGenres })}</p>}
          {preview.matches.length > 0 && (
            <ul className="grid gap-0.5">
              {preview.matches.map((match) => (
                <li key={match.resourceRef}>
                  {match.title}
                  {match.year ? ` (${match.year})` : ""} · {t(`newItemRules.domain.${match.domain}`)}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {(error || runPreview.isError || save.isError) && (
        <p role="alert" className="text-meta text-danger">{error ?? (runPreview.error ?? save.error)?.message}</p>
      )}
    </form>
  );
}

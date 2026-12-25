import { comicArchivePolicySchema, type ComicArchivePolicy } from "@mediarr/contracts/requests/comic-archive-policy";
import { failureText } from "../lib/connection.js";
import { statusLabel } from "../lib/status-catalog.js";
import { languageFormats, preferredAudioLanguage, withAudioLanguage, type ProfileFormatRef } from "../lib/profile-audio-language.js";
import { QualitySizeHistogram, QualitySizeWarning, useQualitySizes } from "./QualitySizeInsight.js";
import { formatChangeLines, isUnusedFormat, readScoreCounts, visibleFormats, type FormatVersionChanges } from "../lib/format-usage.js";
import { expectedProfileSize } from "../lib/profile-expected-size.js";
import { profileUnused, readProfileUsage, setupLibraryHref, type ProfileUsage } from "../lib/profile-usage.js";
import type { CustomFormatExpressionEditor as ExpressionEditorComponent, CustomFormatTrace as TraceComponent } from "./CustomFormatExpressionEditor.js";
import { RecentFormatTest } from "./RecentFormatTest.js";
import { RecentReleasePatternPreview } from "./RecentReleasePatternPreview.js";
import { FastFirstExplanation } from "./FastFirstExplanation.js";
import { fastFirstDraft } from "../lib/library-insights.js";
import { FormatScoreMatrix } from "./FormatScoreMatrix.js";
import { ArchivedProfileGroup } from "./ArchivedProfileGroup.js";
import { ProfileArchiveFeedback, useProfileArchiveController, type ProfileArchiveController } from "./useProfileArchiveController.js";
import { partitionArchivedProfiles } from "../lib/profile-archive-flow.js";
import { regexIsValid, regexPreview, specPatterns } from "../lib/regex-preview.js";
import { createRequestId } from "../lib/request-id.js";
import { Fragment, useCallback, useEffect, useId, useRef, useState } from "react";
import { invalidScoreFields, scoreFieldText, typedScore } from "../lib/format-score-input.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { policyTabFromHash } from "../lib/settings-navigation.js";
import { customFormatSummary, preferredQualityTargets } from "../lib/profile-overview.js";
import {
  diffProfileSemantics,
  type ProfileSemanticValues,
  type ProfileSizeLimit,
} from "../lib/profile-semantic-diff.js";
import { ProfileSearchImpact, searchRelevantDraft } from "./ProfileSearchImpact.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { t, type MessageKey } from "../i18n/messages.js";
import { Button, EmptyState, IconStateChip, SelectInput, StateChip, TextInput, Toggle } from "./ui/index.js";
import { QualityGroupsEditor } from "./QualityGroupsEditor.js";
import { AudiobookPolicyEditor } from "./AudiobookPolicyEditor.js";
import { DraftReleasePreview } from "./DraftReleasePreview.js";
import { profileDraftFields } from "../lib/release-preview.js";
import { AudiobookQualityPolicySchema } from "@mediarr/contracts";
import { lazyEditor } from "./LazyEditorBoundary.js";
import { expressionLeaves, legacyExpression, type FormatExpression, type ExpressionTrace } from "../lib/custom-format-expression.js";
const CustomFormatExpressionEditor = lazyEditor<Parameters<typeof ExpressionEditorComponent>[0]>(() => import("./CustomFormatExpressionEditor.js").then((module) => ({ default: module.CustomFormatExpressionEditor })), { moduleName: "CustomFormatExpressionEditor", exportName: "CustomFormatExpressionEditor" }, "lazyEditor.expression");
const CustomFormatTrace = lazyEditor<Parameters<typeof TraceComponent>[0]>(() => import("./CustomFormatExpressionEditor.js").then((module) => ({ default: module.CustomFormatTrace })), { moduleName: "CustomFormatExpressionEditor", exportName: "CustomFormatTrace" }, "lazyEditor.trace", "li");
import { useObserveMode } from "../lib/observe-mode.js";
import { duplicateFormat } from "../lib/format-copy.js";
import { savedTestRows, withSavedTest, withoutSavedTest, type FormatTestResult } from "../lib/format-tests.js";
import { useSettingsChangeReview } from "./SettingsChangeReview.js";
import { ProfileBulkAssign } from "./ProfileBulkAssign.js";
import {
  DEFAULT_TYPICAL_RUNTIME,
  SIZE_SLIDER_BOUNDS,
  TYPICAL_RUNTIMES,
  convertSizeLimit,
  convertedUnit,
  roundConverted,
  sliderValue,
} from "../lib/size-limit-runtime.js";

export type Condition = Record<string, unknown> & { type: string; negate?: boolean };
interface FormatDto {
  id: string;
  name: string;
  spec: {
    conditions: Condition[];
    version?: 2;
    expression?: FormatExpression;
    tests?: { title: string; shouldMatch: boolean }[];
  };
  mediaDomains: string[] | null;
  trashId: string | null;
  updatedAt: string;
}
interface FormatsResponse {
  version: number;
  /** ST028: per format id, in how many quality profiles it carries a non-zero score */
  profileScoreCounts?: Record<string, number>;
  provenance: {
    source: string;
    sourceDetail: string | null;
    comment: string | null;
    appliedAt: string | null;
  } | null;
  formats: FormatDto[];
}
interface QualityDefinition {
  name: string;
  order: number;
  resolution: number | null;
  source: string;
}
type SizeLimit = ProfileSizeLimit;
const sizeValues = (limit: SizeLimit) =>
  limit.unit === "MiB/min"
    ? [limit.min, limit.preferred, limit.max]
    : [limit.minGb, limit.prefGb, limit.maxGb];
interface ProfileDto extends ProfileSemanticValues {
  audioPolicyInvalid?: boolean;
  comicPolicy?: ComicArchivePolicy | null;
  comicPolicyInvalid?: boolean;
  id: string;
  archivedAt: string | null;
  isDefault: boolean;
  updatedAt: string;
  restrictionCount: number;
}
interface ProfilesResponse {
  qualities: QualityDefinition[];
  /** ST022: `language` marks a single-language format (absent on older servers) */
  formats: ProfileFormatRef[];
  profiles: ProfileDto[];
}
function profileReviewValues(value: ProfileDto | undefined): Record<string, unknown> {
  if (!value) return {};
  return {
    name: value.name,
    allowed: value.allowed,
    qualityGroups: value.qualityGroups,
    cutoff: value.cutoff,
    upgradesAllowed: value.upgradesAllowed,
    minFormatScore: value.minFormatScore,
    cutoffFormatScore: value.cutoffFormatScore,
    formatScores: value.formatScores,
    sizeLimits: value.sizeLimits,
    ...(!value.audioPolicyInvalid && value.audioPolicy !== undefined
      ? { audioPolicy: value.audioPolicy }
      : {}),
  };
}

const PROFILE_REFERENCE_LABELS: Readonly<Record<string, MessageKey>> = {
  movie_representations: "settings.profiles.references.movieRepresentations",
  episode_representations: "settings.profiles.references.episodeRepresentations",
  audiobook_editions: "settings.profiles.references.audiobookEditions",
  book_format_targets: "settings.profiles.references.bookFormats",
  list_sources: "settings.profiles.references.importLists",
  decision_history: "settings.profiles.references.decisionHistory",
  representation_slots: "settings.profiles.references.representationSlots",
  acquisition_delays: "settings.profiles.references.acquisitionDelays",
  release_restrictions: "settings.profiles.references.releaseRestrictions",
  compat_numeric_ids: "settings.profiles.references.compatMappings",
  movies_monitor_policy: "settings.profiles.references.legacyMovies",
  series_monitor_policy: "settings.profiles.references.legacySeries",
  migration_previews: "settings.profiles.references.migrationPreviews",
  migration_history: "settings.profiles.references.migrationHistory",
  import_list_metadata: "settings.profiles.references.importListMetadata",
  import_list_candidates: "settings.profiles.references.importListCandidates",
  reconstruction_history: "settings.profiles.references.reconstructionHistory",
};

const CONDITION_TYPES = [
  "title",
  "releaseGroup",
  "source",
  "resolution",
  "language",
  "size",
  "year",
  "edition",
  "videoCodec",
  "audioCodec",
  "hdr",
  "revision",
];
const VALUE_FIELD: Record<string, string> = {
  title: "patterns",
  releaseGroup: "patterns",
  source: "sources",
  resolution: "resolutions",
  language: "languages",
  edition: "editions",
  videoCodec: "codecs",
  audioCodec: "codecs",
  hdr: "formats",
};
const id = () => createRequestId();
const isPatternCondition = (type: string) => type === "title" || type === "releaseGroup";
const valuesOf = (condition: Condition) => {
  const field = VALUE_FIELD[condition.type];
  return field && Array.isArray(condition[field]) ? (condition[field] as unknown[]).join(", ") : "";
};
const withValues = (condition: Condition, raw: string): Condition => {
  const field = VALUE_FIELD[condition.type];
  if (!field) return condition;
  const values = raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  return {
    type: condition.type,
    ...(condition.negate ? { negate: true } : {}),
    [field]:
      condition.type === "resolution"
        ? values.map(Number)
        : ["source", "language", "edition", "videoCodec", "audioCodec"].includes(condition.type)
          ? values.map((value) => value.toLowerCase())
          : values,
  };
};
export const patternsOf = (condition: Condition): string[] => {
  const patterns = condition.patterns;
  return Array.isArray(patterns)
    ? patterns.filter((pattern): pattern is string => typeof pattern === "string")
    : [];
};
export const withPattern = (condition: Condition, index: number, raw: string): Condition => {
  const patterns = [...patternsOf(condition)];
  while (patterns.length <= index) patterns.push("");
  patterns[index] = raw;
  return { ...condition, patterns };
};
export const addPattern = (condition: Condition): Condition => {
  const patterns = patternsOf(condition);
  return {
    ...condition,
    patterns: [...patterns, ""],
  };
};
export const removePattern = (condition: Condition, index: number): Condition => ({
  ...condition,
  patterns: patternsOf(condition).filter((_, patternIndex) => patternIndex !== index),
});
const blankCondition = (type = "title"): Condition => {
  if (type === "size") return { type, minBytes: null, maxBytes: null };
  if (type === "year") return { type, minYear: null, maxYear: null };
  if (type === "revision") return { type, proper: true };
  return { type, [VALUE_FIELD[type]!]: [] };
};
export function conditionError(condition: Condition): string | null {
  if (isPatternCondition(condition.type)) {
    const patterns = patternsOf(condition);
    if (!patterns.length) return t("policyExperience.atLeastOneValueIs");
    if (patterns.some((pattern) => pattern.length === 0))
      return t("policyExperience.completeOrRemoveBlankPattern");
    try {
      patterns.forEach((pattern) => new RegExp(pattern, "i"));
    } catch {
      return t("policyExperience.invalidRegularExpression");
    }
  } else if (VALUE_FIELD[condition.type]) {
    const values = valuesOf(condition)
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    if (!values.length) return t("policyExperience.atLeastOneValueIs");
    if (
      condition.type === "resolution" &&
      values.some((value) => ![2160, 1080, 720, 576, 480].includes(Number(value)))
    )
      return t("policyExperience.use21601080720576");
    if (
      condition.type === "source" &&
      values.some(
        (value) =>
          ![
            "remux",
            "bluray",
            "webdl",
            "webrip",
            "hdtv",
            "dvd",
            "sdtv",
            "cam",
            "telesync",
            "unknown",
          ].includes(value.toLowerCase())
      )
    )
      return t("policyExperience.unknownProductionSource");
  }
  if (condition.type === "size") {
    const min = condition.minBytes as number | null | undefined;
    const max = condition.maxBytes as number | null | undefined;
    if (min == null && max == null) return t("policyExperience.setAMinimumOrMaximum");
    if (min != null && max != null && min > max) return t("policyExperience.minimumExceedsMaximum");
  }
  if (condition.type === "year") {
    const min = condition.minYear as number | null | undefined;
    const max = condition.maxYear as number | null | undefined;
    if (min == null && max == null) return t("policyExperience.setAMinimumOrMaximum");
    if (min != null && max != null && min > max) return t("policyExperience.minimumExceedsMaximum");
  }
  if (
    condition.type === "revision" &&
    condition.proper === undefined &&
    condition.repack === undefined &&
    condition.real === undefined
  )
    return t("policyExperience.selectARevisionFlag");
  return null;
}

/** ST026: every title pattern against the test title while you type, the hit underlined. */
function LivePatternPreview({ spec, sample }: { spec: unknown; sample: string }) {
  const patterns = specPatterns(spec).filter((entry) => entry.type === "title");
  if (!sample.trim() || patterns.length === 0) return null;
  return (
    <ul className="mt-2 grid gap-1 text-meta" aria-label={t("policyExperience.livePatternMatches")}>
      {patterns.map(({ pattern }, index) => {
        const preview = regexPreview(pattern, sample);
        return (
          <li key={`${index}:${pattern}`} className="flex flex-wrap items-baseline gap-2">
            <code className="text-ink-3">{pattern}</code>
            {preview.valid ? (
              <>
                <span className="min-w-0 break-all">
                  {preview.segments.map((segment, part) =>
                    segment.match ? (
                      <mark key={part} className="bg-transparent text-ink underline decoration-accent decoration-2 underline-offset-2">
                        {segment.text}
                      </mark>
                    ) : (
                      <span key={part} className="text-ink-3">{segment.text}</span>
                    )
                  )}
                </span>
                <span className={preview.matched ? "text-success" : "text-ink-3"}>
                  {preview.matched ? t("policyExperience.patternHits") : t("policyExperience.patternMisses")}
                </span>
              </>
            ) : (
              <span className="text-danger">{t("policyExperience.patternInvalid")}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function ConditionRow({
  condition,
  index,
  total,
  change,
  remove,
  move,
  nested = false,
}: {
  condition: Condition;
  index: number;
  total: number;
  change: (value: Condition) => void;
  remove: () => void;
  move: (direction: -1 | 1) => void;
  nested?: boolean;
}) {
  const error = conditionError(condition);
  const range = condition.type === "size" ? ["minBytes", "maxBytes"] : ["minYear", "maxYear"];
  return (
    <div className="rounded-panel border border-rule bg-interactive p-3">
      <div className="flex flex-wrap items-center gap-2">
        <SelectInput
          aria-label={t("policyExperience.conditionType", { index: index + 1 })}
          className="w-44"
          value={condition.type}
          onChange={(event) => change(blankCondition(event.target.value))}
        >
          {CONDITION_TYPES.map((type) => (
            <option key={type} value={type}>
              {type}
            </option>
          ))}
        </SelectInput>
        <label className="flex items-center gap-1.5 text-meta">
          <input
            type="checkbox"
            checked={condition.negate === true}
            onChange={(event) => {
              const next = { ...condition };
              if (event.target.checked) next.negate = true;
              else delete next.negate;
              change(next);
            }}
          />{t("policyExperience.negated")}</label>
        {!nested && (
          <span className="text-meta text-ink-3">{t("policyExperience.andRequired")}</span>
        )}
        {!nested && (
          <span className="ml-auto flex gap-1">
            <Button variant="ghost" disabled={index === 0} onClick={() => move(-1)}>
              ↑
            </Button>
            <Button variant="ghost" disabled={index === total - 1} onClick={() => move(1)}>
              ↓
            </Button>
            <Button variant="ghost" onClick={remove}>{t("policyExperience.remove")}</Button>
          </span>
        )}
      </div>
      {isPatternCondition(condition.type) ? (
        <div className="mt-2 space-y-1">
          {(patternsOf(condition).length ? patternsOf(condition) : [""]).map(
            (pattern, patternIndex) => (
              <div key={patternIndex} className="flex items-center gap-2">
                <TextInput
                  className="text-meta"
                  aria-label={t("policyExperience.pattern", { type: condition.type, patternIndex: patternIndex + 1 })}
                  aria-invalid={pattern.length > 0 && !regexIsValid(pattern) ? true : undefined}
                  value={pattern}
                  onChange={(event) =>
                    change(withPattern(condition, patternIndex, event.target.value))
                  }
                  placeholder={t("policyExperience.regularExpression")}
                />
                {patternsOf(condition).length > 0 ? (
                  <Button
                    variant="ghost"
                    aria-label={t("policyExperience.removePattern", { type: condition.type, patternIndex: patternIndex + 1 })}
                    onClick={() => change(removePattern(condition, patternIndex))}
                  >{t("policyExperience.remove")}</Button>
                ) : null}
              </div>
            )
          )}
          <Button variant="ghost" onClick={() => change(addPattern(condition))}>{t("policyExperience.addPattern")}</Button>
        </div>
      ) : VALUE_FIELD[condition.type] ? (
        <TextInput
          className="mt-2 text-meta"
          aria-label={t("residual.value0_comma_separated_values_e867c1", { value0: condition.type })}
          value={valuesOf(condition)}
          onChange={(event) => change(withValues(condition, event.target.value))}
          placeholder={t("policyExperience.valueValue")}
        />
      ) : null}
      {condition.type === "size" || condition.type === "year" ? (
        <div className="mt-2 grid grid-cols-2 gap-2">
          {range.map((field) => (
            <TextInput
              key={field}
              type="number"
              min="0"
              aria-label={`${condition.type} ${field}`}
              placeholder={field.startsWith("min") ? t("policyExperience.minimum") : t("policyExperience.maximum")}
              value={condition[field] == null ? "" : String(condition[field])}
              onChange={(event) =>
                change({
                  ...condition,
                  [field]: event.target.value ? Number(event.target.value) : null,
                })
              }
            />
          ))}
        </div>
      ) : null}
      {condition.type === "revision" ? (
        <div className="mt-2 flex flex-wrap gap-4">
          {["proper", "repack", "real"].map((flag) => (
            <label key={flag} className="flex items-center gap-1.5 text-meta">
              <input
                type="checkbox"
                checked={condition[flag] === true}
                onChange={(event) => {
                  const next = { ...condition };
                  if (event.target.checked) next[flag] = true;
                  else delete next[flag];
                  change(next);
                }}
              />
              {flag.toUpperCase()}
            </label>
          ))}
        </div>
      ) : null}
      {error ? <p className="mt-1 text-meta text-danger">{error}</p> : null}
    </div>
  );
}

export function CustomFormatEditor() {
  const qc = useQueryClient();
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const query = useQuery({
    queryKey: ["policy-formats"],
    queryFn: () => api<FormatsResponse>("/policy/formats"),
  });
  const observe = useObserveMode({ enabled: isAdmin });
  const effectsDisabled =
    !isAdmin ||
    observe.isPending ||
    observe.isError ||
    observe.data?.observe === true ||
    !query.isSuccess;
  const policyReadReason = query.isError
    ? t("policyExperience.customFormatPolicyCouldNot")
    : t("policyExperience.customFormatPolicyMustFinish");
  const disabledReason = !isAdmin
    ? t("policyExperience.administratorAccessIsRequiredTo")
    : observe.data?.observe
      ? t("ux.observe.mutationsDenied")
      : !query.isSuccess
        ? policyReadReason
        : t("policyExperience.runtimeEffectStateMustBe");
  const [drafts, setDrafts] = useState<FormatDto[] | null>(null);
  const [draftVersion, setDraftVersion] = useState<number | null>(null);
  const [activeId, setActiveId] = useState("");
  const [plan, setPlan] = useState<{
    changes: { op: string; name: string; fields?: string[] }[];
    unchanged: string[];
  } | null>(null);
  const [testTitle, setTestTitle] = useState("");
  const [previewScore, setPreviewScore] = useState("100");
  const draftFingerprint = useRef("");
  const planMutation = useMutation({
    mutationFn: (formats: FormatDto[]) =>
      api<typeof plan>("/policy/formats/plan", {
        method: "POST",
        body: JSON.stringify({ formats }),
      }),
    onSuccess: (result, submitted) => {
      if (JSON.stringify(submitted) === draftFingerprint.current) setPlan(result);
    },
  });
  const apply = useMutation({
    mutationFn: (formats: FormatDto[]) =>
      api("/policy/formats/apply", {
        method: "POST",
        body: JSON.stringify({
          formats,
          expectedVersion: draftVersion ?? query.data?.version ?? 0,
          comment: t("residual.policy_editor_798cd7"),
        }),
      }),
    onSuccess: async () => {
      setDrafts(null);
      setDraftVersion(null);
      setPlan(null);
      await qc.invalidateQueries({ queryKey: ["policy-formats"] });
    },
  });
  const test = useMutation({
    mutationFn: (format: FormatDto) =>
      api<{
        parsed: unknown;
        evaluation: {
          matched: boolean;
          valid: boolean;
          tree?: ExpressionTrace;
          conditions: {
            condition: Condition;
            passed: boolean;
            status?: ExpressionTrace["status"];
          }[];
        };
        scorePreview: { before: number; after: number };
        savedTests?: FormatTestResult[];
      }>("/policy/formats/test", {
        method: "POST",
        body: JSON.stringify({
          spec: format.spec,
          title: testTitle,
          previousSpec: query.data?.formats.find((item) => item.id === format.id)?.spec,
          formatScore: Number(previewScore),
        }),
      }),
  });
  const formats = drafts ?? query.data?.formats ?? [];
  // ST028: formats no profile scores carry an "Unused" label and can be listed on their own.
  const scoreCounts = readScoreCounts(query.data?.profileScoreCounts);
  const [onlyUnused, setOnlyUnused] = useState(false);
  const unusedCount = formats.filter((format) => isUnusedFormat(scoreCounts, format.id)).length;
  const formatReview = useSettingsChangeReview({
    baseline: { formats: query.data?.formats ?? [] },
    current: { formats },
    authority: { actor: session.data?.user.id, role: session.data?.user.role },
    revision: [
      query.data?.version,
      session.data?.user.id,
      session.data?.user.role,
      observe.data?.observe,
      JSON.stringify(drafts),
      effectsDisabled,
      apply.isPending,
    ],
    canConfirm:
      !effectsDisabled &&
      session.data?.user.role === "admin" &&
      observe.isSuccess &&
      observe.data?.observe === false &&
      query.isSuccess &&
      !!drafts &&
      !!plan &&
      !apply.isPending,
    submit: () => {
      if (drafts && query.isSuccess && plan) apply.mutate(drafts);
    },
    title: t("settings.changeReview.title"),
    confirmLabel: t("settings.changeReview.confirm"),
    cancelLabel: t("settings.changeReview.cancel"),
    unchangedLabel: t("settings.changeReview.unchanged"),
  });
  draftFingerprint.current = JSON.stringify(formats);
  const active = formats.find((format) => format.id === activeId) ?? formats[0];
  // ST031: saved example titles are re-checked shortly after every change to the format
  const checkSaved = useMutation({
    mutationFn: (spec: FormatDto["spec"]) =>
      api<{ savedTests?: FormatTestResult[] }>("/policy/formats/test", {
        method: "POST",
        body: JSON.stringify({ spec, title: spec.tests?.[0]?.title ?? "" }),
      }),
  });
  const activeSpecKey = active ? JSON.stringify(active.spec) : "";
  const runCheck = checkSaved.mutate;
  useEffect(() => {
    if (!active?.spec.tests?.length) return;
    const spec = active.spec;
    const timer = window.setTimeout(() => runCheck(spec), 600);
    return () => window.clearTimeout(timer);
    // the serialised spec is the dependency: a new object with the same content does not re-run it
  }, [activeSpecKey, runCheck]);
  const savedResults = checkSaved.data?.savedTests ?? test.data?.savedTests;
  const update = (next: FormatDto) => {
    if (planMutation.isPending || apply.isPending) return;
    setDrafts((current) =>
      (current ?? query.data?.formats ?? []).map((format) =>
        format.id === next.id ? next : format
      )
    );
    setPlan(null);
    test.reset();
  };
  const invalid = formats.some(
    (format) =>
      !format.name.trim() ||
      (format.mediaDomains !== null && format.mediaDomains.length === 0) ||
      (format.spec.version === 2
        ? !format.spec.expression ||
          !expressionLeaves(format.spec.expression).length ||
          expressionLeaves(format.spec.expression).some(conditionError)
        : !format.spec.conditions.length || format.spec.conditions.some(conditionError))
  );
  return (
    <section>
      <fieldset
        disabled={planMutation.isPending || apply.isPending}
        onClickCapture={(event) => {
          if (planMutation.isPending || apply.isPending) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
        onChangeCapture={(event) => {
          if (planMutation.isPending || apply.isPending) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <StateChip tone="neutral">{t("policyExperience.version", { version: query.data?.version ?? 0 })}</StateChip>
          {query.data?.provenance ? (
            <span className="text-meta text-ink-3">
              {query.data.provenance.source} ·{" "}
              {query.data.provenance.comment ?? t("policyExperience.noComment")}
            </span>
          ) : null}
          <span className="ml-auto">
            <Button
              disabled={!query.isSuccess || !!drafts || apply.isPending}
              title={!query.isSuccess ? policyReadReason : undefined}
              onClick={() => {
                setDrafts(structuredClone(query.data?.formats ?? []));
                setDraftVersion(query.data?.version ?? 0);
                setActiveId(query.data?.formats[0]?.id ?? "");
              }}
            >{t("policyExperience.editFormats")}</Button>
          </span>
        </div>
        {observe.data?.observe ? (
          <p className="mt-3 border-l-4 border-warning bg-warning/10 px-3 py-2 text-meta text-ink-2">{t("policyExperience.shadowObserveTestsAndPlan")}</p>
        ) : null}
        {query.isPending && !drafts ? (
          <p className="mt-4 text-meta text-ink-3">{t("policyExperience.loadingCustomFormatPolicy")}</p>
        ) : query.isError && !drafts ? (
          <div className="mt-4">
            <p role="alert" className="text-meta text-danger">
              {query.error.message}
            </p>
            <Button className="mt-2" onClick={() => void query.refetch()}>{t("policyExperience.retryCustomFormats")}</Button>
          </div>
        ) : (
          <div className="mt-4 grid gap-4 lg:grid-cols-[14rem_1fr]">
            <aside className="space-y-1">
              {unusedCount > 0 || onlyUnused ? (
                <div className="mb-2">
                  <Toggle id="formats-only-unused" label={t("formatUsage.onlyUnused", { count: unusedCount })} checked={onlyUnused} onChange={setOnlyUnused} />
                </div>
              ) : null}
              {visibleFormats(formats, scoreCounts, onlyUnused).map((format) => (
                <button
                  type="button"
                  key={format.id}
                  onClick={() => {
                    setActiveId(format.id);
                    test.reset();
                  }}
                  className={`block w-full rounded-panel px-3 py-2 text-left text-meta ${active?.id === format.id ? "bg-interactive font-medium" : "hover:bg-interactive/60"}`}
                >
                  {format.name || t("policyExperience.untitled")}
                  {isUnusedFormat(scoreCounts, format.id) ? (
                    <span className="ml-1.5 rounded-control border border-rule px-1 text-label text-ink-3">{t("formatUsage.unused")}</span>
                  ) : null}
                </button>
              ))}
              {drafts ? (
                <Button
                  className="mt-2"
                  onClick={() => {
                    const format: FormatDto = {
                      id: id(),
                      name: t("residual.new_format_ec26fa"),
                      spec: { conditions: [blankCondition()] },
                      mediaDomains: null,
                      trashId: null,
                      updatedAt: new Date().toISOString(),
                    };
                    setDrafts((current) => [...(current ?? []), format]);
                    setActiveId(format.id);
                  }}
                >{t("policyExperience.addFormat")}</Button>
              ) : null}
              {drafts && active ? (
                // ST029: the selected format as a starting point for a new one
                <Button
                  variant="ghost"
                  onClick={() => {
                    const copy = duplicateFormat(active, id());
                    setDrafts((current) => [...(current ?? []), copy]);
                    setActiveId(copy.id);
                    setPlan(null);
                    test.reset();
                  }}
                >
                  {t("formatCopy.button")}
                </Button>
              ) : null}
            </aside>
            {active ? (
              <div>
                <div className="flex gap-2">
                  <TextInput
                    disabled={!drafts}
                    aria-label={t("policyExperience.customFormatName")}
                    value={active.name}
                    onChange={(event) => update({ ...active, name: event.target.value })}
                  />
                  {drafts ? (
                    <Button
                      variant="ghost"
                      onClick={() => {
                        setDrafts((current) =>
                          (current ?? []).filter((format) => format.id !== active.id)
                        );
                        setActiveId("");
                        setPlan(null);
                      }}
                    >{t("policyExperience.delete")}</Button>
                  ) : null}
                </div>
                <fieldset disabled={!drafts || apply.isPending} className="mt-3 space-y-2">
                  <legend className="text-xs">{t("policyExperience.mediaDomainScope")}</legend>
                  <label className="flex items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={active.mediaDomains === null}
                      onChange={(event) =>
                        update({ ...active, mediaDomains: event.target.checked ? null : ["movie"] })
                      }
                    />{t("policyExperience.allMediaDomains")}</label>
                  {active.mediaDomains !== null && (
                    <div className="flex flex-wrap gap-3">
                      {[
                        "movie",
                        "series",
                        "anime",
                        "music",
                        "book",
                        "audiobook",
                        "comic",
                        "other",
                      ].map((domain) => (
                        <label key={domain} className="flex items-center gap-1 text-xs">
                          <input
                            type="checkbox"
                            aria-label={t("policyExperience.formatDomain", { domain })}
                            checked={active.mediaDomains!.includes(domain)}
                            onChange={(event) =>
                              update({
                                ...active,
                                mediaDomains: event.target.checked
                                  ? [...active.mediaDomains!, domain]
                                  : active.mediaDomains!.filter((item) => item !== domain),
                              })
                            }
                          />
                          {domain}
                        </label>
                      ))}
                    </div>
                  )}
                </fieldset>
                {active.spec.version === 2 && active.spec.expression ? (
                  <div className="mt-3">
                    <p className="mb-2 text-xs">{t("policyExperience.expressionV2NestedAndOr")}</p>
                    <CustomFormatExpressionEditor
                      value={active.spec.expression}
                      disabled={!drafts || apply.isPending}
                      onChange={(expression) =>
                        update({
                          ...active,
                          spec: { ...active.spec, version: 2, conditions: [], expression },
                        })
                      }
                      renderCondition={(condition, change) => (
                        <ConditionRow
                          nested
                          condition={condition}
                          index={0}
                          total={1}
                          change={change}
                          remove={() => {}}
                          move={() => {}}
                        />
                      )}
                    />
                  </div>
                ) : (
                  <fieldset disabled={!drafts || apply.isPending}>
                    {" "}
                    <div className="mt-3 space-y-2">
                      {active.spec.conditions.map((condition, index) => (
                        <ConditionRow
                          key={index}
                          condition={condition}
                          index={index}
                          total={active.spec.conditions.length}
                          change={(value) =>
                            update({
                              ...active,
                              spec: {
                                ...active.spec,
                                conditions: active.spec.conditions.map((item, itemIndex) =>
                                  itemIndex === index ? value : item
                                ),
                              },
                            })
                          }
                          remove={() =>
                            update({
                              ...active,
                              spec: {
                                ...active.spec,
                                conditions: active.spec.conditions.filter(
                                  (_, itemIndex) => itemIndex !== index
                                ),
                              },
                            })
                          }
                          move={(direction) => {
                            const conditions = [...active.spec.conditions];
                            const target = index + direction;
                            [conditions[index], conditions[target]] = [
                              conditions[target]!,
                              conditions[index]!,
                            ];
                            update({ ...active, spec: { ...active.spec, conditions } });
                          }}
                        />
                      ))}
                    </div>
                    {drafts ? (
                      <Button
                        className="mt-2"
                        onClick={() =>
                          update({
                            ...active,
                            spec: {
                              ...active.spec,
                              conditions: [...active.spec.conditions, blankCondition()],
                            },
                          })
                        }
                      >{t("policyExperience.addCondition")}</Button>
                    ) : null}
                    {drafts && (
                      <Button
                        onClick={() =>
                          update({
                            ...active,
                            spec: {
                              ...active.spec,
                              version: 2,
                              conditions: [],
                              expression: legacyExpression(active.spec.conditions),
                            },
                          })
                        }
                      >{t("policyExperience.convertToAndOrExpression")}</Button>
                    )}
                  </fieldset>
                )}
                <div className="mt-4 rounded-panel border border-rule p-3">
                  <p className="text-label uppercase tracking-label text-ink-3">{t("policyExperience.testThisTitle")}</p>
                  <label className="mt-2 block text-xs">{t("policyExperience.previewScoreSimulation")}<TextInput
                      type="number"
                      aria-label={t("policyExperience.previewCustomFormatScore")}
                      value={previewScore}
                      onChange={(event) => {
                        setPreviewScore(event.target.value);
                        test.reset();
                      }}
                    />
                  </label>
                  <p className="text-xs text-ink-3">{t("policyExperience.comparesThisTitleAgainstThe")}</p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <TextInput
                      aria-label={t("policyExperience.customFormatTestTitle")}
                      value={testTitle}
                      onChange={(event) => {
                        setTestTitle(event.target.value);
                        test.reset();
                      }}
                      placeholder={t("policyExperience.movie20242160pWebDl")}
                    />
                    <Button disabled={!testTitle.trim()} onClick={() => test.mutate(active)}>{t("policyExperience.test")}</Button>
                    <a
                      className="rounded-panel border border-rule px-3 py-2 text-meta"
                      href={`/release-lab?title=${encodeURIComponent(testTitle)}`}
                    >{t("policyExperience.openInReleaseLab")}</a>
                  </div>
                  <RecentFormatTest draft={{ draftId: active.id, name: active.name, formatId: query.data?.formats.some((format) => format.id === active.id) ? active.id : null, formatUpdatedAt: query.data?.formats.some((format) => format.id === active.id) ? active.updatedAt : null, editorVersion: query.data?.version ?? null, spec: active.spec, mediaDomains: active.mediaDomains }} disabled={!query.isSuccess || apply.isPending || planMutation.isPending} />
                  {drafts && test.data && testTitle.trim() ? (
                    <Button
                      variant="ghost"
                      className="mt-1"
                      onClick={() =>
                        update({
                          ...active,
                          spec: {
                            ...active.spec,
                            tests: withSavedTest(active.spec.tests, testTitle, test.data!.evaluation.matched),
                          },
                        })
                      }
                    >
                      {test.data.evaluation.matched ? t("formatTests.keepMatch") : t("formatTests.keepNoMatch")}
                    </Button>
                  ) : null}
                  {active.spec.tests?.length ? (
                    <div className="mt-2">
                      <p className="text-label uppercase tracking-label text-ink-3">{t("formatTests.heading")}</p>
                      <ul className="mt-1 space-y-1">
                        {savedTestRows(active.spec.tests, savedResults).map((row) => (
                          <li key={row.title} className="flex flex-wrap items-center gap-2 text-meta">
                            <IconStateChip
                              tone={row.state === "passed" ? "success" : row.state === "failed" ? "danger" : "neutral"}
                              icon={row.state === "passed" ? "check_circle" : row.state === "failed" ? "cancel" : "schedule"}
                              label={t(`formatTests.state.${row.state}`)}
                            />
                            <span className="min-w-0 flex-1 break-all text-ink-2">{row.title}</span>
                            <span className="text-ink-3">
                              {row.shouldMatch ? t("formatTests.shouldMatch") : t("formatTests.shouldNotMatch")}
                            </span>
                            {drafts ? (
                              <Button
                                variant="ghost"
                                aria-label={t("formatTests.remove", { title: row.title })}
                                onClick={() =>
                                  update({ ...active, spec: { ...active.spec, tests: withoutSavedTest(active.spec.tests, row.title) } })
                                }
                              >
                                {t("formatTests.removeShort")}
                              </Button>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  <LivePatternPreview spec={active.spec} sample={testTitle} />
                  <RecentReleasePatternPreview spec={active.spec} />
                  {test.data ? (
                    <div className="mt-2 flex flex-wrap gap-1">
                      <p className="w-full text-xs">{t("policyExperience.sampleScoreContribution", { before: test.data.scorePreview.before, after: test.data.scorePreview.after })}
                      </p>
                      <StateChip
                        tone={
                          test.data.evaluation.tree?.status === "unknown-evidence"
                            ? "warning"
                            : test.data.evaluation.matched
                              ? "success"
                              : "danger"
                        }
                      >
                        {!test.data.evaluation.valid
                          ? t("policyExperience.invalid")
                          : test.data.evaluation.tree?.status === "unknown-evidence"
                            ? t("policyExperience.unknownEvidence")
                            : test.data.evaluation.matched
                              ? t("policyExperience.match")
                              : t("policyExperience.noMatch")}
                      </StateChip>
                      {test.data.evaluation.tree && (
                        <ul className="w-full space-y-1">
                          <CustomFormatTrace tree={test.data.evaluation.tree} />
                        </ul>
                      )}
                      {test.data.evaluation.conditions.map((item, index) => (
                        <StateChip
                          key={index}
                          tone={
                            item.status === "unknown-evidence"
                              ? "warning"
                              : item.passed
                                ? "success"
                                : "danger"
                          }
                        >
                          {item.status === "unknown-evidence" ? "?" : item.passed ? "✓" : "✕"}{" "}
                          {item.condition.type}
                        </StateChip>
                      ))}
                    </div>
                  ) : null}
                </div>
              </div>
            ) : (
              <p className="text-meta text-ink-3">{t("policyExperience.noCustomFormatsConfigured")}</p>
            )}
          </div>
        )}
        {drafts ? (
          <div className="mt-4 border-t border-rule pt-4">
            {formatReview.dialog}
            <DirtyFormActions dirty={JSON.stringify(drafts) !== JSON.stringify(query.data?.formats ?? [])} revision={JSON.stringify(drafts)} busy={apply.isPending || planMutation.isPending} label={t("policyExperience.customFormatScores")} className="flex flex-wrap gap-2">
              <Button
                disabled={apply.isPending}
                onClick={() => {
                  setDrafts(null);
                  setDraftVersion(null);
                  setPlan(null);
                  apply.reset();
                  test.reset();
                  void query.refetch();
                }}
              >{t("policyExperience.discardFormatChanges")}</Button>
              <Button
                disabled={invalid || !query.isSuccess || planMutation.isPending}
                title={!query.isSuccess ? policyReadReason : undefined}
                onClick={() => query.isSuccess && planMutation.mutate(drafts)}
              >{t("policyExperience.previewSemanticChange")}</Button>
              <Button
                variant="primary"
                disabled={invalid || !plan || effectsDisabled || apply.isPending}
                title={effectsDisabled ? disabledReason : undefined}
                onClick={() => query.isSuccess && formatReview.requestReview()}
              >{t("policyExperience.applyVersionedChange")}</Button>
            </DirtyFormActions>
            {plan ? (
              <div className="mt-3 grid gap-2 sm:grid-cols-3">
                {plan.changes.map((change) => (
                  <p
                    key={`${change.op}:${change.name}`}
                    className="rounded-control border border-rule px-2 py-1 text-meta"
                  >
                    <span className={change.op === "remove" ? "text-danger" : "text-warning"}>
                      {change.op.toUpperCase()}
                    </span>{" "}
                    {change.name} {change.fields?.join(", ")}
                  </p>
                ))}
                {!plan.changes.length ? (
                  <p className="text-meta text-success">{t("policyExperience.noSemanticChanges")}</p>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
        {planMutation.isError || apply.isError || test.isError ? (
          <p role="alert" className="mt-3 text-meta text-danger">
            {(planMutation.error ?? apply.error ?? test.error)?.message}
          </p>
        ) : null}
        <CustomFormatHistory
          version={query.data?.version ?? 0}
          disabled={effectsDisabled || !!drafts || apply.isPending}
        />
      </fieldset>
    </section>
  );
}

function CustomFormatHistory({ version, disabled }: { version: number; disabled: boolean }) {
  const qc = useQueryClient();
  const history = useQuery({
    queryKey: ["policy-format-history", version],
    queryFn: () =>
      api<{ history: { version: number; source: string; comment: string | null; changes?: FormatVersionChanges | null }[] }>(
        "/policy/formats/history"
      ),
  });
  const [target, setTarget] = useState("");
  const [baseVersion, setBaseVersion] = useState<number | null>(null);
  const preview = useMutation({
    mutationFn: () =>
      api<{ changes: { op: string; name: string }[] }>("/policy/formats/rollback/plan", {
        method: "POST",
        body: JSON.stringify({ version: Number(target) }),
      }),
    onMutate: () => setBaseVersion(version),
  });
  const rollback = useMutation({
    mutationFn: () =>
      api("/policy/formats/rollback", {
        method: "POST",
        body: JSON.stringify({ version: Number(target), expectedVersion: baseVersion }),
      }),
    onSuccess: async () => {
      preview.reset();
      setTarget("");
      await qc.invalidateQueries({ queryKey: ["policy-formats"] });
    },
  });
  return (
    <details className="mt-5 rounded-control border border-rule p-3">
      <summary className="cursor-pointer text-sm">{t("policyExperience.customFormatVersionHistory")}</summary>
      {history.isError && <div role="alert"><p className="text-danger">{failureText(history.error)}</p><details className="mt-1 text-meta text-ink-3"><summary className="cursor-pointer">{t("pageCrash.details")}</summary><pre className="mt-1 whitespace-pre-wrap break-words">{history.error.message}</pre></details></div>}
      <div className="mt-2 flex flex-wrap gap-2">
        <SelectInput
          aria-label={t("policyExperience.customFormatHistoryVersion")}
          value={target}
          disabled={rollback.isPending || preview.isPending}
          onChange={(event) => {
            setTarget(event.target.value);
            preview.reset();
            rollback.reset();
          }}
        >
          <option value="">{t("policyExperience.chooseAnOlderVersion")}</option>
          {history.data?.history
            .filter((item) => item.version !== version)
            .map((item) => (
              <option key={item.version} value={item.version}>{t("policyExperience.version2", { version: item.version, source: item.source, value: item.comment ? ` · ${item.comment}` : "" })}
              </option>
            ))}
        </SelectInput>
        <Button
          disabled={!target || preview.isPending || rollback.isPending}
          onClick={() => preview.mutate()}
        >{t("policyExperience.previewFormatRollback")}</Button>
      </div>
      {preview.data && (
        <div className="mt-2 space-y-2">
          <p className="text-xs">{t("policyExperience.createsANewVersionFrom", { target })}</p>
          {preview.data.changes.map((item) => (
            <p className="text-xs" key={`${item.op}:${item.name}`}>
              {item.op}: {item.name}
            </p>
          ))}
          <Button
            disabled={disabled || rollback.isPending || preview.isPending}
            onClick={() => rollback.mutate()}
          >{t("policyExperience.applyFormatRollback")}</Button>
        </div>
      )}
      {(preview.isError || rollback.isError) && (
        <p role="alert">{preview.error?.message ?? rollback.error?.message}</p>
      )}
      {rollback.isSuccess && (
        <p role="status">{t("policyExperience.customFormatRollbackAppliedAs")}</p>
      )}
      {/* ST030: what each version added (+) and removed (-) compared with the one before */}
      {history.data && history.data.history.length > 0 && (
        <ol className="mt-3 space-y-2" aria-label={t("formatHistory.changes")}>
          {history.data.history.slice(0, 12).map((item) => (
            <li key={item.version} className="text-meta">
              <p className="font-medium text-ink">{t("formatHistory.version", { version: item.version, source: item.source })}{item.comment ? ` · ${item.comment}` : ""}</p>
              {item.changes === undefined ? null : item.changes === null ? (
                <p className="text-ink-3">{t("formatHistory.unreadable")}</p>
              ) : formatChangeLines(item.changes).length === 0 ? (
                <p className="text-ink-3">{t("formatHistory.noChanges")}</p>
              ) : (
                <ul className="mt-0.5 space-y-0.5">
                  {formatChangeLines(item.changes).map((line) => (
                    <li key={`${line.sign}${line.text}`} className={line.sign === "+" ? "text-success" : "text-danger"}>
                      <span aria-hidden="true">{line.sign} </span>
                      <span>{line.sign === "+" ? t("formatHistory.added", { text: line.text }) : t("formatHistory.removed", { text: line.text })}</span>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ol>
      )}
    </details>
  );
}
function ProfileLifecycle({
  archive,
  profile,
  disabled,
  isAdmin,
  referencesDisabled,
  onCreated,
  onBusyChange,
}: {
  archive: ProfileArchiveController;
  profile: ProfileDto | undefined;
  disabled: boolean;
  isAdmin: boolean;
  referencesDisabled: boolean;
  onCreated: (id: string) => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [inspect, setInspect] = useState(false);
  const references = useQuery({
    queryKey: ["profile-references", profile?.id],
    queryFn: () =>
      api<{ counts: Record<string, number | null>; isDefault: boolean; reason: string }>(
        `/policy/profiles/${profile!.id}/references`
      ),
    enabled: inspect && !!profile && isAdmin,
  });
  const create = useMutation({
    mutationFn: (body: { name: string; cloneFrom?: string; expectedUpdatedAt?: string }) =>
      api<{ id: string }>("/policy/profiles", { method: "POST", body: JSON.stringify(body) }),
    onMutate: () => onBusyChange(true),
    onSettled: () => onBusyChange(false),
    onSuccess: async (result, submitted) => {
      setName((current) => (current.trim() === submitted.name ? "" : current));
      await qc.invalidateQueries({ queryKey: ["policy-profiles"] });
      onCreated(result.id);
    },
  });
  return (
    <div className="mb-4 rounded-control border border-rule p-3">
      <label className="text-meta">{t("policyExperience.newProfileName")}<TextInput
          aria-label={t("policyExperience.newProfileName")}
          value={name}
          maxLength={120}
          disabled={disabled || create.isPending}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <div className="mt-2 flex flex-wrap gap-2">
        <DirtyFormActions dirty={name.length > 0} busy={create.isPending} revision={name} label={t("subtitleProfiles.newProfile")} onCancel={() => { setName(""); create.reset(); }} className="flex flex-wrap gap-2">
        <Button
          disabled={disabled || create.isPending || !name.trim()}
          onClick={() => create.mutate({ name: name.trim() })}
        >{t("policyExperience.createProfile")}</Button>
        <Button
          disabled={disabled || create.isPending || !name.trim() || !profile}
          onClick={() =>
            create.mutate({
              name: name.trim(),
              cloneFrom: profile!.id,
              expectedUpdatedAt: profile!.updatedAt,
            })
          }
        >{t("policyExperience.cloneSavedProfile")}</Button>
        </DirtyFormActions>
        <Button
          disabled={
            disabled ||
            create.isPending ||
            archive.isPending ||
            !profile ||
            (!profile.archivedAt && profile.isDefault)
          }
          onClick={() =>
            profile &&
            void archive.mutate({
              id: profile.id,
              archived: !profile.archivedAt,
              expectedUpdatedAt: profile.updatedAt,
            })
          }
        >
          {profile?.archivedAt ? t("policyExperience.restoreProfile") : t("policyExperience.archiveProfile")}
        </Button>
        <Button
          disabled={!profile || !isAdmin || referencesDisabled}
          onClick={() => setInspect((current) => !current)}
        >{t("policyExperience.inspectReferences")}</Button>
      </div>
      <p className="mt-2 text-meta text-ink-3">{t("policyExperience.newProfilesUseTheBundled")}</p>
      <ProfileArchiveFeedback controller={archive} />
      {create.isPending && <p role="status">{t("policyExperience.creatingProfile")}</p>}
      {create.isError && <p role="alert">{create.error.message}</p>}
      {create.isSuccess && <p role="status">{t("policyExperience.profileCreated")}</p>}
      {inspect && profile && isAdmin && (
        <div className="mt-2 text-meta">
          {references.isPending && <p role="status">{t("policyExperience.loadingReferences")}</p>}
          {references.isError && (
            <p role="alert">
              {references.error.message}{" "}
              <Button onClick={() => void references.refetch()}>{t("policyExperience.retryReferences")}</Button>
            </p>
          )}
          {references.data && (
            <>
              <p>
                {references.data.isDefault
                  ? t("policyExperience.implicitDefaultProfile")
                  : t("policyExperience.notTheImplicitDefault")}
              </p>
              {Object.entries(references.data.counts).map(([kind, count]) => (
                <p key={kind}>
                  {t(PROFILE_REFERENCE_LABELS[kind] ?? "settings.profiles.references.other")}:{" "}
                  {count ?? t("policyExperience.unavailable")}
                </p>
              ))}
              <p>{t("settings.profiles.references.partialHint")}</p>
              <p>{references.data.reason}</p>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function ProfileImpactPreview({
  current,
  proposed,
  formats,
}: {
  current: ProfileSemanticValues;
  proposed: ProfileSemanticValues;
  formats: readonly { id: string; name: string }[];
}) {
  const impact = diffProfileSemantics(
    current,
    proposed,
    Object.fromEntries(formats.map((format) => [format.id, format.name]))
  );

  return (
    <div className="mt-5 rounded-control border border-rule bg-interactive p-3">
      <h3 className="text-label uppercase tracking-label text-ink-3">{t("policyExperience.currentVsProposed")}</h3>
      {impact.length ? (
        impact.map((line) => (
          <p key={line} className="mt-1 text-meta text-ink-2">
            {line}
          </p>
        ))
      ) : (
        <p className="mt-1 text-meta text-ink-3">{t("policyExperience.noSemanticChanges")}</p>
      )}
    </div>
  );
}

/** ST006: what uses this profile, with a link to the filtered library per version setup. */
function ProfileUsageSummary({ usage }: { usage: ProfileUsage }) {
  if (profileUnused(usage)) return <p className="text-ink-3">{t("profileUsage.unused")}</p>;
  return (
    <div>
      <p>
        {t("profileUsage.usedBy", { movies: usage.movies, series: usage.series, lists: usage.lists })}
      </p>
      {usage.setups.length > 0 ? (
        <ul className="mt-1 space-y-0.5">
          {usage.setups.map((setup) => {
            const href = setupLibraryHref(setup);
            const label = t("profileUsage.viaSetup", { name: setup.name, titles: setup.titles });
            return (
              <li key={setup.id}>
                {href && setup.titles > 0 ? (
                  <a className="text-accent underline underline-offset-2" href={href}>
                    {label}
                  </a>
                ) : (
                  label
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

function ProfileOverviewCard({
  profile,
  qualities,
  selected,
  disabled,
  showRestrictionRules,
  usage,
  onOpen,
  formats = [],
}: {
  profile: ProfileDto;
  formats?: readonly ProfileFormatRef[];
  qualities: readonly QualityDefinition[];
  selected: boolean;
  disabled: boolean;
  showRestrictionRules: boolean;
  /** ST006: undefined = not known (non-admin, loading or failed), never a guessed zero */
  usage?: ProfileUsage | undefined;
  onOpen: () => void;
}) {
  const preferred = preferredQualityTargets(profile.allowed, profile.qualityGroups, qualities);
  const customFormats = customFormatSummary(profile);
  const audioLanguage = preferredAudioLanguage(profile.formatScores, formats);
  const cutoffScore = customFormats.cutoffScore ?? t("settings.profiles.noCutoff");

  return (
    <article
      className={`min-w-0 rounded-control border p-3 ${selected ? "border-accent bg-interactive" : "border-rule bg-raised"}`}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h3 className="min-w-0 break-words font-medium">{profile.name}</h3>
        {profile.isDefault ? (
          <StateChip tone="success">{t("settings.profiles.default")}</StateChip>
        ) : null}
        {profile.archivedAt ? (
          <StateChip tone="warning">{t("settings.profiles.archived")}</StateChip>
        ) : null}
        {/* ST022: the preferred audio language, first thing on the card */}
        {audioLanguage ? (
          <StateChip tone="info">{t("st022.chip", { name: audioLanguage.format.name, score: audioLanguage.score })}</StateChip>
        ) : null}
      </div>
      <div className="mt-2 space-y-1 text-meta leading-relaxed text-ink-2">
        <p>
          {profile.allowed.length
            ? t("settings.profiles.allowed", { qualities: profile.allowed.join(", ") })
            : t("settings.profiles.noAllowed")}
        </p>
        <p>
          {preferred.length
            ? t("settings.profiles.preferred", { qualities: preferred.join(" or ") })
            : t("settings.profiles.noPreferred")}
        </p>
        <p>
          {t("settings.profiles.upgrades", {
            state: t(
              profile.upgradesAllowed
                ? "settings.profiles.upgradesOn"
                : "settings.profiles.upgradesOff"
            ),
          })}
        </p>
        <p>{t("settings.profiles.stop", { quality: profile.cutoff })}</p>
        <p>
          {customFormats.scoredCount
            ? t("settings.profiles.customFormatsSummary", {
                scored: customFormats.scoredCount,
                positive: customFormats.positiveCount,
                negative: customFormats.negativeCount,
                minimum: customFormats.minimumScore,
                cutoff: cutoffScore,
              })
            : t("settings.profiles.customFormatsNone", {
                minimum: customFormats.minimumScore,
                cutoff: cutoffScore,
              })}
        </p>
        {showRestrictionRules && typeof profile.restrictionCount === "number" ? (
          <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span>
              <strong>{profile.restrictionCount}</strong> {t("settings.profiles.restrictionRules")}
            </span>
            <a
              className="text-accent underline underline-offset-2"
              href={`/settings/release-restrictions?profileId=${encodeURIComponent(profile.id)}`}
            >
              {t("settings.profiles.restrictionRules.open")}
            </a>
          </p>
        ) : null}
        {usage ? <ProfileUsageSummary usage={usage} /> : null}
        {(() => {
          // ST021: expected size per movie from the cutoff quality's size definition
          // only video qualities have a meaningful "per movie" size
          if (!qualities.find((quality) => quality.name === profile.cutoff)?.resolution) return null;
          const expected = expectedProfileSize(profile, usage ? usage.movies : null);
          if (!expected) return <p className="text-ink-3">{t("profileSize.unknown", { quality: profile.cutoff })}</p>;
          return (
            <p>
              {expected.basis === "runtime"
                ? t("profileSize.perMovieRuntime", { size: expected.perMovieGiB, minutes: expected.runtimeMinutes ?? 0 })
                : t("profileSize.perMovie", { size: expected.perMovieGiB })}
              {expected.totalGiB !== null && usage && usage.movies > 0
                ? ` ${t("profileSize.total", { total: expected.totalGiB, movies: usage.movies })}`
                : ""}
            </p>
          );
        })()}
      </div>
      <Button
        className="mt-3 max-w-full whitespace-normal break-words text-left"
        aria-pressed={selected}
        disabled={disabled}
        onClick={onOpen}
      >
        {t("settings.profiles.open", { name: profile.name })}
      </Button>
    </article>
  );
}

export function ProfileEditor({
  mode,
  presentation = "studio",
  onDraftChange,
}: {
  mode: "definitions" | "profile";
  presentation?: "studio" | "workspace";
  onDraftChange?: (hasDraft: boolean) => void;
}) {
  const qc = useQueryClient();
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const query = useQuery({
    queryKey: ["policy-profiles"],
    queryFn: () => api<ProfilesResponse>("/policy/profiles"),
  });
  const observe = useObserveMode({ enabled: isAdmin });
  const usage = useQuery({
    queryKey: ["policy-profile-usage"],
    queryFn: async () => readProfileUsage(await api<unknown>("/policy/profiles/usage")),
    enabled: isAdmin && mode === "profile",
  });
  const effectsDisabled =
    !isAdmin ||
    !query.isSuccess ||
    observe.isPending ||
    observe.isError ||
    observe.data?.observe === true;
  const disabledReason = !isAdmin
    ? t("policyExperience.administratorAccessIsRequiredTo2")
    : observe.data?.observe
      ? t("ux.observe.mutationsDenied")
      : t("policyExperience.runtimeEffectStateMustBe2");
  const [selected, setSelected] = useState("");
  const [createBusy, setLifecycleBusy] = useState(false);
  const [matrixBusy, setMatrixBusy] = useState(false);
  const [draft, setDraft] = useState<ProfileDto | null>(null);
  const [impactSummaryHost, setImpactSummaryHost] = useState<HTMLSpanElement | null>(null);
  const impactSummaryId = useId();
  const workspace = presentation === "workspace";
  const groupedProfiles = partitionArchivedProfiles(query.data?.profiles ?? []);
  const visibleProfiles = groupedProfiles.active;
  const profile = query.data?.profiles.find((item) => item.id === selected) ?? visibleProfiles[0];
  // ST004: during Observe the edit can be kept as a draft and applied later from Operations.
  const saveAsDraft = useMutation({
    mutationFn: (value: ProfileDto) =>
      api<{ id: string; replaced: boolean }>("/config-drafts", {
        method: "POST",
        body: JSON.stringify({
          kind: "quality-profile",
          targetId: value.id,
          label: value.name,
          payload: profilePutBody(value),
          baseRevision: value.updatedAt ?? null,
        }),
      }),
    onSuccess: async () => {
      setDraft(null);
      await qc.invalidateQueries({ queryKey: ["config-drafts"] });
    },
  });
  const save = useMutation({
    mutationFn: (value: ProfileDto) =>
      api<{ updatedAt: string }>(`/policy/profiles/${value.id}`, {
        method: "PUT",
        body: JSON.stringify(profilePutBody(value)),
      }),
    onSuccess: async () => {
      setDraft(null);
      await qc.invalidateQueries({ queryKey: ["policy-profiles"] });
    },
  });
  const review = useSettingsChangeReview({
    baseline: profileReviewValues(profile),
    current: profileReviewValues(draft ?? undefined),
    authority: { actor: session.data?.user.id, role: session.data?.user.role },
    revision: [
      profile?.id,
      profile?.updatedAt,
      session.data?.user.id,
      session.data?.user.role,
      observe.data?.observe,
      JSON.stringify(draft),
      effectsDisabled,
      save.isPending,
    ],
    canConfirm:
      !effectsDisabled &&
      isAdmin &&
      observe.isSuccess &&
      observe.data?.observe === false &&
      !!draft &&
      !!profile &&
      draft.id === profile.id &&
      !save.isPending,
    submit: () => {
      if (draft) save.mutate(draft);
    },
    labels: {
      name: t("policyExperience.profileName"),
      allowed: t("policyExperience.allowedQualities"),
      qualityGroups: t("settings.profiles.qualityGroups"),
      cutoff: t("settings.profiles.stopLabel"),
      upgradesAllowed: t("settings.profiles.allowUpgrades"),
      minFormatScore: t("settings.profiles.minimumScore"),
      cutoffFormatScore: t("settings.profiles.upgradeScoreCutoff"),
      formatScores: t("policyExperience.customFormats"),
    },
    title: t("settings.changeReview.title"),
    confirmLabel: t("settings.changeReview.confirm"),
    cancelLabel: t("settings.changeReview.cancel"),
    unchangedLabel: t("settings.changeReview.unchanged"),
  });
  // ST032: the runtime the size limits are converted against (display only, never stored)
  const [typicalRuntime, setTypicalRuntime] = useState<number>(DEFAULT_TYPICAL_RUNTIME);
  // ST033: the library's real sizes per quality, fetched only when asked for
  const [showSizes, setShowSizes] = useState(false);
  const qualitySizes = useQualitySizes(showSizes && mode === "definitions");
  const archive = useProfileArchiveController(effectsDisabled || save.isPending || !!draft || createBusy || matrixBusy);
  const lifecycleBusy = createBusy || archive.blocked || matrixBusy;
  useEffect(() => {
    onDraftChange?.(draft !== null || lifecycleBusy || save.isPending);
  }, [draft, lifecycleBusy, onDraftChange, save.isPending]);
  // Typed custom-format scores (a lone "-" is kept while a negative score is typed).
  const [scoreText, setScoreText] = useState<Record<string, string>>({});
  useEffect(() => {
    if (draft === null) setScoreText({});
  }, [draft]);
  const scoreError = invalidScoreFields(scoreText).length > 0;
  const active = draft ?? profile;
  const comicPolicy = comicArchivePolicySchema.safeParse(active?.comicPolicy);
  const audioError =
    active?.audioPolicy != null &&
    !AudiobookQualityPolicySchema.safeParse(active.audioPolicy).success;
  const rangeError =
    active &&
    Object.values(active.sizeLimits).some((limit) => {
      const [min, preferred, max] = sizeValues(limit);
      return (
        sizeValues(limit).some(
          (value) => value != null && (!Number.isFinite(value) || value < 0)
        ) ||
        (min ?? -Infinity) > (preferred ?? Infinity) ||
        (preferred ?? -Infinity) > (max ?? Infinity) ||
        (min ?? -Infinity) > (max ?? Infinity)
      );
    });
  const lifecycle = (
    <>
    {mode === "profile" && (
        <FormatScoreMatrix disabled={effectsDisabled || save.isPending || !!draft || createBusy || archive.blocked} onDraftChange={setMatrixBusy} />
      )}
    <ProfileLifecycle
      archive={archive}
      profile={profile}
      disabled={effectsDisabled || save.isPending || lifecycleBusy || !!draft}
      isAdmin={isAdmin}
      referencesDisabled={save.isPending || lifecycleBusy || !!draft}
      onBusyChange={setLifecycleBusy}
      onCreated={(id) => {
        setSelected(id);
        setDraft(null);
      }}
    />
    {mode === "profile" && profile ? (
      <ProfileBulkAssign
        key={profile.id}
        profileId={profile.id}
        profileName={profile.name}
        disabled={effectsDisabled || save.isPending || lifecycleBusy || !!draft}
      />
    ) : null}
    <ArchivedProfileGroup profiles={groupedProfiles.archived} unknownCount={groupedProfiles.unknown.length} navigationDisabled={!!draft || save.isPending || lifecycleBusy} restoreDisabled={effectsDisabled || !!draft || save.isPending || lifecycleBusy || query.isFetching} onOpen={setSelected} onRestore={(item) => void archive.mutate({ id: item.id, archived: false, expectedUpdatedAt: item.updatedAt })} />
    </>
  );
  if (query.isPending)
    return (
      <p role="status">
        {workspace ? t("settings.profiles.loading") : t("policyExperience.loadingQualityProfiles")}
      </p>
    );
  if (query.isError)
    return (
      <div>
        <div role="alert"><p className="text-danger">{failureText(query.error)}</p><details className="mt-1 text-meta text-ink-3"><summary className="cursor-pointer">{t("pageCrash.details")}</summary><pre className="mt-1 whitespace-pre-wrap break-words">{query.error.message}</pre></details></div>
        <Button onClick={() => void query.refetch()}>
          {workspace ? t("settings.profiles.loadRetry") : t("policyExperience.retryProfiles")}
        </Button>
      </div>
    );
  if (!active)
    return (
      <section>
        {lifecycle}
        {workspace ? (
          <EmptyState
            title={t("settings.profiles.emptyTitle")}
            description={t("settings.profiles.emptyDescription")}
          />
        ) : (
          <p>{t("policyExperience.noQualityProfileExists")}</p>
        )}
      </section>
    );
  const updateLimit = (
    quality: string,
    field: "minGb" | "prefGb" | "maxGb" | "min" | "preferred" | "max",
    raw: string
  ) =>
    setDraft((current) =>
      current
        ? {
            ...current,
            sizeLimits: {
              ...current.sizeLimits,
              [quality]: {
                ...current.sizeLimits[quality],
                [field]: raw === "" ? undefined : Number(raw),
              },
            },
          }
        : current
    );
  const preferredTargets = preferredQualityTargets(
    active.allowed,
    active.qualityGroups,
    query.data.qualities
  );
  const qualityGroupsEditor = (
    <QualityGroupsEditor
      key={`${active.id}:${active.updatedAt}:${session.data?.user.id}:${session.data?.user.role}:${JSON.stringify(session.data?.features)}:${draft !== null}`}
      groups={active.qualityGroups ?? null}
      qualities={query.data.qualities.map((quality) => quality.name)}
      cutoff={active.cutoff}
      allowedQualities={active.allowed}
      disabled={!draft || effectsDisabled || save.isPending}
      onChange={(qualityGroups) =>
        setDraft((current) => (current ? { ...current, qualityGroups } : current))
      }
      onCutoffChange={(cutoff) =>
        setDraft((current) => (current ? { ...current, cutoff } : current))
      }
    />
  );
  const hasSearchImpact = draft !== null && searchRelevantDraft(profile ?? active, draft) !== null;
  const impactPreview = (
    <ProfileImpactPreview
      current={profile ?? active}
      proposed={active}
      formats={query.data.formats}
    />
  );
  const languageChoices = languageFormats(query.data.formats);
  const audioPreference = preferredAudioLanguage(active.formatScores, query.data.formats);
  const audioLanguageEditor = (
    <fieldset className="mb-4 min-w-0 rounded-control border border-rule p-3">
      <legend className="px-1 text-label uppercase tracking-label text-ink-3">{t("st022.title")}</legend>
      {languageChoices.length === 0 ? (
        <p className="text-meta text-ink-2">{t("st022.noFormats")}</p>
      ) : (
        <div className="flex flex-wrap items-end gap-3">
          <label className="text-meta">
            {t("st022.language")}
            <SelectInput
              className="mt-1 w-auto"
              disabled={!draft}
              value={audioPreference?.format.id ?? ""}
              onChange={(event) =>
                setDraft((current) =>
                  current
                    ? {
                        ...current,
                        formatScores: withAudioLanguage(
                          current.formatScores,
                          query.data.formats,
                          event.target.value || null,
                          audioPreference?.score ?? 100
                        ),
                      }
                    : current
                )
              }
            >
              <option value="">{t("st022.none")}</option>
              {languageChoices.map((format) => (
                <option key={format.id} value={format.id}>
                  {format.name}
                </option>
              ))}
            </SelectInput>
          </label>
          {audioPreference && (
            <label className="text-meta">
              {t("st022.score")}
              <TextInput
                className="mt-1 w-28"
                type="number"
                min="1"
                disabled={!draft}
                value={audioPreference.score}
                onChange={(event) => {
                  const score = Math.max(1, Math.round(Number(event.target.value) || 1));
                  setDraft((current) =>
                    current
                      ? { ...current, formatScores: { ...current.formatScores, [audioPreference.format.id]: score } }
                      : current
                  );
                }}
              />
            </label>
          )}
        </div>
      )}
      <p className="mt-2 text-meta text-ink-3">{t("st022.hint")}</p>
    </fieldset>
  );
  const customFormatEditor = (
    <div className="min-w-0">
      {mode === "profile" ? audioLanguageEditor : null}
      <h3 className="text-label uppercase tracking-label text-ink-3">
        {workspace ? t("settings.profiles.customFormats") : t("policyExperience.customFormatScores")}
      </h3>
      {query.data.formats.map((format) => (
        <label
          key={format.id}
          className="mt-2 grid min-w-0 grid-cols-[minmax(0,1fr)_7rem] items-center gap-2 text-meta"
        >
          <span className="min-w-0 break-words">{format.name}</span>
          <TextInput
            disabled={!draft}
            className="min-w-0"
            type="text"
            inputMode="text"
            autoComplete="off"
            aria-invalid={invalidScoreFields(scoreText).includes(format.id) || undefined}
            value={scoreFieldText(scoreText, format.id, active.formatScores[format.id])}
            onChange={(event) => {
              const text = event.target.value;
              setScoreText((current) => ({ ...current, [format.id]: text }));
              const score = typedScore(text);
              if (score === null) return;
              setDraft((current) =>
                current
                  ? {
                      ...current,
                      formatScores: {
                        ...current.formatScores,
                        [format.id]: score,
                      },
                    }
                  : current
              );
            }}
          />
        </label>
      ))}
      {scoreError && (
        <p role="alert" className="mt-2 text-meta text-danger">{t("policyExperience.scoreInvalid")}</p>
      )}
      {!workspace ? impactPreview : null}
    </div>
  );
  return (
    <section>
      {lifecycle}
      {effectsDisabled && <p className="mb-3 text-meta text-warning">{disabledReason}</p>}
      {workspace && (
        <section aria-labelledby="saved-quality-profiles" className="mb-5">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h2 id="saved-quality-profiles" className="text-ui font-medium">
              {t("settings.profiles.overview")}
            </h2>
          </div>
          <div className="grid min-w-0 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {visibleProfiles?.map((item) => (
              <ProfileOverviewCard
                key={item.id}
                profile={item}
                formats={query.data.formats}
                qualities={query.data.qualities}
                selected={item.id === active.id}
                disabled={!!draft || save.isPending || lifecycleBusy}
                showRestrictionRules={workspace}
                usage={usage.data?.[item.id]}
                onOpen={() => setSelected(item.id)}
              />
            ))}
          </div>
        </section>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <SelectInput
          className="w-56"
          aria-label={t("policyExperience.qualityProfile")}
          value={active.archivedAt ? "" : active.id}
          disabled={save.isPending || lifecycleBusy || !!draft}
          onChange={(event) => {
            setSelected(event.target.value);
            setDraft(null);
          }}
        >
          {active.archivedAt && (
            <option value="" disabled>{t("archiveGroup.chooseActive")}</option>
          )}
          {visibleProfiles?.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
              {item.archivedAt ? t("policyExperience.archived") : ""}
            </option>
          ))}
        </SelectInput>
        <Button
          disabled={save.isPending || lifecycleBusy || !!draft}
          onClick={() => setDraft(structuredClone(profile!))}
        >{t("policyExperience.edit", { value: mode === "definitions" ? t("policyExperience.definitions") : t("policyExperience.profile") })}
        </Button>
        {observe.data?.observe ? (
          <span className="text-meta text-warning">{t("policyExperience.shadowObserveSaveDisabled")}</span>
        ) : null}
      </div>
      {active.archivedAt && (
        <p className="mt-2 text-meta text-warning">{t("policyExperience.archivedProfileExistingAssignmentsStill")}</p>
      )}
      <label className="mt-3 block text-meta">{t("policyExperience.profileName")}<TextInput
          aria-label={t("policyExperience.profileName")}
          value={active.name}
          maxLength={120}
          disabled={!draft || save.isPending}
          onChange={(event) =>
            setDraft((current) => (current ? { ...current, name: event.target.value } : current))
          }
        />
      </label>
      <fieldset disabled={save.isPending}>
        {active.comicPolicyInvalid && <p role="alert" className="mt-3 text-meta text-warning">{t("comicArchiveProfile.invalid")}</p>}
        {comicPolicy.success && <p className="mt-3 text-meta text-ink-3">{t("comicArchiveProfile.currentFormats", { formats: comicPolicy.data.allowedFormats.map(format => format.toUpperCase()).join(", ") })}</p>}
        <AudiobookPolicyEditor
          value={active.audioPolicy ?? null}
          invalid={active.audioPolicyInvalid === true}
          disabled={!draft || effectsDisabled || save.isPending}
          onChange={(audioPolicy) =>
            setDraft((current) =>
              current ? { ...current, audioPolicy, audioPolicyInvalid: false } : current
            )
          }
        />
        {audioError && (
          <p role="alert" className="mt-2 text-danger">{t("policyExperience.audioByteBoundsOrCodec")}</p>
        )}
        {mode === "definitions" ? (
          <div className="mt-4 overflow-x-auto">
            <p className="mb-3 text-meta text-ink-2">{t("policyExperience.gibLimitsApplyToThe")}</p>
            <div className="mb-3 flex flex-wrap items-center gap-2 text-meta text-ink-2">
              <label htmlFor="st032-runtime">{t("st032.runtimeLabel")}</label>
              <SelectInput
                id="st032-runtime"
                className="w-auto"
                value={String(typicalRuntime)}
                onChange={(event) => setTypicalRuntime(Number(event.target.value))}
              >
                {TYPICAL_RUNTIMES.map((minutes) => (
                  <option key={minutes} value={minutes}>
                    {t("st032.runtimeMinutes", { minutes })}
                  </option>
                ))}
              </SelectInput>
              <span className="text-ink-3">{t("st032.runtimeHint")}</span>
            </div>
            <div className="mb-3 flex flex-wrap items-center gap-2 text-meta">
              <Button type="button" variant="ghost" aria-pressed={showSizes} onClick={() => setShowSizes((value) => !value)}>
                {showSizes ? t("st033.hide") : t("st033.show")}
              </Button>
              <span className="text-ink-3">{t("st033.hint")}</span>
              {qualitySizes.isError && <span role="alert" className="text-danger">{qualitySizes.error.message}</span>}
            </div>
            <table className="w-full min-w-[720px] text-left text-meta">
              <thead className="border-b border-rule text-label uppercase tracking-label text-ink-3">
                <tr>
                  <th className="p-2">{t("policyExperience.orderQuality")}</th>
                  <th>{t("policyExperience.source")}</th>
                  <th>{t("policyExperience.resolution")}</th>
                  <th>{t("policyExperience.unit")}</th>
                  <th>{t("policyExperience.minimum")}</th>
                  <th>{t("policyExperience.preferredRateOnly")}</th>
                  <th>{t("policyExperience.maximum")}</th>
                </tr>
              </thead>
              <tbody>
                {query.data?.qualities.map((quality) => {
                  const limit = active.sizeLimits[quality.name] ?? {};
                  const unitNow = limit.unit ?? "GiB";
                  const [minNow, , maxNow] = sizeValues(limit);
                  const savedLimit = profile?.sizeLimits[quality.name] ?? {};
                  const [savedMin, , savedMax] = sizeValues(savedLimit);
                  return (
                    <Fragment key={quality.name}>
                    <tr className={showSizes ? "" : "border-b border-rule"}>
                      <td className="p-2">
                        {quality.order + 1}. {quality.name}
                      </td>
                      <td>{statusLabel(quality.source)}</td>
                      <td>{quality.resolution ? `${quality.resolution}p` : "—"}</td>
                      <td className="p-1">
                        <SelectInput
                          aria-label={t("policyExperience.sizeUnit", { name: quality.name })}
                          value={limit.unit ?? "GiB"}
                          disabled={!draft}
                          onChange={(event) => {
                            const unit = event.target.value as "GiB" | "MiB/min";
                            setDraft((current) =>
                              current
                                ? {
                                    ...current,
                                    sizeLimits: { ...current.sizeLimits, [quality.name]: { unit } },
                                  }
                                : current
                            );
                          }}
                        >
                          <option value="GiB">{t("policyExperience.gibFile")}</option>
                          <option value="MiB/min">{t("policyExperience.mibMinute")}</option>
                        </SelectInput>
                      </td>
                      {(limit.unit === "MiB/min"
                        ? (["min", "preferred", "max"] as const)
                        : (["minGb", "prefGb", "maxGb"] as const)
                      ).map((field, index) => {
                        const unit = limit.unit ?? "GiB";
                        const value = sizeValues(limit)[index];
                        const converted = convertSizeLimit(value, unit, typicalRuntime);
                        const otherUnit = convertedUnit(unit);
                        const fieldLabel = t(
                          index === 0 ? "st032.field.min" : index === 1 ? "st032.field.preferred" : "st032.field.max",
                          { name: quality.name }
                        );
                        return (
                          <td key={field} className="p-1 align-top">
                            <TextInput
                              disabled={!draft}
                              className="w-28 py-1.5"
                              type="number"
                              min="0"
                              step="0.1"
                              aria-label={`${quality.name} ${field}`}
                              value={value ?? ""}
                              onChange={(event) =>
                                updateLimit(quality.name, field, event.target.value)
                              }
                            />
                            {/* ST032: drag instead of typing; the number field stays the exact value */}
                            <TextInput
                              type="range"
                              disabled={!draft}
                              className="mt-1 w-28 border-0 bg-transparent px-0 accent-info"
                              min="0"
                              max={SIZE_SLIDER_BOUNDS[unit].max}
                              step={SIZE_SLIDER_BOUNDS[unit].step}
                              aria-label={t("st032.sliderLabel", { field: fieldLabel })}
                              aria-valuetext={
                                value == null
                                  ? t("st032.noLimit")
                                  : t(unit === "GiB" ? "st032.valueGib" : "st032.valueMib", { value })
                              }
                              value={sliderValue(value, unit)}
                              onChange={(event) =>
                                updateLimit(quality.name, field, event.target.value)
                              }
                            />
                            <p className="mt-0.5 text-meta tabular-nums text-ink-3">
                              {converted === null
                                ? t("st032.noLimit")
                                : t(otherUnit === "GiB" ? "st032.convertedGib" : "st032.convertedMib", {
                                    value: roundConverted(converted, otherUnit),
                                    minutes: typicalRuntime,
                                  })}
                            </p>
                          </td>
                        );
                      })}
                    </tr>
                    {showSizes && qualitySizes.data && (
                      <tr className="border-b border-rule">
                        <td colSpan={7} className="px-2 pb-2">
                          <QualitySizeHistogram
                            quality={quality.name}
                            summary={qualitySizes.data.qualities[quality.name]}
                            unit={unitNow}
                            min={minNow}
                            max={maxNow}
                          />
                          <QualitySizeWarning
                            quality={quality.name}
                            summary={qualitySizes.data.qualities[quality.name]}
                            unit={unitNow}
                            saved={{ unit: savedLimit.unit ?? "GiB", min: savedMin ?? null, max: savedMax ?? null }}
                            next={{ min: minNow ?? null, max: maxNow ?? null }}
                          />
                        </td>
                      </tr>
                    )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
            {rangeError ? (
              <p className="mt-2 text-danger">{t("policyExperience.eachRowMustSatisfyMin")}</p>
            ) : null}
          </div>
        ) : (
          <div className={workspace ? "mt-4 space-y-4" : "mt-4 grid gap-5 lg:grid-cols-2"}>
            <div>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="text-meta">
                  {workspace ? t("settings.profiles.stopLabel") : t("policyExperience.cutoff")}
                  <SelectInput
                    disabled={!draft}
                    className="mt-1"
                    aria-label={workspace ? t("settings.profiles.stopLabel") : t("policyExperience.cutoff")}
                    value={active.cutoff}
                    onChange={(event) =>
                      setDraft((current) =>
                        current ? { ...current, cutoff: event.target.value } : current
                      )
                    }
                  >
                    {active.allowed.map((quality) => (
                      <option key={quality}>{quality}</option>
                    ))}
                  </SelectInput>
                </label>
                <label className="text-meta">
                  {workspace ? t("settings.profiles.minimumScore") : t("policyExperience.minimumCfScore")}
                  <TextInput
                    disabled={!draft}
                    className="mt-1"
                    type="number"
                    value={active.minFormatScore}
                    onChange={(event) =>
                      setDraft((current) =>
                        current
                          ? { ...current, minFormatScore: Number(event.target.value) }
                          : current
                      )
                    }
                  />
                </label>
                {!workspace ? (
                  <label className="text-meta">{t("policyExperience.upgradeScoreCutoff")}<TextInput
                      disabled={!draft}
                      className="mt-1"
                      type="number"
                      placeholder={t("policyExperience.none")}
                      value={active.cutoffFormatScore ?? ""}
                      onChange={(event) =>
                        setDraft((current) =>
                          current
                            ? {
                                ...current,
                                cutoffFormatScore:
                                  event.target.value === "" ? null : Number(event.target.value),
                              }
                            : current
                        )
                      }
                    />
                  </label>
                ) : null}
                <Toggle
                  id="profile-upgrades"
                  label={workspace ? t("settings.profiles.allowUpgrades") : t("policyExperience.allowUpgrades")}
                  checked={active.upgradesAllowed}
                  disabled={!draft}
                  onChange={(checked) =>
                    setDraft((current) =>
                      current ? { ...current, upgradesAllowed: checked } : current
                    )
                  }
                />
              </div>
              {workspace ? (
                <p className="mt-2 text-meta leading-relaxed text-ink-3">
                  {t("settings.profiles.stopHelp")}
                </p>
              ) : null}
              {query.data?.qualities.some((quality) => quality.name === active.cutoff) ? (
                <FastFirstExplanation
                  allowed={active.allowed}
                  cutoff={active.cutoff}
                  upgradesAllowed={active.upgradesAllowed}
                  qualities={query.data.qualities}
                  onSetUp={
                    draft
                      ? () =>
                          setDraft((current) =>
                            current ? (fastFirstDraft(current, query.data?.qualities ?? []) ?? current) : current
                          )
                      : undefined
                  }
                />
              ) : null}
              {workspace ? (
                <div className="mt-3 rounded-control border border-rule bg-interactive p-3">
                  <h3 className="text-meta font-medium">
                    {t("settings.profiles.preferredHeading")}
                  </h3>
                  <p className="mt-1 text-meta text-ink-2">
                    {preferredTargets.length
                      ? preferredTargets.join(" or ")
                      : t("settings.profiles.noPreferred")}
                  </p>
                </div>
              ) : (
                qualityGroupsEditor
              )}
              <h3 className="mt-4 text-label uppercase tracking-label text-ink-3">
                {workspace ? t("settings.profiles.allowedHeading") : t("policyExperience.allowedQualities")}
              </h3>
              <div className="mt-2 space-y-1">
                {query.data?.qualities.map((quality) => {
                  const index = active.allowed.indexOf(quality.name);
                  return (
                    <Fragment key={quality.name}>
                    <div
                      className="flex items-center gap-2 rounded-control border border-rule px-2 py-1"
                    >
                      <input
                        type="checkbox"
                        aria-label={t("policyExperience.allow", { name: quality.name })}
                        disabled={!draft}
                        checked={index >= 0}
                        onChange={(event) =>
                          setDraft((current) =>
                            current
                              ? {
                                  ...current,
                                  allowed: event.target.checked
                                    ? [...current.allowed, quality.name]
                                    : current.allowed.filter((item) => item !== quality.name),
                                  cutoff:
                                    !event.target.checked && current.cutoff === quality.name
                                      ? (current.allowed.find((item) => item !== quality.name) ??
                                        current.cutoff)
                                      : current.cutoff,
                                }
                              : current
                          )
                        }
                      />
                      <span className="flex-1 text-meta">{quality.name}</span>
                    </div>
                    {/* ST020: the cutoff as a line in the ladder: past this quality, upgrading stops */}
                    {index >= 0 && quality.name === active.cutoff && (
                      <p className="flex items-center gap-2 py-0.5 text-meta font-medium text-accent">
                        <span aria-hidden="true" className="h-0.5 flex-1 rounded-control bg-accent" />
                        {t("profileLadder.cutoffLine")}
                        <span aria-hidden="true" className="h-0.5 flex-1 rounded-control bg-accent" />
                      </p>
                    )}
                    </Fragment>
                  );
                })}
              </div>
            </div>
            {!workspace ? customFormatEditor : null}
          </div>
        )}
        {workspace ? impactPreview : null}
        {workspace ? (
          <details className="mt-4 rounded-control border border-rule p-3">
            <summary className="min-h-11 cursor-pointer py-2 text-meta font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-info">
              {t("settings.profiles.advanced")}
            </summary>
            <div className="grid min-w-0 gap-5 pt-3 lg:grid-cols-2">
              <section className="min-w-0">
                <h3 className="mb-2 text-label uppercase tracking-label text-ink-3">
                  {t("settings.profiles.qualityGroups")}
                </h3>
                {qualityGroupsEditor}
              </section>
              <section className="min-w-0">
                <label className="block max-w-xs text-meta">
                  {workspace ? t("settings.profiles.upgradeScoreCutoff") : t("policyExperience.upgradeScoreCutoff")}
                  <TextInput
                    disabled={!draft}
                    className="mt-1"
                    type="number"
                    placeholder={t("policyExperience.none")}
                    value={active.cutoffFormatScore ?? ""}
                    onChange={(event) =>
                      setDraft((current) =>
                        current
                          ? {
                              ...current,
                              cutoffFormatScore:
                                event.target.value === "" ? null : Number(event.target.value),
                            }
                          : current
                      )
                    }
                  />
                </label>
                {customFormatEditor}
              </section>
            </div>
          </details>
        ) : null}
        {draft ? (
          <div className="mt-4 grid min-w-0 gap-3 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-end">
            {review.dialog}
            <ProfileSearchImpact profileId={draft.id} expectedUpdatedAt={draft.updatedAt} current={profile ?? active} proposed={draft} summaryHost={impactSummaryHost} />
          <DirtyFormActions dirty={!!profile && diffProfileSemantics(profile, draft).length > 0} revision={JSON.stringify(draft)} busy={save.isPending} label={t(mode === "definitions" ? "policyExperience.qualityDefinitions" : "settings.profiles.title")} className="flex flex-wrap gap-2">
            <span id={impactSummaryId} ref={setImpactSummaryHost} hidden={!hasSearchImpact} aria-live="off" className="min-w-0 basis-full break-words text-meta text-ink-2" />
            <Button disabled={save.isPending} onClick={() => setDraft(null)}>{t("policyExperience.discard")}</Button>
            <Button
              variant="primary"
              disabled={
                effectsDisabled ||
                !draft.name.trim() ||
                rangeError ||
                audioError ||
                !draft.allowed.length ||
                !draft.allowed.includes(draft.cutoff) ||
                scoreError ||
                save.isPending
              }
              title={effectsDisabled ? disabledReason : undefined}
              aria-describedby={hasSearchImpact ? impactSummaryId : undefined}
              onClick={() => review.requestReview()}
            >{t("policyExperience.saveProfile")}</Button>
            {isAdmin && observe.data?.observe === true && (
              <Button
                disabled={!draft.name.trim() || rangeError || audioError || scoreError || saveAsDraft.isPending}
                onClick={() => saveAsDraft.mutate(draft)}
              >{t("configDrafts.saveAsDraft")}</Button>
            )}
            {saveAsDraft.isError && <p role="alert" className="basis-full text-ui text-danger">{saveAsDraft.error instanceof Error ? saveAsDraft.error.message : t("configDrafts.saveFailed")}</p>}
          </DirtyFormActions>
          </div>
        ) : null}
      </fieldset>
      {workspace ? (
        <div className="mt-4">
          {draft || save.isPending || lifecycleBusy ? (
            <span aria-disabled="true" className="text-meta text-ink-3">
              {t("settings.profiles.qualityDefinitionsLink")}
            </span>
          ) : (
            <Link
              to="/studio"
              hash="quality-definitions"
              search={true}
              className="text-meta text-accent underline underline-offset-4"
            >
              {t("settings.profiles.qualityDefinitionsLink")}
            </Link>
          )}
        </div>
      ) : null}
      {/* ST015: which recent real release would win under the unsaved draft vs the saved profile */}
      {mode === "profile" && profile ? (
        <DraftReleasePreview
          key={profile.id}
          profileId={profile.id}
          draft={draft && draft.id === profile.id ? profileDraftFields(draft) : null}
        />
      ) : null}
      {save.isError ? (
        <p role="alert" className="mt-2 text-meta text-danger">
          {save.error.message}
        </p>
      ) : null}
    </section>
  );
}

type PolicyTab = "formats" | "definitions" | "profiles";

function hashForTab(tab: PolicyTab): string {
  return tab === "formats"
    ? "custom-formats"
    : tab === "definitions"
      ? "quality-definitions"
      : "profiles";
}

export function PolicyExperience() {
  const navigate = useNavigate();
  const hash = useRouterState({ select: (state) => state.location.hash });
  const requestedTab = policyTabFromHash(hash);
  const [lockedTab, setLockedTab] = useState<PolicyTab | null>(null);
  const tab = lockedTab ?? requestedTab;
  const reportProfileDraft = useCallback(
    (hasDraft: boolean) => setLockedTab(hasDraft ? "profiles" : null),
    []
  );
  const reportDefinitionDraft = useCallback(
    (hasDraft: boolean) => setLockedTab(hasDraft ? "definitions" : null),
    []
  );
  return (
    <section className="mt-10">
      {/* Stable deep-link targets: the selected editor changes with the hash, while all three
          Settings destinations remain present in the DOM for native anchor navigation. */}
      <span id="custom-formats" className="block scroll-mt-6" aria-hidden="true" />
      <span id="quality-definitions" className="block scroll-mt-6" aria-hidden="true" />
      <span id="profiles" className="block scroll-mt-6" aria-hidden="true" />
      <div className="flex flex-wrap border-b border-rule">
        {(["formats", "definitions", "profiles"] as const).map((value) => (
          <button
            key={value}
            type="button"
            disabled={lockedTab !== null && value !== tab}
            onClick={() => {
              void navigate({ hash: hashForTab(value), search: true });
            }}
            className={`px-4 py-2 text-meta disabled:cursor-not-allowed disabled:opacity-50 ${tab === value ? "border-b-2 border-accent text-ink" : "text-ink-3"}`}
          >
            {value === "formats"
              ? t("policyExperience.customFormats")
              : value === "definitions"
                ? t("policyExperience.qualityDefinitions")
                : t("policyExperience.qualityProfiles")}
          </button>
        ))}
      </div>
      {lockedTab !== null ? (
        <p role="status" className="mt-2 text-meta text-ink-3">
          {t("settings.profiles.draftTabHint")}
        </p>
      ) : null}
      <div className="pt-5">
        {tab === "formats" ? (
          <CustomFormatEditor />
        ) : (
          <ProfileEditor
            mode={tab === "definitions" ? "definitions" : "profile"}
            onDraftChange={tab === "definitions" ? reportDefinitionDraft : reportProfileDraft}
          />
        )}
      </div>
      <Link
        to="/release-lab"
        className="mt-5 inline-flex rounded-panel border border-rule-strong px-3 py-2 text-meta hover:bg-interactive"
      >{t("policyExperience.openReleaseLab")}</Link>
      <Link
        to="/policy"
        className="ml-2 mt-5 inline-flex rounded-panel border border-rule-strong px-3 py-2 text-meta hover:bg-interactive"
      >{t("policyExperience.inspectEffectiveInheritanceProvenance")}</Link>
    </section>
  );
}

/** The PUT /policy/profiles/:id body; shared by save and by the ST004 draft so both stay identical. */
function profilePutBody(value: ProfileDto): Record<string, unknown> {
  return {
    expectedUpdatedAt: value.updatedAt,
    name: value.name,
    allowed: value.allowed,
    qualityGroups: value.qualityGroups,
    cutoff: value.cutoff,
    upgradesAllowed: value.upgradesAllowed,
    minFormatScore: value.minFormatScore,
    cutoffFormatScore: value.cutoffFormatScore,
    formatScores: value.formatScores,
    sizeLimits: value.sizeLimits,
    ...(!value.audioPolicyInvalid && value.audioPolicy !== undefined ? { audioPolicy: value.audioPolicy } : {}),
  };
}

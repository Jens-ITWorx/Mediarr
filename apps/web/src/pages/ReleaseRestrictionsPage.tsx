import { useEffect, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useRouterState } from "@tanstack/react-router";
import {
  RELEASE_RESTRICTION_LIMIT,
  type ReleaseRestrictionDto,
  type ReleaseRestrictionListResponse,
  type ReleaseRestrictionMode,
  type ReleaseRestrictionScope,
  type ReleaseRestrictionSpec,
  type ReleaseRestrictionEvaluation,
} from "@mediarr/contracts";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { useConfigurationNavigationGuard } from "../lib/configuration-navigation.js";
import {
  insertPhrases,
  newReleaseRestrictionDraft,
  parseReleaseRestrictionProfileFilter,
  presetReleaseRestrictionDraft,
  RESTRICTION_PRESETS,
  splitPhraseList,
  validateReleaseRestrictionDraft,
  type ReleaseRestrictionDraft,
  type RestrictionDraftScopeType,
  type RestrictionPresetId,
} from "../lib/release-restrictions.js";
import { t, type MessageKey } from "../i18n/messages.js";
import {
  ActionMenu,
  ActionMenuSection,
  Button,
  PageHeader,
  SectionLabel,
  StateChip,
} from "../components/ui/index.js";
import { useObserveMode, useRuntimeMode } from "../lib/observe-mode.js";
import { parseRestrictionTagOptions, selectedRestrictionTag, type RestrictionTagOptions } from "../lib/restriction-tag-options.js";
import { ReleaseRestrictionTagPicker } from "../components/ReleaseRestrictionTagPicker.js";
import { DirtyFormActions } from "../components/DirtyFormActions.js";
import { Tooltip } from "../components/ui/Tooltip.js";
import { RestrictionRecentRejections } from "../components/RestrictionRecentRejections.js";
import { findRestrictionConflicts } from "../lib/restriction-conflicts.js";

interface RestrictionListPage extends ReleaseRestrictionListResponse {
  total: number;
  nextOffset: number | null;
}

interface RestrictionProfilesResponse {
  profiles: { id: string; name: string; archivedAt: string | null }[];
}

type RestrictionScopesResponse = RestrictionTagOptions;

interface RestrictionTestResponse {
  evaluation: ReleaseRestrictionEvaluation;
  disabled: boolean;
}

interface EditorDraft {
  value: ReleaseRestrictionDraft;
  ruleId: string | null;
  expectedVersion: number | null;
  recovery: boolean;
}

interface TestViewState {
  sequence: number;
  status: "pending" | "success" | "error";
  result?: RestrictionTestResponse;
  error?: string;
  title: string;
}

type ConflictKind = "save" | "delete";

const DOMAIN_KEYS: Readonly<
  Record<Extract<ReleaseRestrictionScope, { type: "domain" }>["id"], MessageKey>
> = {
  movie: "restrictions.scope.movie",
  series: "restrictions.scope.series",
  anime: "restrictions.scope.anime",
  book: "restrictions.scope.book",
  audiobook: "calendar.domain.audiobook",
  comic: "restrictions.scope.comic",
  music: "restrictions.scope.music",
} as const;

const MODE_KEYS: Readonly<Record<ReleaseRestrictionMode, MessageKey>> = {
  reject: "restrictions.mode.reject",
  require: "restrictions.mode.require",
  prefer: "restrictions.mode.prefer",
};

const PRESET_KEYS: Readonly<Record<RestrictionPresetId, { name: MessageKey; hint: MessageKey }>> = {
  camTs: { name: "restrictionPresets.camTs", hint: "restrictionPresets.camTsHint" },
  upscaled: { name: "restrictionPresets.upscaled", hint: "restrictionPresets.upscaledHint" },
  hardcodedSubs: {
    name: "restrictionPresets.hardcodedSubs",
    hint: "restrictionPresets.hardcodedSubsHint",
  },
};

function scopeFromRule(rule: ReleaseRestrictionDto): ReleaseRestrictionScope | null {
  return rule.scope ?? rule.spec?.scope ?? null;
}

function modeLabel(mode: ReleaseRestrictionMode | null | undefined): string {
  return mode ? t(MODE_KEYS[mode]) : "—";
}

function scopeLabel(
  scope: ReleaseRestrictionScope | null,
  profiles: RestrictionProfilesResponse["profiles"] | undefined,
  tags: RestrictionScopesResponse["tags"] | undefined
): string {
  if (!scope) return t("restrictions.scope.unavailable");
  switch (scope.type) {
    case "global":
      return t("restrictions.scope.globalSummary");
    case "profile": {
      const profile = profiles?.find((item) => item.id === scope.id);
      return profile
        ? t("restrictions.scope.profileSummary", { name: profile.name })
        : t("restrictions.scope.profileIdSummary", { id: scope.id });
    }
    case "domain":
      return t("restrictions.scope.domainSummary", {
        domain: t(DOMAIN_KEYS[scope.id]),
      });
    case "tag": {
      const tag = tags?.find((item) => String(item.id) === scope.id);
      return tag
        ? tag.label
        : t("restrictionTags.unavailableLabel");
    }
    case "entity":
      return t("restrictions.scope.entitySummary", { id: scope.id });
    case "representation":
      return t("restrictions.scope.representationSummary", { id: scope.id });
  }
}

function draftFromRule(rule: ReleaseRestrictionDto): EditorDraft {
  if (rule.spec) {
    return {
      ruleId: rule.id,
      expectedVersion: rule.version,
      recovery: false,
      value: {
        name: rule.spec.name,
        enabled: rule.spec.enabled,
        mode: rule.spec.mode,
        scopeType: rule.spec.scope.type,
        scopeId: rule.spec.scope.id ?? "",
        alternatives: rule.spec.alternatives.map((alternative) => ({
          type: alternative.type,
          value: alternative.value,
          flags: alternative.type === "regex" ? alternative.flags : "",
        })),
        preferenceScore: rule.spec.preferenceScore,
      },
    };
  }

  const savedScope = scopeFromRule(rule);
  const recoveredName = rule.name
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, 120);
  return {
    ruleId: rule.id,
    expectedVersion: rule.version,
    recovery: true,
    value: {
      name: recoveredName || "Recovered rule",
      enabled: false,
      mode: "reject",
      scopeType: savedScope?.type ?? "",
      scopeId: savedScope?.id ?? "",
      alternatives: [{ type: "phrase", value: "", flags: "" }],
      preferenceScore: 0,
    },
  };
}

function restrictionState(rule: ReleaseRestrictionDto): "valid" | "missing" | "invalid" {
  if (rule.bindingStatus === "missing") return "missing";
  if (rule.bindingStatus === "invalid") return "invalid";
  if (!rule.spec) return "invalid";
  return "valid";
}

function requestErrorMessage(error: unknown): string {
  if (error instanceof ApiRequestError) return error.message.slice(0, 300);
  if (error instanceof Error) return error.message.slice(0, 300);
  return String(error).slice(0, 300);
}

function isConflict(error: unknown): boolean {
  return (
    error instanceof ApiRequestError && (error.status === 409 || error.apiError.code === "CONFLICT")
  );
}

function draftScopeLabel(
  draft: ReleaseRestrictionDraft,
  profiles: RestrictionProfilesResponse["profiles"] | undefined,
  tags: RestrictionScopesResponse["tags"] | undefined
): string {
  if (!draft.scopeType) return t("restrictions.scope.unavailable");
  if (draft.scopeType === "global") return t("restrictions.scope.globalSummary");
  const scope = {
    type: draft.scopeType,
    id: draft.scopeId,
  } as ReleaseRestrictionScope;
  return scopeLabel(scope, profiles, tags);
}

function alternativesForRule(spec: ReleaseRestrictionSpec | null): string[] {
  if (!spec) return [];
  return spec.alternatives.map((alternative) =>
    alternative.type === "phrase"
      ? `“${alternative.value}”`
      : `/${alternative.value}/${alternative.flags}`
  );
}

function RuleCard({
  rule,
  selected,
  disabled,
  scope,
  mode,
  onSelect,
}: {
  rule: ReleaseRestrictionDto;
  selected: boolean;
  disabled: boolean;
  scope: string;
  mode: string;
  onSelect: () => void;
}) {
  return (
    <article
      className={`min-w-0 rounded-control border ${selected ? "border-accent bg-interactive" : "border-rule bg-raised"}`}
    >
      <button
        type="button"
        className="block w-full min-w-0 p-3 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
        aria-pressed={selected}
        disabled={disabled}
        onClick={onSelect}
      >
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere] text-ui font-medium">
            {rule.name}
          </span>
          <StateChip tone={rule.enabled ? "success" : "neutral"}>
            {rule.enabled
              ? t("restrictions.editor.statusEnabled")
              : t("restrictions.editor.statusDisabled")}
          </StateChip>
          {!rule.spec ? (
            <StateChip tone="danger">{t("restrictions.editor.statusInvalid")}</StateChip>
          ) : null}
          {rule.bindingStatus === "missing" ? (
            <StateChip tone="danger">{t("restrictions.editor.statusMissing")}</StateChip>
          ) : null}
          {rule.bindingStatus === "invalid" ? (
            <StateChip tone="danger">{t("restrictions.editor.statusInvalidBinding")}</StateChip>
          ) : null}
        </span>
        <span className="mt-2 block break-words text-meta text-ink-2">{mode}</span>
        <span className="mt-1 block break-all text-meta text-ink-3">{scope}</span>
        <span className="mt-1 block text-meta text-ink-3">
          {t("restrictions.editor.version", { version: rule.version })}
        </span>
      </button>
    </article>
  );
}

export function ReleaseRestrictionsPage() {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (session.isError) return <div role="alert"><p>{session.error.message}</p><Button onClick={() => void session.refetch()}>{t("restrictionTags.retry")}</Button></div>;
  if (!scope || !session.data?.user.role) return <p role="status">{t("restrictionTags.loading")}</p>;
  return <ScopedReleaseRestrictionsPage key={JSON.stringify([...scope, session.data.user.role])} scope={scope} role={session.data.user.role} />;
}

function ScopedReleaseRestrictionsPage({ scope, role }: { scope: readonly [string, boolean]; role: string }) {
  const queryClient = useQueryClient();
  const session = useSession();
  const currentScope = () => isCurrentMixedReadScope(queryClient, scope) && queryClient.getQueryData<{ user: { role: string } }>(["session"])?.user.role === role;
  const search = useRouterState({ select: (state) => state.location.search });
  const profileContext = parseReleaseRestrictionProfileFilter(search);
  const profileId = profileContext.profileId;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editorDraft, setEditorDraft] = useState<EditorDraft | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  // ST037: terms a paste could not add, said out loud instead of silently lost
  const [phraseNotice, setPhraseNotice] = useState<string | null>(null);
  const [deleteReview, setDeleteReview] = useState(false);
  const [conflict, setConflict] = useState<{ kind: ConflictKind; missing?: boolean } | null>(null);
  const [testTitle, setTestTitle] = useState("");
  const [testState, setTestState] = useState<TestViewState | null>(null);
  const testSequence = useRef(0);

  const rulesQuery = useInfiniteQuery({
    queryKey: ["release-restrictions"],
    queryFn: ({ pageParam }) =>
      api<RestrictionListPage>(`/policy/release-restrictions?offset=${pageParam}`),
    initialPageParam: 0,
    getNextPageParam: (lastPage) => lastPage.nextOffset ?? undefined,
  });
  const observe = useObserveMode();
  const mode = useRuntimeMode();
  const profilesQuery = useQuery({
    queryKey: ["policy-profiles"],
    queryFn: () => api<RestrictionProfilesResponse>("/policy/profiles"),
    enabled: profileId !== null || advancedOpen,
    staleTime: 60_000,
  });
  const scopesQuery = useQuery({
    queryKey: ["release-restriction-scopes", ...scope, role],
    queryFn: async ({ signal }) => {
      if (!currentScope()) throw new Error(t("restrictionTags.scopeChanged"));
      const snapshot = parseRestrictionTagOptions(await api<unknown>("/policy/release-restrictions/scopes", { signal }));
      if (!currentScope()) throw new Error(t("restrictionTags.scopeChanged"));
      if (!snapshot) throw new Error(t("restrictionTags.invalid"));
      return snapshot;
    },
    enabled: advancedOpen || rulesQuery.data?.pages.some(page => page.rules.some(rule => scopeFromRule(rule)?.type === "tag")) === true,
    staleTime: 60_000,
    retry: false,
  });

  const rules = useMemo(
    () => rulesQuery.data?.pages.flatMap((page) => page.rules) ?? [],
    [rulesQuery.data]
  );
  const conflicts = useMemo(() => findRestrictionConflicts(rules), [rules]);
  const total = rulesQuery.data?.pages[0]?.total ?? 0;
  const limit = rulesQuery.data?.pages[0]?.limit ?? RELEASE_RESTRICTION_LIMIT;
  const hasOverflow = total > limit;
  const profiles = profilesQuery.data?.profiles;
  const scopes = scopesQuery.isSuccess && !scopesQuery.isFetching ? scopesQuery.data : undefined;
  const currentContextProfile = profileId
    ? profiles?.find((profile) => profile.id === profileId)
    : undefined;
  const visibleRules = profileId
    ? rules.filter((rule) => {
        const scope = scopeFromRule(rule);
        return scope?.type === "profile" && scope.id === profileId;
      })
    : rules;
  const selectedRule = rules.find((rule) => rule.id === selectedId) ?? null;
  const validation = editorDraft ? validateReleaseRestrictionDraft(editorDraft.value) : null;
  const validSpec = validation?.valid ? validation.spec : null;
  const isAdmin = session.data?.user.role === "admin";
  const runtimeMode = mode.isSuccess ? mode.data?.semantics?.mode : undefined;
  const writeDisabledReason = session.isPending
    ? t("restrictions.editor.writeDeniedCheckingUser")
    : session.isError
      ? t("restrictions.editor.writeDeniedUserError")
      : !isAdmin
        ? t("restrictions.editor.writeDeniedAdmin")
        : !observe.isSuccess
          ? t("restrictions.editor.writeDeniedMode")
          : observe.data.observe
            ? t("restrictions.editor.writeDeniedObserve")
            : !mode.isSuccess
              ? mode.isError
                ? t("restrictions.editor.writeDeniedRuntimeModeError")
                : t("restrictions.editor.writeDeniedRuntimeModeChecking")
              : runtimeMode !== "normal"
                ? runtimeMode
                  ? t("restrictions.editor.writeDeniedRuntimeModeActive", { mode: runtimeMode })
                  : t("restrictions.editor.writeDeniedRuntimeModeUnknown")
                : !rulesQuery.isSuccess
                  ? t("restrictions.editor.writeDeniedLoad")
                  : null;

  useEffect(() => {
    setSelectedId(null);
    setDeleteReview(false);
  }, [profileId]);

  const invalidateTest = () => {
    testSequence.current += 1;
    setTestState(null);
  };
  const updateDraft = (patch: Partial<ReleaseRestrictionDraft>) => {
    invalidateTest();
    setEditorDraft((current) =>
      current ? { ...current, value: { ...current.value, ...patch } } : current
    );
  };
  const updateAlternative = (
    index: number,
    patch: Partial<ReleaseRestrictionDraft["alternatives"][number]>
  ) => {
    if (!editorDraft) return;
    invalidateTest();
    setEditorDraft((current) => {
      if (!current) return current;
      const alternatives = current.value.alternatives.map((alternative, itemIndex) =>
        itemIndex === index ? { ...alternative, ...patch } : alternative
      );
      return { ...current, value: { ...current.value, alternatives } };
    });
  };

  const addPhrases = (index: number, phrases: string[], focusNext = false) => {
    if (!editorDraft) return;
    const result = insertPhrases(editorDraft.value.alternatives, index, phrases);
    invalidateTest();
    setEditorDraft((current) =>
      current ? { ...current, value: { ...current.value, alternatives: result.alternatives } } : current
    );
    setPhraseNotice(
      result.dropped > 0 ? t("restrictionPresets.phrasesDropped", { count: result.dropped }) : null
    );
    if (focusNext) {
      const empty = result.alternatives.findIndex(
        (alternative, itemIndex) => itemIndex >= index && alternative.value === ""
      );
      const next = empty >= 0 ? empty : result.alternatives.length - 1;
      requestAnimationFrame(() =>
        document
          .querySelector<HTMLInputElement>(`[data-restriction-alternative="${next}"]`)
          ?.focus()
      );
    }
  };

  const resetEditor = () => {
    invalidateTest();
    setEditorDraft(null);
    setDeleteReview(false);
    setConflict(null);
  };

  const createRule = useMutation({
    mutationFn: (spec: ReleaseRestrictionSpec) => {
      if (!currentScope()) throw new Error(t("restrictionTags.scopeChanged"));
      return api<{ rule: ReleaseRestrictionDto }>("/policy/release-restrictions", {
        method: "POST",
        body: JSON.stringify({ spec }),
      });
    },
    onSuccess: async ({ rule }) => {
      resetEditor();
      setSelectedId(rule.id);
      await queryClient.invalidateQueries({ queryKey: ["release-restrictions"] });
    },
  });
  const updateRule = useMutation({
    mutationFn: (input: { id: string; expectedVersion: number; spec: ReleaseRestrictionSpec }) => {
      if (!currentScope()) throw new Error(t("restrictionTags.scopeChanged"));
      return api<{ rule: ReleaseRestrictionDto }>(
        `/policy/release-restrictions/${encodeURIComponent(input.id)}`,
        {
          method: "PUT",
          body: JSON.stringify({ expectedVersion: input.expectedVersion, spec: input.spec }),
        }
      );
    },
    onSuccess: async ({ rule }) => {
      resetEditor();
      setSelectedId(rule.id);
      await queryClient.invalidateQueries({ queryKey: ["release-restrictions"] });
    },
    onError: (error) => {
      if (isConflict(error)) setConflict({ kind: "save" });
    },
  });
  const deleteRule = useMutation({
    mutationFn: (input: { id: string; expectedVersion: number }) => {
      if (!currentScope()) throw new Error(t("restrictionTags.scopeChanged"));
      return api<{ ok: true }>(`/policy/release-restrictions/${encodeURIComponent(input.id)}`, {
        method: "DELETE",
        body: JSON.stringify({ expectedVersion: input.expectedVersion }),
      });
    },
    onSuccess: async () => {
      setDeleteReview(false);
      setSelectedId(null);
      setConflict(null);
      await queryClient.invalidateQueries({ queryKey: ["release-restrictions"] });
    },
    onError: (error) => {
      if (isConflict(error)) setConflict({ kind: "delete" });
    },
  });
  const testRule = useMutation({
    mutationFn: async (input: {
      sequence: number;
      title: string;
      spec: ReleaseRestrictionSpec;
    }) => ({
      sequence: input.sequence,
      title: input.title,
      result: await api<RestrictionTestResponse>("/policy/release-restrictions/test", {
        method: "POST",
        body: JSON.stringify({ title: input.title, spec: input.spec }),
      }),
    }),
    onSuccess: ({ sequence, title, result }) => {
      if (sequence === testSequence.current) {
        setTestState({ sequence, title, status: "success", result });
      }
    },
    onError: (error, input) => {
      if (input.sequence === testSequence.current) {
        setTestState({
          sequence: input.sequence,
          title: input.title,
          status: "error",
          error: requestErrorMessage(error),
        });
      }
    },
  });

  const writesPending = createRule.isPending || updateRule.isPending || deleteRule.isPending;
  useConfigurationNavigationGuard(
    editorDraft !== null,
    writesPending,
    t("restrictions.editor.navigationConfirm")
  );
  const tagScopeReady = !editorDraft || editorDraft.value.scopeType !== "tag" || !!selectedRestrictionTag(scopes?.tags, editorDraft.value.scopeId);
  const canWrite =
    isAdmin &&
    currentScope() &&
    tagScopeReady &&
    session.isSuccess &&
    observe.isSuccess &&
    !observe.data.observe &&
    mode.isSuccess &&
    runtimeMode === "normal" &&
    rulesQuery.isSuccess &&
    !writesPending;
  const effectiveWriteDisabledReason =
    writeDisabledReason ?? (writesPending ? t("restrictions.editor.saving") : null);
  const selectionLocked = !!editorDraft || deleteReview || writesPending;
  const contextQueryPending = profileId !== null && profilesQuery.isPending;
  const addDraftDisabled =
    selectionLocked ||
    !rulesQuery.isSuccess ||
    (profileId !== null &&
      (!profilesQuery.isSuccess || contextQueryPending || !currentContextProfile));

  const beginNewDraft = (preset?: RestrictionPresetId) => {
    const existingProfile = profiles?.find((profile) => profile.id === profileId);
    const next = preset
      ? presetReleaseRestrictionDraft(
          preset,
          t(PRESET_KEYS[preset].name),
          existingProfile?.id ?? null
        )
      : newReleaseRestrictionDraft(existingProfile?.id ?? null);
    setPhraseNotice(null);
    invalidateTest();
    setSelectedId(null);
    setEditorDraft({ value: next, ruleId: null, expectedVersion: null, recovery: false });
    // a preset is a pattern set, so its patterns stay visible as such
    setAdvancedOpen(Boolean(preset));
    setDeleteReview(false);
    setConflict(null);
    setTestTitle("");
    createRule.reset();
    updateRule.reset();
    deleteRule.reset();
  };

  const beginEdit = (rule: ReleaseRestrictionDto) => {
    const next = draftFromRule(rule);
    invalidateTest();
    setSelectedId(rule.id);
    setEditorDraft(next);
    setAdvancedOpen(
      next.recovery ||
        (rule.spec?.alternatives.some((alternative) => alternative.type === "regex") ?? false) ||
        next.value.scopeType !== "global"
    );
    setDeleteReview(false);
    setConflict(null);
    setTestTitle("");
    createRule.reset();
    updateRule.reset();
    deleteRule.reset();
  };

  const changeScopeType = (scopeType: RestrictionDraftScopeType) => {
    updateDraft({ scopeType, scopeId: "" });
  };

  const changeMode = (mode: ReleaseRestrictionMode) => {
    updateDraft({
      mode,
      preferenceScore: mode === "prefer" ? editorDraft?.value.preferenceScore || 100 : 0,
    });
  };

  const saveDraft = () => {
    if (!currentScope() || !editorDraft || !validSpec || !canWrite || conflict) return;
    if (editorDraft.ruleId && editorDraft.expectedVersion !== null) {
      updateRule.mutate({
        id: editorDraft.ruleId,
        expectedVersion: editorDraft.expectedVersion,
        spec: validSpec,
      });
    } else if (!editorDraft.ruleId) {
      createRule.mutate(validSpec);
    }
  };

  const runTest = () => {
    if (!validSpec || !testTitle.trim()) return;
    const sequence = ++testSequence.current;
    const title = testTitle.trim();
    setTestState({ sequence, title, status: "pending" });
    testRule.mutate({ sequence, title, spec: validSpec });
  };

  const reloadConflict = async () => {
    const refresh = await rulesQuery.refetch();
    const wantedId = editorDraft?.ruleId ?? selectedId;
    const latest = refresh.data?.pages
      .flatMap((page) => page.rules)
      .find((rule) => rule.id === wantedId);
    if (!latest) {
      setConflict((current) => (current ? { ...current, missing: true } : null));
      return;
    }
    resetEditor();
    setSelectedId(latest.id);
    setDeleteReview(false);
  };

  const discardAfterConflict = () => {
    resetEditor();
    setSelectedId(null);
    void rulesQuery.refetch();
  };

  const selectedState = selectedRule ? restrictionState(selectedRule) : null;
  const ruleScope = selectedRule ? scopeFromRule(selectedRule) : null;
  const saveError = createRule.error ?? updateRule.error;
  const deleteError = deleteRule.error;
  const selectedScopeLabel = selectedRule ? scopeLabel(ruleScope, profiles, scopes?.tags) : "";
  const draftScopeSummary = editorDraft
    ? draftScopeLabel(editorDraft.value, profiles, scopes?.tags)
    : "";

  return (
    <div
      id="release-restrictions"
      className="mx-auto w-full max-w-7xl min-w-0 px-4 pb-10 pt-6 sm:px-6 lg:px-8"
    >
      <PageHeader
        eyebrow={t("settings.title")}
        title={t("restrictions.title")}
        subtitle={t("restrictions.subtitle")}
      />

      <section
        className="mt-5 rounded-control border border-rule bg-raised p-4"
        aria-label={t("restrictions.coverage")}
      >
        <p className="text-ui leading-relaxed text-ink-2">{t("restrictions.coverage")}</p>
        <p className="mt-1 text-meta leading-relaxed text-ink-3">{t("restrictions.soulseek")}</p>
      </section>

      {observe.data?.observe ? (
        <p
          className="mt-4 border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui text-ink"
          role="status"
        >
          {t("restrictions.editor.writeDeniedObserve")}
        </p>
      ) : observe.isError ? (
        <div
          className="mt-4 flex flex-wrap items-center gap-2 border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui text-ink"
          role="status"
        >
          <span>{t("restrictions.editor.writeDeniedMode")}</span>
          <Button variant="ghost" onClick={() => void observe.refetch()}>
            {t("restrictions.list.retry")}
          </Button>
        </div>
      ) : null}

      {mode.isSuccess && runtimeMode !== "normal" && runtimeMode ? (
        <p
          className="mt-4 border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui text-ink"
          role="status"
        >
          {t("restrictions.editor.writeDeniedRuntimeModeActive", { mode: runtimeMode })}
        </p>
      ) : mode.isSuccess && !runtimeMode ? (
        <p
          className="mt-4 border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui text-ink"
          role="status"
        >
          {t("restrictions.editor.writeDeniedRuntimeModeUnknown")}
        </p>
      ) : mode.isError ? (
        <div
          className="mt-4 flex min-w-0 flex-wrap items-center gap-2 border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui text-ink"
          role="status"
        >
          <span>{t("restrictions.editor.writeDeniedRuntimeModeError")}</span>
          <Button variant="ghost" onClick={() => void mode.refetch()}>
            {t("restrictions.list.retry")}
          </Button>
        </div>
      ) : !mode.isSuccess ? (
        <p
          className="mt-4 border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui text-ink"
          role="status"
        >
          {t("restrictions.editor.writeDeniedRuntimeModeChecking")}
        </p>
      ) : null}

      {session.isError ? (
        <div
          className="mt-4 flex min-w-0 flex-wrap items-center gap-2 border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui text-ink"
          role="alert"
        >
          <span>{t("restrictions.editor.writeDeniedUserError")}</span>
          <Button variant="ghost" onClick={() => void session.refetch()}>
            {t("restrictions.list.retry")}
          </Button>
        </div>
      ) : null}

      {profileContext.invalid ? (
        <p
          className="mt-4 border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui text-ink"
          role="status"
        >
          {t("restrictions.list.invalidContext")}
        </p>
      ) : profileId ? (
        <div
          className="mt-4 flex min-w-0 flex-wrap items-center gap-2 border-l-4 border-accent bg-interactive px-3 py-2 text-ui text-ink-2"
          role="status"
        >
          {profilesQuery.isSuccess && currentContextProfile ? (
            <span>
              {t("restrictions.list.profileContext", { name: currentContextProfile.name })}
            </span>
          ) : profilesQuery.isSuccess ? (
            <span>{t("restrictions.list.profileMissing")}</span>
          ) : profilesQuery.isError ? (
            <span>{requestErrorMessage(profilesQuery.error)}</span>
          ) : (
            <span>{t("restrictions.list.loading")}</span>
          )}
          <Link
            className="text-accent underline underline-offset-2"
            to="/settings/release-restrictions"
          >
            {t("restrictions.list.all")}
          </Link>
          {profilesQuery.isError ? (
            <Button variant="ghost" onClick={() => void profilesQuery.refetch()}>
              {t("restrictions.list.retry")}
            </Button>
          ) : null}
        </div>
      ) : null}

      <section className="mt-6 min-w-0" aria-label={t("restrictions.list.title")}>
        <SectionLabel
          trailing={
            rulesQuery.isSuccess ? t("restrictions.list.limit", { total, limit }) : undefined
          }
        >
          {t("restrictions.list.title")}
        </SectionLabel>

        {/* ST038: contradictions provable from the loaded rules alone */}
        {conflicts.length > 0 ? (
          <div
            className="mb-3 rounded-control border border-warning/50 bg-warning/10 p-3"
            role="region"
            aria-label={t("st038.title")}
          >
            <p className="text-ui font-semibold text-ink">{t("st038.title")}</p>
            <ul className="mt-1 list-disc space-y-1 pl-5 text-meta text-ink-2">
              {conflicts.map((conflict, index) => (
                <li key={index}>
                  {conflict.kind === "requireAndReject"
                    ? t("st038.requireAndReject", { phrase: conflict.phrase, require: conflict.requireRule, reject: conflict.rejectRule })
                    : t("st038.rejectsEverything", { rule: conflict.rule, pattern: conflict.pattern })}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {rulesQuery.isPending ? (
          <p className="py-5 text-sm text-ink-3" role="status">
            {t("restrictions.list.loading")}
          </p>
        ) : rulesQuery.isError ? (
          <div
            className="flex min-w-0 flex-wrap items-center gap-3 rounded-control border border-danger/40 bg-danger/5 p-4"
            role="alert"
          >
            <p className="min-w-0 flex-1 break-words text-sm text-danger">
              {t("restrictions.list.error")} {requestErrorMessage(rulesQuery.error)}
            </p>
            <Button variant="secondary" onClick={() => void rulesQuery.refetch()}>
              {t("restrictions.list.retry")}
            </Button>
          </div>
        ) : (
          <>
            <p className="mb-3 text-meta text-ink-3">
              {profileId
                ? t("restrictions.list.filteredSummary", { shown: visibleRules.length, total })
                : t("restrictions.list.summary", { shown: rules.length, total })}
            </p>
            {hasOverflow ? (
              <p
                className="mb-4 border-l-4 border-danger bg-danger/10 px-3 py-2 text-ui leading-relaxed text-danger"
                role="alert"
              >
                {t("restrictions.list.overflow", { total, limit })}
              </p>
            ) : null}
            <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
              <section className="min-w-0" aria-label={t("restrictions.list.title")}>
                <div className="mb-3 flex min-w-0 flex-wrap items-center justify-between gap-2">
                  <p className="text-meta text-ink-3">
                    {profileId
                      ? t("restrictions.list.profileContext", {
                          name: currentContextProfile?.name ?? profileId,
                        })
                      : t("restrictions.list.title")}
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="secondary"
                      disabled={addDraftDisabled}
                      onClick={() => beginNewDraft()}
                    >
                      {t("restrictions.new")}
                    </Button>
                    {/* ST039: common reject sets open as a disabled draft to review and test first */}
                    {!addDraftDisabled && (
                      <ActionMenu label={t("restrictionPresets.menu")} closeOnSelect>
                        <ActionMenuSection label={t("restrictionPresets.section")}>
                          {RESTRICTION_PRESETS.map((preset) => (
                            <Tooltip key={preset.id} content={t(PRESET_KEYS[preset.id].hint)}>
                              <Button variant="ghost" onClick={() => beginNewDraft(preset.id)}>
                                {t(PRESET_KEYS[preset.id].name)}
                              </Button>
                            </Tooltip>
                          ))}
                        </ActionMenuSection>
                      </ActionMenu>
                    )}
                  </div>
                </div>

                {total >= limit && !hasOverflow ? (
                  <p className="mb-3 border-l-4 border-warning bg-warning/10 px-3 py-2 text-meta text-ink">
                    {t("restrictions.list.limitReached", { limit })}
                  </p>
                ) : null}

                {visibleRules.length ? (
                  <div className="grid min-w-0 gap-2" role="list">
                    {visibleRules.map((rule) => (
                      <div role="listitem" key={rule.id} className="min-w-0">
                        <RuleCard
                          rule={rule}
                          selected={selectedId === rule.id}
                          disabled={selectionLocked}
                          mode={modeLabel(rule.spec?.mode)}
                          scope={scopeLabel(scopeFromRule(rule), profiles, scopes?.tags)}
                          onSelect={() => {
                            setSelectedId(rule.id);
                            setDeleteReview(false);
                            setConflict(null);
                          }}
                        />
                      </div>
                    ))}
                  </div>
                ) : total === 0 ? (
                  <div className="rounded-control border border-dashed border-rule p-4">
                    <p className="text-sm text-ink-2">{t("restrictions.list.empty")}</p>
                    <p className="mt-1 text-meta text-ink-3">
                      {t("restrictions.list.emptyHint")}
                    </p>
                  </div>
                ) : profileId ? (
                  <div className="rounded-control border border-dashed border-rule p-4">
                    <p className="text-sm text-ink-2">
                      {rulesQuery.hasNextPage
                        ? t("restrictions.list.filteredEmpty")
                        : t("restrictions.list.filteredEmptyDone")}
                    </p>
                  </div>
                ) : null}

                {rulesQuery.hasNextPage ? (
                  <Button
                    className="mt-3"
                    variant="ghost"
                    disabled={rulesQuery.isFetchingNextPage}
                    aria-busy={rulesQuery.isFetchingNextPage}
                    onClick={() => void rulesQuery.fetchNextPage()}
                  >
                    {rulesQuery.isFetchingNextPage
                      ? t("restrictions.list.loadingMore")
                      : t("restrictions.list.loadMore")}
                  </Button>
                ) : null}
              </section>

              <section
                className="min-w-0 rounded-control border border-rule bg-raised p-4"
                aria-labelledby="release-restrictions-editor-title"
              >
                {editorDraft ? (
                  <>
                    <h2
                      id="release-restrictions-editor-title"
                      className="break-words text-body font-medium"
                    >
                      {t("restrictions.editor.title")}
                    </h2>
                    {editorDraft.recovery ? (
                      <p className="mt-3 border-l-4 border-warning bg-warning/10 px-3 py-2 text-meta leading-relaxed text-ink">
                        {t("restrictions.editor.invalidRecovery")}
                      </p>
                    ) : null}
                    {selectedRule?.bindingStatus === "missing" ? (
                      <p className="mt-3 border-l-4 border-warning bg-warning/10 px-3 py-2 text-meta text-ink">
                        {t("restrictions.editor.bindingMissing")}
                      </p>
                    ) : selectedRule?.bindingStatus === "invalid" ? (
                      <p className="mt-3 border-l-4 border-warning bg-warning/10 px-3 py-2 text-meta text-ink">
                        {t("restrictions.editor.bindingInvalid")}
                      </p>
                    ) : null}

                    {conflict ? (
                      <div
                        className="mt-3 border-l-4 border-warning bg-warning/10 px-3 py-3 text-meta text-ink"
                        role="alert"
                      >
                        <p>{t("restrictions.editor.conflict")}</p>
                        {conflict.missing ? (
                          <p className="mt-2">{t("restrictions.editor.reloadMissing")}</p>
                        ) : null}
                        <div className="mt-2 flex flex-wrap gap-2">
                          <Button variant="secondary" onClick={() => void reloadConflict()}>
                            {t("restrictions.editor.conflictReload")}
                          </Button>
                          <Button variant="ghost" onClick={discardAfterConflict}>
                            {t("restrictions.editor.conflictDiscard")}
                          </Button>
                        </div>
                      </div>
                    ) : null}

                    {saveError && !conflict ? (
                      <p className="mt-3 text-meta text-danger" role="alert">
                        {t("restrictions.editor.saveError", {
                          reason: requestErrorMessage(saveError),
                        })}
                      </p>
                    ) : null}

                    <div className="mt-4 grid min-w-0 gap-4">
                      <label className="grid min-w-0 gap-1 text-meta text-ink-2">
                        <span>{t("restrictions.editor.name")}</span>
                        <input
                          className="min-w-0 rounded-control border border-rule bg-canvas px-3 py-2 text-ui text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
                          value={editorDraft.value.name}
                          maxLength={120}
                          onChange={(event) => updateDraft({ name: event.currentTarget.value })}
                          aria-label={t("restrictions.editor.name")}
                        />
                      </label>

                      <label className="flex min-w-0 items-start gap-2 text-meta text-ink-2">
                        <input
                          type="checkbox"
                          checked={editorDraft.value.enabled}
                          onChange={(event) =>
                            updateDraft({ enabled: event.currentTarget.checked })
                          }
                        />
                        <span className="min-w-0">
                          <span className="block font-medium">
                            {t("restrictions.editor.enabled")}
                          </span>
                          <span className="mt-0.5 block text-meta text-ink-3">
                            {t("restrictions.editor.enabledHint")}
                          </span>
                        </span>
                      </label>

                      <label className="grid min-w-0 gap-1 text-meta text-ink-2">
                        <span>{t("restrictions.editor.mode")}</span>
                        <select
                          className="min-w-0 rounded-control border border-rule bg-canvas px-3 py-2 text-ui text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
                          value={editorDraft.value.mode}
                          onChange={(event) =>
                            changeMode(event.currentTarget.value as ReleaseRestrictionMode)
                          }
                        >
                          <option value="reject">{t("restrictions.mode.reject")}</option>
                          <option value="require">{t("restrictions.mode.require")}</option>
                          <option value="prefer">{t("restrictions.mode.prefer")}</option>
                        </select>
                      </label>

                      <fieldset className="min-w-0">
                        <legend className="mb-2 text-meta text-ink-2">
                          {t("restrictions.editor.alternatives")}
                        </legend>
                        <div className="grid min-w-0 gap-2">
                          {editorDraft.value.alternatives.map((alternative, index) => (
                            <div
                              key={index}
                              className="grid min-w-0 gap-2 rounded-control border border-rule bg-canvas p-3 sm:grid-cols-[minmax(0,1fr)_auto]"
                            >
                              <div className="grid min-w-0 gap-2">
                                {advancedOpen ? (
                                  <label className="grid min-w-0 gap-1 text-meta text-ink-3">
                                    <span>{t("restrictions.editor.phrase")}</span>
                                    <select
                                      className="min-w-0 rounded-control border border-rule bg-raised px-2 py-1.5 text-meta text-ink"
                                      value={alternative.type}
                                      onChange={(event) =>
                                        updateAlternative(index, {
                                          type: event.currentTarget.value as "phrase" | "regex",
                                          flags: "",
                                        })
                                      }
                                    >
                                      <option value="phrase">
                                        {t("restrictions.editor.phrase")}
                                      </option>
                                      <option value="regex">
                                        {t("restrictions.editor.regex")}
                                      </option>
                                    </select>
                                  </label>
                                ) : null}
                                <label className="grid min-w-0 gap-1 text-meta text-ink-2">
                                  <span>
                                    {alternative.type === "phrase"
                                      ? t("restrictions.editor.phrase")
                                      : t("restrictions.editor.regex")}
                                  </span>
                                  <input
                                    className="min-w-0 rounded-control border border-rule bg-raised px-3 py-2 text-meta text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
                                    value={alternative.value}
                                    data-restriction-alternative={index}
                                    maxLength={alternative.type === "phrase" ? 200 : 512}
                                    onChange={(event) =>
                                      updateAlternative(index, { value: event.currentTarget.value })
                                    }
                                    onPaste={(event) => {
                                      // ST037: a pasted list becomes one phrase per term
                                      if (alternative.type !== "phrase") return;
                                      const pasted = event.clipboardData.getData("text");
                                      if (!/[,;\r\n]/.test(pasted)) return;
                                      event.preventDefault();
                                      addPhrases(index, splitPhraseList(`${alternative.value},${pasted}`));
                                    }}
                                    onKeyDown={(event) => {
                                      // ST037: Enter or a comma closes this phrase and starts the next
                                      if (alternative.type !== "phrase") return;
                                      if (event.key !== "Enter" && event.key !== ",") return;
                                      if (event.nativeEvent.isComposing) return;
                                      event.preventDefault();
                                      const phrases = splitPhraseList(alternative.value);
                                      if (phrases.length === 0) return;
                                      addPhrases(index, [...phrases, ""], true);
                                    }}
                                    aria-label={t("restrictions.editor.removeAlternative", {
                                      number: index + 1,
                                    }).replace("Remove", "Condition")}
                                  />
                                </label>
                                {advancedOpen && alternative.type === "regex" ? (
                                  <label className="grid min-w-0 gap-1 text-meta text-ink-3">
                                    <span>{t("restrictions.editor.flags")}</span>
                                    <select
                                      className="min-w-0 rounded-control border border-rule bg-raised px-2 py-1.5 text-meta text-ink"
                                      value={alternative.flags}
                                      onChange={(event) =>
                                        updateAlternative(index, {
                                          flags: event.currentTarget.value as "" | "i",
                                        })
                                      }
                                    >
                                      <option value="">
                                        {t("restrictions.editor.flagsSensitive")}
                                      </option>
                                      <option value="i">
                                        {t("restrictions.editor.flagsInsensitive")}
                                      </option>
                                    </select>
                                  </label>
                                ) : null}
                                <p className="text-meta leading-relaxed text-ink-3">
                                  {alternative.type === "phrase"
                                    ? t("restrictions.editor.phraseHint")
                                    : t("restrictions.editor.regexHint")}
                                </p>
                              </div>
                              <Button
                                className="self-start"
                                variant="ghost"
                                disabled={editorDraft.value.alternatives.length === 1}
                                aria-label={t("restrictions.editor.removeAlternative", {
                                  number: index + 1,
                                })}
                                onClick={() => {
                                  invalidateTest();
                                  setEditorDraft((current) =>
                                    current
                                      ? {
                                          ...current,
                                          value: {
                                            ...current.value,
                                            alternatives: current.value.alternatives.filter(
                                              (_, itemIndex) => itemIndex !== index
                                            ),
                                          },
                                        }
                                      : current
                                  );
                                }}
                              >
                                ×
                              </Button>
                            </div>
                          ))}
                        </div>
                        <Button
                          className="mt-2"
                          variant="ghost"
                          disabled={editorDraft.value.alternatives.length >= 32}
                          onClick={() => {
                            invalidateTest();
                            setEditorDraft((current) =>
                              current
                                ? {
                                    ...current,
                                    value: {
                                      ...current.value,
                                      alternatives: [
                                        ...current.value.alternatives,
                                        { type: "phrase", value: "", flags: "" },
                                      ],
                                    },
                                  }
                                : current
                            );
                          }}
                        >
                          {t("restrictions.editor.addAlternative")}
                        </Button>
                        <p className="mt-1 text-meta text-ink-3">{t("restrictionPresets.phraseKeys")}</p>
                        {phraseNotice && (
                          <p role="status" className="mt-1 text-meta text-ink-2">
                            {phraseNotice}
                          </p>
                        )}
                      </fieldset>

                      {editorDraft.value.mode === "prefer" ? (
                        <label className="grid min-w-0 gap-1 text-meta text-ink-2">
                          <span>{t("restrictions.editor.preferenceScore")}</span>
                          <input
                            className="w-full max-w-48 rounded-control border border-rule bg-canvas px-3 py-2 text-ui text-ink"
                            type="number"
                            min={1}
                            max={1000}
                            step={1}
                            value={editorDraft.value.preferenceScore}
                            onChange={(event) =>
                              updateDraft({ preferenceScore: Number(event.currentTarget.value) })
                            }
                          />
                          <span className="text-meta leading-relaxed text-ink-3">
                            {t("restrictions.editor.preferenceHint")}
                          </span>
                        </label>
                      ) : null}

                      <div className="min-w-0 rounded-control border border-rule bg-interactive p-3">
                        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                          <p className="min-w-0 break-words text-meta text-ink-2">
                            {t("restrictions.inspector.scope", { scope: draftScopeSummary })}
                          </p>
                          <Button
                            variant="ghost"
                            aria-expanded={advancedOpen}
                            onClick={() => setAdvancedOpen((open) => !open)}
                          >
                            {t("restrictions.editor.advanced")}
                          </Button>
                        </div>
                        {advancedOpen ? (
                          <div className="mt-3 grid min-w-0 gap-3">
                            {profilesQuery.isError ? (
                              <div
                                className="flex min-w-0 flex-wrap items-center gap-2 text-meta text-danger"
                                role="alert"
                              >
                                <span>
                                  {t("restrictions.list.error")}{" "}
                                  {requestErrorMessage(profilesQuery.error)}
                                </span>
                                <Button
                                  variant="ghost"
                                  onClick={() => void profilesQuery.refetch()}
                                >
                                  {t("restrictions.list.retry")}
                                </Button>
                              </div>
                            ) : null}
                            {scopesQuery.isError ? (
                              <div
                                className="flex min-w-0 flex-wrap items-center gap-2 text-meta text-danger"
                                role="alert"
                              >
                                <span>{requestErrorMessage(scopesQuery.error)}</span>
                                <Button variant="ghost" onClick={() => void scopesQuery.refetch()}>
                                  {t("restrictions.list.retry")}
                                </Button>
                              </div>
                            ) : null}
                            <label className="grid min-w-0 gap-1 text-meta text-ink-2">
                              <span>{t("restrictions.editor.scope")}</span>
                              <select
                                className="min-w-0 rounded-control border border-rule bg-canvas px-3 py-2 text-meta text-ink"
                                value={editorDraft.value.scopeType}
                                onChange={(event) =>
                                  changeScopeType(
                                    event.currentTarget.value as RestrictionDraftScopeType
                                  )
                                }
                              >
                                <option value="">{t("restrictions.scope.choose")}</option>
                                <option value="global">{t("restrictions.scope.global")}</option>
                                <option value="profile">{t("restrictions.scope.profile")}</option>
                                <option value="domain">{t("restrictions.scope.domain")}</option>
                                <option value="tag">{t("restrictions.scope.tag")}</option>
                                <option value="entity">{t("restrictions.scope.entity")}</option>
                                <option value="representation">
                                  {t("restrictions.scope.representation")}
                                </option>
                              </select>
                            </label>
                            {editorDraft.value.scopeType === "profile" ? (
                              <label className="grid min-w-0 gap-1 text-meta text-ink-2">
                                <span>{t("restrictions.scope.profile")}</span>
                                <select
                                  className="min-w-0 rounded-control border border-rule bg-canvas px-3 py-2 text-meta text-ink"
                                  value={editorDraft.value.scopeId}
                                  onChange={(event) =>
                                    updateDraft({ scopeId: event.currentTarget.value })
                                  }
                                >
                                  <option value="">{t("restrictions.scope.profileChoose")}</option>
                                  {editorDraft.value.scopeId &&
                                  !profiles?.some(
                                    (profile) => profile.id === editorDraft.value.scopeId
                                  ) ? (
                                    <option value={editorDraft.value.scopeId}>
                                      {t("restrictions.scope.profileMissing", {
                                        id: editorDraft.value.scopeId,
                                      })}
                                    </option>
                                  ) : null}
                                  {profiles?.map((profile) => (
                                    <option key={profile.id} value={profile.id}>
                                      {profile.name}
                                      {profile.archivedAt ? t("releaseRestrictionsPage.archived") : ""}
                                    </option>
                                  ))}
                                </select>
                              </label>
                            ) : null}
                            {editorDraft.value.scopeType === "domain" ? (
                              <label className="grid min-w-0 gap-1 text-meta text-ink-2">
                                <span>{t("restrictions.scope.domain")}</span>
                                <select
                                  className="min-w-0 rounded-control border border-rule bg-canvas px-3 py-2 text-meta text-ink"
                                  value={editorDraft.value.scopeId}
                                  onChange={(event) =>
                                    updateDraft({ scopeId: event.currentTarget.value })
                                  }
                                >
                                  <option value="">{t("restrictions.scope.domainChoose")}</option>
                                  {Object.entries(DOMAIN_KEYS).map(([domain, messageKey]) => (
                                    <option key={domain} value={domain}>
                                      {t(messageKey)}
                                    </option>
                                  ))}
                                </select>
                              </label>
                            ) : null}
                            {editorDraft.value.scopeType === "tag" ? (
                              <div className="min-w-0 space-y-2">
                                {scopesQuery.isFetching && <p role="status">{t("restrictionTags.loading")}</p>}
                                <ReleaseRestrictionTagPicker key={`${editorDraft.ruleId ?? "new"}:${scope.join(":")}:${role}`} snapshot={scopes} scopeId={editorDraft.value.scopeId}
                                  disabled={writesPending || !scopes} onChange={scopeId => { if (currentScope() && !writesPending) updateDraft({ scopeId }); }} />
                                {!tagScopeReady && <p className="text-meta text-ink-3">{t("restrictionTags.reviewRequired")}</p>}
                              </div>
                            ) : null}
                            {editorDraft.value.scopeType === "entity" ? (
                              <label className="grid min-w-0 gap-1 text-meta text-ink-2">
                                <span>{t("restrictions.scope.entityId")}</span>
                                <input
                                  className="min-w-0 rounded-control border border-rule bg-canvas px-3 py-2 text-meta text-ink"
                                  value={editorDraft.value.scopeId}
                                  maxLength={200}
                                  onChange={(event) =>
                                    updateDraft({ scopeId: event.currentTarget.value })
                                  }
                                />
                                <span className="text-meta leading-relaxed text-ink-3">
                                  {t("restrictions.scope.entityHint")}
                                </span>
                              </label>
                            ) : null}
                            {editorDraft.value.scopeType === "representation" ? (
                              <label className="grid min-w-0 gap-1 text-meta text-ink-2">
                                <span>{t("restrictions.scope.representationId")}</span>
                                <input
                                  className="min-w-0 rounded-control border border-rule bg-canvas px-3 py-2 text-meta text-ink"
                                  value={editorDraft.value.scopeId}
                                  maxLength={64}
                                  onChange={(event) =>
                                    updateDraft({ scopeId: event.currentTarget.value })
                                  }
                                />
                                <span className="text-meta leading-relaxed text-ink-3">
                                  {t("restrictions.scope.representationHint")}
                                </span>
                              </label>
                            ) : null}
                          </div>
                        ) : null}
                      </div>

                      {validation && !validation.valid ? (
                        <div
                          className="rounded-control border border-warning/50 bg-warning/5 p-3"
                          role="alert"
                        >
                          <p className="text-meta text-ink">
                            {t("restrictions.editor.validation")}
                          </p>
                          <ul className="mt-1 list-inside list-disc space-y-1 text-meta text-ink">
                            {validation.issues.map((issue, index) => (
                              <li key={`${issue.field}:${index}`} className="break-words">
                                {issue.field}: {issue.message}
                              </li>
                            ))}
                          </ul>
                        </div>
                      ) : null}

                      <DirtyFormActions dirty={JSON.stringify(editorDraft.value) !== JSON.stringify(editorDraft.ruleId && selectedRule ? draftFromRule(selectedRule).value : newReleaseRestrictionDraft(profileId))} revision={JSON.stringify(editorDraft.value)} busy={writesPending} label={t("restrictions.editor.title")} className="flex min-w-0 flex-wrap gap-2 border-t border-rule pt-3">
                        <Button
                          variant="primary"
                          disabled={
                            !validSpec ||
                            !canWrite ||
                            !!conflict ||
                            (!editorDraft.ruleId && total >= limit)
                          }
                          aria-busy={writesPending}
                          onClick={saveDraft}
                        >
                          {writesPending
                            ? t("restrictions.editor.saving")
                            : editorDraft.ruleId
                              ? t("restrictions.editor.save")
                              : t("restrictions.editor.create")}
                        </Button>
                        <Button variant="ghost" disabled={writesPending} onClick={resetEditor}>
                          {t("restrictions.editor.cancel")}
                        </Button>
                        {effectiveWriteDisabledReason ? (
                          <p className="w-full break-words text-meta text-ink-3" role="status">
                            {effectiveWriteDisabledReason}
                          </p>
                        ) : null}
                      </DirtyFormActions>
                    </div>

                    <section
                      className="mt-5 border-t border-rule pt-4"
                      aria-labelledby="restriction-test-title"
                    >
                      <h3
                        id="restriction-test-title"
                        className="text-ui font-medium text-ink-2"
                      >
                        {t("restrictions.editor.testTitle")}
                      </h3>
                      <label className="mt-2 grid min-w-0 gap-1 text-meta text-ink-2">
                        <span>{t("restrictions.editor.testTitle")}</span>
                        <textarea
                          className="min-h-20 min-w-0 resize-y rounded-control border border-rule bg-canvas px-3 py-2 text-meta text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
                          maxLength={16 * 1024}
                          value={testTitle}
                          onChange={(event) => {
                            invalidateTest();
                            setTestTitle(event.currentTarget.value);
                          }}
                        />
                      </label>
                      <p className="mt-1 text-meta leading-relaxed text-ink-3">
                        {t("restrictions.editor.testHint")}
                      </p>
                      <Button
                        className="mt-3"
                        variant="secondary"
                        disabled={!validSpec || !testTitle.trim() || testRule.isPending}
                        aria-busy={testRule.isPending}
                        onClick={runTest}
                      >
                        {testRule.isPending
                          ? t("restrictions.editor.testing")
                          : t("restrictions.editor.test")}
                      </Button>
                      {testState?.status === "pending" ? (
                        <p className="mt-2 text-meta text-ink-3" role="status">
                          {t("restrictions.editor.testing")}
                        </p>
                      ) : testState?.status === "error" ? (
                        <p className="mt-2 break-words text-meta text-danger" role="alert">
                          {t("restrictions.editor.testFailed", {
                            reason: testState.error ?? t("residual.unknown_error_27c2cc"),
                          })}
                        </p>
                      ) : testState?.status === "success" && testState.result ? (
                        <div
                          className="mt-3 min-w-0 rounded-control border border-rule bg-interactive p-3"
                          role="status"
                        >
                          <p className="break-words text-meta text-ink-2">
                            {t("restrictions.editor.testReady", { title: testState.title })}
                          </p>
                          {testState.result.disabled ? (
                            <p className="mt-2 border-l-2 border-warning bg-warning/5 px-2 py-1 text-meta text-ink">
                              {t("restrictions.editor.testDisabled")}
                            </p>
                          ) : (
                            <>
                              <p className="mt-2 text-meta text-ink-2">
                                {testState.result.evaluation.rejections.length
                                  ? t("restrictions.editor.testRejected")
                                  : t("restrictions.editor.testAllowed")}
                              </p>
                              <p className="mt-1 text-meta text-ink-3">
                                {t("restrictions.editor.testPreference", {
                                  score: testState.result.evaluation.preferenceScore,
                                })}
                              </p>
                              {testState.result.evaluation.rejections.length ? (
                                <ul className="mt-2 list-inside list-disc break-words text-meta text-danger">
                                  {testState.result.evaluation.rejections.map((reason, index) => (
                                    <li key={`${reason}:${index}`}>{reason}</li>
                                  ))}
                                </ul>
                              ) : null}
                              <div className="mt-3">
                                <h4 className="text-label uppercase tracking-label text-ink-3">
                                  {t("restrictions.editor.testEvidence")}
                                </h4>
                                {testState.result.evaluation.evidence.length ? (
                                  <ul className="mt-2 grid min-w-0 gap-2">
                                    {testState.result.evaluation.evidence.map((evidence) => (
                                      <li
                                        key={`${evidence.ruleId}:${evidence.configurationDigest}`}
                                        className="min-w-0 rounded-control border border-rule bg-raised p-2"
                                      >
                                        <p className="break-words text-meta font-medium">
                                          {evidence.ruleName}
                                        </p>
                                        <p className="mt-1 break-words text-meta text-ink-3">
                                          {modeLabel(evidence.mode)} ·{" "}
                                          {scopeLabel(evidence.scope, profiles, scopes?.tags)} · v
                                          {evidence.version ?? "—"}
                                        </p>
                                        {evidence.status === "invalid" ? (
                                          <p className="mt-1 text-meta text-danger">
                                            {t("restrictions.inspector.invalidReason")}
                                          </p>
                                        ) : (
                                          <p className="mt-1 text-meta text-ink-2">
                                            {evidence.alternatives.filter((item) => item.matched)
                                              .length
                                              ? t("restrictions.inspector.matchedAlternatives", {
                                                  indices: evidence.alternatives
                                                    .filter((item) => item.matched)
                                                    .map((item) => item.index + 1)
                                                    .join(", "),
                                                })
                                              : t("restrictions.inspector.missing")}
                                          </p>
                                        )}
                                      </li>
                                    ))}
                                  </ul>
                                ) : (
                                  <p className="mt-1 text-meta text-ink-3">
                                    {t("restrictions.editor.testNoEvidence")}
                                  </p>
                                )}
                              </div>
                            </>
                          )}
                        </div>
                      ) : null}
                    </section>
                  </>
                ) : selectedRule ? (
                  <>
                    <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0">
                        <h2
                          id="release-restrictions-editor-title"
                          className="break-words [overflow-wrap:anywhere] text-body font-medium"
                        >
                          {selectedRule.name}
                        </h2>
                        <div className="mt-2 flex flex-wrap gap-2">
                          <StateChip tone={selectedRule.enabled ? "success" : "neutral"}>
                            {selectedRule.enabled
                              ? t("restrictions.editor.statusEnabled")
                              : t("restrictions.editor.statusDisabled")}
                          </StateChip>
                          {selectedState === "missing" ? (
                            <StateChip tone="danger">
                              {t("restrictions.editor.statusMissing")}
                            </StateChip>
                          ) : null}
                          {selectedState === "invalid" ? (
                            <StateChip tone="danger">
                              {selectedRule.bindingStatus === "invalid"
                                ? t("restrictions.editor.statusInvalidBinding")
                                : t("restrictions.editor.statusInvalid")}
                            </StateChip>
                          ) : null}
                          <StateChip tone="neutral">
                            {t("restrictions.editor.version", { version: selectedRule.version })}
                          </StateChip>
                        </div>
                      </div>
                      <Button
                        variant="secondary"
                        disabled={selectionLocked}
                        onClick={() => beginEdit(selectedRule)}
                      >
                        {t("restrictions.editor.edit")}
                      </Button>
                    </div>
                    <dl className="mt-4 grid min-w-0 gap-3 text-meta sm:grid-cols-2">
                      <div className="min-w-0">
                        <dt className="text-ink-3">{t("restrictions.editor.mode")}</dt>
                        <dd className="mt-1 break-words text-ink-2">
                          {modeLabel(selectedRule.spec?.mode)}
                        </dd>
                      </div>
                      <div className="min-w-0">
                        <dt className="text-ink-3">{t("restrictions.editor.scope")}</dt>
                        <dd className="mt-1 break-all text-ink-2">
                          {selectedScopeLabel}
                        </dd>
                      </div>
                    </dl>
                    {selectedRule.spec ? (
                      <div className="mt-4 min-w-0">
                        <h3 className="text-label uppercase tracking-label text-ink-3">
                          {t("restrictions.editor.alternatives")}
                        </h3>
                        <ul className="mt-2 grid min-w-0 gap-1">
                          {alternativesForRule(selectedRule.spec).map((alternative, index) => (
                            <li
                              key={index}
                              className="break-words rounded-control border border-rule bg-canvas px-3 py-2 text-meta"
                            >
                              {alternative}
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : (
                      <p className="mt-4 border-l-4 border-warning bg-warning/10 px-3 py-2 text-meta text-ink">
                        {t("restrictions.editor.invalidRecovery")}
                      </p>
                    )}
                    {selectedState === "missing" ? (
                      <p className="mt-3 border-l-4 border-warning bg-warning/10 px-3 py-2 text-meta text-ink">
                        {t("restrictions.editor.bindingMissing")}
                      </p>
                    ) : selectedRule.bindingStatus === "invalid" ? (
                      <p className="mt-3 border-l-4 border-warning bg-warning/10 px-3 py-2 text-meta text-ink">
                        {t("restrictions.editor.bindingInvalid")}
                      </p>
                    ) : null}
                    <RestrictionRecentRejections key={selectedRule.id} ruleId={selectedRule.id} ruleName={selectedRule.name} />
                    {deleteReview ? (
                      <div
                        className="mt-5 border-t border-rule pt-4"
                        role="group"
                        aria-label={t("restrictions.editor.deleteReview", {
                          name: selectedRule.name,
                          version: selectedRule.version,
                        })}
                      >
                        <p className="break-words border-l-2 border-warning bg-warning/5 px-3 py-2 text-meta text-ink">
                          {t("restrictions.editor.deleteReview", {
                            name: selectedRule.name,
                            version: selectedRule.version,
                          })}
                        </p>
                        {conflict?.kind === "delete" ? (
                          <div
                            className="mt-3 border-l-4 border-warning bg-warning/10 px-3 py-3 text-meta text-ink"
                            role="alert"
                          >
                            <p>{t("restrictions.editor.conflict")}</p>
                            {conflict.missing ? (
                              <p className="mt-1">{t("restrictions.editor.reloadMissing")}</p>
                            ) : null}
                            <div className="mt-2 flex flex-wrap gap-2">
                              <Button variant="secondary" onClick={() => void reloadConflict()}>
                                {t("restrictions.editor.conflictReload")}
                              </Button>
                              <Button variant="ghost" onClick={discardAfterConflict}>
                                {t("restrictions.editor.cancelDelete")}
                              </Button>
                            </div>
                          </div>
                        ) : null}
                        {deleteError && !conflict ? (
                          <p className="mt-2 break-words text-meta text-danger" role="alert">
                            {t("restrictions.editor.deleteError", {
                              reason: requestErrorMessage(deleteError),
                            })}
                          </p>
                        ) : null}
                        <div className="mt-3 flex flex-wrap gap-2">
                          <Button
                            variant="danger"
                            disabled={!canWrite || deleteRule.isPending || !!conflict}
                            aria-busy={deleteRule.isPending}
                            onClick={() =>
                              deleteRule.mutate({
                                id: selectedRule.id,
                                expectedVersion: selectedRule.version,
                              })
                            }
                          >
                            {deleteRule.isPending
                              ? t("restrictions.editor.saving")
                              : t("restrictions.editor.confirmDelete")}
                          </Button>
                          <Button
                            variant="ghost"
                            disabled={deleteRule.isPending}
                            onClick={() => {
                              setDeleteReview(false);
                              setConflict(null);
                            }}
                          >
                            {t("restrictions.editor.cancelDelete")}
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <div className="mt-5 border-t border-rule pt-4">
                        <Button
                          variant="danger"
                          disabled={!canWrite || selectionLocked}
                          onClick={() => setDeleteReview(true)}
                        >
                          {t("restrictions.editor.delete")}
                        </Button>
                        {effectiveWriteDisabledReason ? (
                          <p className="mt-2 break-words text-meta text-ink-3" role="status">
                            {effectiveWriteDisabledReason}
                          </p>
                        ) : null}
                      </div>
                    )}
                  </>
                ) : (
                  <div className="min-w-0 py-4">
                    <h2 id="release-restrictions-editor-title" className="text-body font-medium">
                      {t("restrictions.editor.title")}
                    </h2>
                    <p className="mt-2 text-meta text-ink-3">
                      {visibleRules.length
                        ? t("restrictions.list.emptyHint")
                        : t("restrictions.list.empty")}
                    </p>
                    {effectiveWriteDisabledReason ? (
                      <p className="mt-3 break-words text-meta text-ink-3" role="status">
                        {effectiveWriteDisabledReason}
                      </p>
                    ) : null}
                  </div>
                )}
              </section>
            </div>
          </>
        )}
      </section>
    </div>
  );
}

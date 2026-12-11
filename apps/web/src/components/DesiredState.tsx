import { backgroundFailureText } from "../lib/operator-copy.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { statusLabel } from "../lib/status-catalog.js";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { formatDateTime } from "../lib/format.js";
import {
  acceptDesiredStateDrift,
  createPolicySource,
  fetchPolicySourceDocument,
  getDesiredState,
  getObserveStatus,
  getPolicySources,
  parsePolicyDefinitions,
  pinPolicySource,
  previewPolicySource,
  setDesiredStateMode,
  syncPolicySource,
  type DesiredStateItem,
  type ParsedPolicyDefinitions,
  type PolicySource,
  type SyncAction,
} from "./desired-state-api.js";
import {
  Button,
  EmptyState,
  FormField,
  LedgerRow,
  Panel,
  StateChip,
  TextInput,
  Toggle,
  type StateTone,
} from "./ui/index.js";
import { t } from "../i18n/messages.js";

/**
 * Desired state and drift (§27/§33).
 *
 * The screen answers one question honestly: is what is running still what you asked for? Source
 * setup, pinning, preview and apply therefore live beside the resulting drift instead of behind an
 * API-only workflow. Every apply is preceded by a preview of the exact same document; the server
 * still recomputes that preview and the effect boundary remains authoritative.
 */

const STATUS_TONE: Record<DesiredStateItem["status"], StateTone> = {
  IN_SYNC: "success",
  DRIFTED: "warning",
  OUTDATED: "warning",
  DEPRECATED: "warning",
  OVERRIDDEN: "info",
  MISSING: "danger",
  UNMANAGED: "neutral",
};

const ACTION_TONE: Record<SyncAction, StateTone> = {
  add: "success",
  update: "warning",
  adopt: "info",
  "skip-override": "neutral",
  "skip-ignored": "neutral",
  deprecate: "warning",
  unchanged: "success",
};

/** Differences first — the reader is here because something differs. */
const ORDER: DesiredStateItem["status"][] = [
  "MISSING",
  "DRIFTED",
  "OUTDATED",
  "DEPRECATED",
  "OVERRIDDEN",
  "UNMANAGED",
  "IN_SYNC",
];

const SYNC_ACTIONS: SyncAction[] = [
  "add",
  "update",
  "adopt",
  "skip-override",
  "skip-ignored",
  "deprecate",
  "unchanged",
];

function messageFor(error: unknown): string {
  return error instanceof Error ? error.message : t("desiredState.theRequestFailed");
}

function SourceCreateForm({
  effectsDisabled,
  disabledReason,
  onCreated,
  onCancel,
}: {
  effectsDisabled: boolean;
  disabledReason: string;
  onCreated: () => void;
  onCancel: () => void;
}) {
  const [autoAdopt, setAutoAdopt] = useState(false);
  const create = useMutation({
    mutationFn: createPolicySource,
    onSuccess: onCreated,
  });

  return (
    <form
      className="mt-4 rounded-panel border border-rule bg-canvas p-4"
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        create.mutate({
          name: String(data.get("source-name") ?? "").trim(),
          url: String(data.get("source-url") ?? "").trim() || null,
          pinnedRevision: String(data.get("source-revision") ?? "").trim() || null,
          autoAdopt,
        });
      }}
    >
      <div className="grid gap-4 md:grid-cols-3">
        <FormField label={t("desiredState.sourceName")} htmlFor="desired-source-name">
          <TextInput
            id="desired-source-name"
            name="source-name"
            required
            maxLength={120}
            placeholder={t("desiredState.trashGuides")}
          />
        </FormField>
        <FormField
          label={t("desiredState.referenceUrl")}
          htmlFor="desired-source-url"
          hint={t("desiredState.optionalProvenanceOnlyMediarrNever")}
        >
          <TextInput
            id="desired-source-url"
            name="source-url"
            type="url"
            placeholder="https://example.test/policy.json"
          />
        </FormField>
        <FormField
          label={t("desiredState.pinnedRevision")}
          htmlFor="desired-source-revision"
          hint={t("desiredState.movingThePinNeverApplies")}
        >
          <TextInput
            id="desired-source-revision"
            name="source-revision"
            maxLength={200}
            placeholder="2026.08"
          />
        </FormField>
      </div>
      <div className="mt-4">
        <Toggle
          id="desired-source-auto-adopt"
          label={t("desiredState.adoptAnExistingLocalFormat")}
          checked={autoAdopt}
          onChange={setAutoAdopt}
        />
        <p className="mt-1 text-meta text-ink-3">{t("desiredState.leaveThisOffUnlessThe")}</p>
      </div>
      {create.isError ? (
        <p role="alert" className="mt-3 text-meta text-danger">
          {messageFor(create.error)}
        </p>
      ) : null}
      <DirtyFormActions native additionalDirty={autoAdopt} busy={create.isPending} label={t("desiredState.addPolicySource")} className="mt-4 flex flex-wrap gap-2">
        <Button
          type="submit"
          variant="primary"
          disabled={effectsDisabled || create.isPending}
          title={effectsDisabled ? disabledReason : undefined}
        >
          {create.isPending ? t("desiredState.adding") : t("desiredState.addPolicySource")}
        </Button>
        <Button variant="ghost" onClick={onCancel} disabled={create.isPending}>{t("desiredState.cancel")}</Button>
      </DirtyFormActions>
    </form>
  );
}

function PolicySourceManager({
  source,
  observe,
  effectsDisabled,
  disabledReason,
  previewDisabled,
  previewDisabledReason,
  onChanged,
}: {
  source: PolicySource;
  observe: boolean;
  effectsDisabled: boolean;
  disabledReason: string;
  previewDisabled: boolean;
  previewDisabledReason: string;
  onChanged: () => Promise<void>;
}) {
  const [pinDraft, setPinDraft] = useState(source.pinnedRevision ?? "");
  const [document, setDocument] = useState("");
  const [previewedFingerprint, setPreviewedFingerprint] = useState<string | null>(null);

  const parsed = useMemo(() => {
    if (document.trim().length === 0) {
      return { value: null, error: null };
    }
    try {
      return { value: parsePolicyDefinitions(document, source.pinnedRevision), error: null };
    } catch (error) {
      return { value: null, error: messageFor(error) };
    }
  }, [document, source.pinnedRevision]);

  const fetchDocument = useMutation({
    mutationFn: () => fetchPolicySourceDocument(source.id),
    onSuccess: (fetched) => {
      const doc = {
        revision: fetched.revision,
        ...(fetched.formats ? { formats: fetched.formats } : { trashFormats: fetched.trashFormats }),
      };
      setDocument(JSON.stringify(doc, null, 2));
    },
  });
  const preview = useMutation({
    mutationFn: (input: ParsedPolicyDefinitions) => previewPolicySource(source.id, input.body),
    onSuccess: (_data, input) => setPreviewedFingerprint(input.fingerprint),
  });
  const pin = useMutation({
    mutationFn: (revision: string | null) => pinPolicySource(source.id, revision),
    onSuccess: async () => {
      setPreviewedFingerprint(null);
      preview.reset();
      await onChanged();
    },
  });
  const sync = useMutation({
    mutationFn: (input: ParsedPolicyDefinitions) => syncPolicySource(source.id, input.body),
    onSuccess: async () => {
      setPreviewedFingerprint(null);
      preview.reset();
      await onChanged();
    },
  });
  const previewIsFresh =
    parsed.value !== null && previewedFingerprint === parsed.value.fingerprint && !!preview.data;
  const syncDisabled = effectsDisabled || !previewIsFresh || sync.isPending;
  const syncReason = effectsDisabled
    ? disabledReason
    : !previewIsFresh
      ? t("desiredState.previewThisExactDocumentBefore")
      : undefined;

  return (
    <details className="border-b border-rule last:border-b-0">
      <summary className="cursor-pointer list-none py-3 focus-visible:outline focus-visible:outline-2 focus-visible:outline-info">
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-ui font-medium">{source.name}</span>
          <StateChip tone={source.enabled ? "success" : "neutral"}>
            {source.enabled ? t("desiredState.enabled") : t("desiredState.disabled")}
          </StateChip>
          {source.pendingRevision ? (
            <StateChip tone="warning">{t("desiredState.pinNotApplied")}</StateChip>
          ) : source.lastSyncedRevision ? (
            <StateChip tone="success">{t("desiredState.applied")}</StateChip>
          ) : (
            <StateChip tone="neutral">{t("desiredState.neverSynced")}</StateChip>
          )}
          <span className="font-mono text-meta text-ink-3">{t("desiredState.running", { lastSyncedRevision: source.lastSyncedRevision ?? "—", value: source.pendingRevision ? t("residual.pinned_value0_3a23f5", { value0: source.pinnedRevision ?? "—" }) : "" })}
          </span>
          <span className="ml-auto text-meta text-ink-3">
            {source.lastSyncedAt ? formatDateTime(source.lastSyncedAt) : t("desiredState.openToConfigure")}
          </span>
        </div>
        {source.lastError ? (
          <p className="mt-1 text-meta text-danger">{backgroundFailureText(source.lastError)}</p>
        ) : null}
      </summary>

      <div className="mb-4 rounded-panel border border-rule bg-canvas p-4">
        {source.lastError && <details className="mt-1 text-meta text-ink-3"><summary className="cursor-pointer">{t("pageCrash.details")}</summary><pre className="mt-1 whitespace-pre-wrap break-words">{source.lastError}</pre></details>}
        <div className="grid gap-4 lg:grid-cols-[minmax(14rem,0.7fr)_minmax(22rem,1.3fr)]">
          <div>
            <FormField
              label={t("desiredState.pinnedRevision")}
              htmlFor={`desired-pin-${source.id}`}
              hint={t("desiredState.saveThePinThenPreview")}
            >
              <div className="flex gap-2">
                <TextInput
                  id={`desired-pin-${source.id}`}
                  value={pinDraft}
                  maxLength={200}
                  onChange={(event) => setPinDraft(event.target.value)}
                  placeholder={t("desiredState.unpinned")}
                />
                <Button
                  disabled={effectsDisabled || pin.isPending}
                  title={effectsDisabled ? disabledReason : undefined}
                  onClick={() => pin.mutate(pinDraft.trim() || null)}
                >
                  {pin.isPending ? t("desiredState.saving") : t("desiredState.savePin")}
                </Button>
              </div>
            </FormField>
            <dl className="mt-4 space-y-2 text-meta">
              <div>
                <dt className="uppercase text-ink-3">{t("desiredState.reference")}</dt>
                <dd className="break-all font-mono">
                  {source.url ?? t("desiredState.manualDocumentNoReferenceUrl")}
                </dd>
              </div>
              <div>
                <dt className="uppercase text-ink-3">{t("desiredState.sourceKind")}</dt>
                <dd>{t("desiredState.customFormatsOperatorSuppliedJson")}</dd>
              </div>
              <div>
                <dt className="uppercase text-ink-3">{t("desiredState.localCollisionPolicy")}</dt>
                <dd>{source.autoAdopt ? t("desiredState.adoptMatchingNames") : t("desiredState.keepLocalOwnership")}</dd>
              </div>
            </dl>
          </div>

          <div>
            <label
              htmlFor={`desired-document-${source.id}`}
              className="block text-ui font-medium"
            >{t("desiredState.definitionDocument")}</label>
            <p className="mt-0.5 text-meta text-ink-3">{t("desiredState.pasteOneJsonObjectContaining")}<code>{t("desiredState.formats")}</code>{t("desiredState.or")}
              <code>{t("desiredState.trashformats")}</code>{t("desiredState.emptyInputIsNeverTreated")}</p>
            <textarea
              id={`desired-document-${source.id}`}
              value={document}
              spellCheck={false}
              rows={9}
              onChange={(event) => setDocument(event.target.value)}
              placeholder='{"revision":"v1","formats":[...]}'
              className="mt-2 w-full rounded-panel border border-rule bg-interactive px-3 py-2 text-meta outline-none focus:border-accent"
            />
            {parsed.error ? (
              <p role="alert" className="mt-2 text-meta text-danger">
                {parsed.error}
              </p>
            ) : null}
            {fetchDocument.error ? (
              <p role="alert" className="mt-2 text-meta text-danger">
                {messageFor(fetchDocument.error)}
              </p>
            ) : null}
            {fetchDocument.data && fetchDocument.data.failed.length > 0 ? (
              <p role="status" className="mt-2 text-meta text-warning">
                {t("desiredState.entriesCouldNotBeFetched", { length: fetchDocument.data.failed.length, map: fetchDocument.data.failed
                  .slice(0, 3)
                  .map((entry) => `${entry.url} (${entry.error})`)
                  .join("; ") })}
              </p>
            ) : null}
            <div className="mt-3 flex flex-wrap gap-2">
              {source.url ? (
                <Button
                  disabled={fetchDocument.isPending}
                  title={t("desiredState.fetchTheDefinitionsFromThis")}
                  onClick={() => fetchDocument.mutate()}
                >
                  {fetchDocument.isPending ? t("desiredState.fetching") : t("desiredState.fetchFromSourceUrl")}
                </Button>
              ) : null}
              <Button
                disabled={!parsed.value || preview.isPending || previewDisabled}
                title={previewDisabled ? previewDisabledReason : undefined}
                onClick={() => parsed.value && preview.mutate(parsed.value)}
              >
                {preview.isPending ? t("desiredState.previewing") : t("desiredState.previewChanges")}
              </Button>
              <Button
                variant="primary"
                disabled={syncDisabled}
                title={syncReason}
                onClick={() => parsed.value && sync.mutate(parsed.value)}
              >
                {sync.isPending
                  ? t("desiredState.applying")
                  : observe
                    ? t("desiredState.syncDeniedInObserve")
                    : t("desiredState.applyPreviewedSync")}
              </Button>
            </div>
            {!previewIsFresh && preview.data ? (
              <p className="mt-2 text-meta text-warning">{t("desiredState.theDocumentOrPinChanged")}</p>
            ) : null}
            {preview.isError || sync.isError || pin.isError ? (
              <p role="alert" className="mt-2 text-meta text-danger">
                {messageFor(preview.error ?? sync.error ?? pin.error)}
              </p>
            ) : null}
          </div>
        </div>

        {preview.data ? (
          <div className="mt-5 border-t border-rule pt-4" aria-live="polite">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-meta text-ink-3">
                {preview.data.fromRevision ?? t("desiredState.never")} → {preview.data.toRevision ?? t("desiredState.unpinned2")}
              </span>
              {SYNC_ACTIONS.filter((action) => preview.data.summary[action] > 0).map((action) => (
                <StateChip key={action} tone={ACTION_TONE[action]}>
                  {preview.data.summary[action]} {statusLabel(action)}
                </StateChip>
              ))}
            </div>
            <p className="mt-2 break-all font-mono text-meta text-ink-3">{t("desiredState.contentSha256", { contentHash: preview.data.contentHash })}
            </p>
            <div className="mt-3">
              {preview.data.entries.slice(0, 50).map((entry) => (
                <LedgerRow
                  key={`${entry.action}:${entry.name}`}
                  state={<StateChip tone={ACTION_TONE[entry.action]}>{entry.action}</StateChip>}
                >
                  <p className="text-ui font-medium">{entry.name}</p>
                  <p className="text-meta text-ink-3">{entry.reason}</p>
                  {entry.externalId || entry.fields?.length ? (
                    <p className="mt-1 text-meta text-ink-3">
                      {entry.externalId ? t("desiredState.upstream", { externalId: entry.externalId }) : t("desiredState.localIdentity")}
                      {entry.fields?.length ? t("desiredState.fields", { fields: entry.fields.join(", ") }) : ""}
                    </p>
                  ) : null}
                </LedgerRow>
              ))}
              {preview.data.entries.length > 50 ? (
                <p className="pt-3 text-meta text-ink-3">{t("desiredState.showing50OfChangesThe", { length: preview.data.entries.length })}</p>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </details>
  );
}

export function DesiredStatePanel() {
  const qc = useQueryClient();
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const adminVerified = isAdmin && !session.isPending && !session.isError;
  const [showInSync, setShowInSync] = useState(false);
  const [addingSource, setAddingSource] = useState(false);

  useEffect(() => {
    if (adminVerified) return;
    // These responses are administrator-only. Removing them on every unverified/non-admin state
    // prevents a previous administrator's source metadata from surviving an auth-role transition.
    qc.removeQueries({ queryKey: ["policy", "desired-state"], exact: true });
    qc.removeQueries({ queryKey: ["policy", "sources"], exact: true });
  }, [adminVerified, qc]);

  const state = useQuery({
    queryKey: ["policy", "desired-state"],
    queryFn: getDesiredState,
    enabled: adminVerified,
  });
  const sources = useQuery({
    queryKey: ["policy", "sources"],
    queryFn: getPolicySources,
    enabled: adminVerified,
  });
  const observe = useQuery({
    queryKey: ["operations-observe"],
    queryFn: getObserveStatus,
    enabled: adminVerified,
  });
  const invalidate = async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["policy", "desired-state"] }),
      qc.invalidateQueries({ queryKey: ["policy", "sources"] }),
    ]);
  };
  const setMode = useMutation({
    mutationFn: (body: {
      name: string;
      mode: "managed" | "override" | "ignored";
      reason?: string;
    }) => setDesiredStateMode(body.name, body.mode, body.reason ?? null),
    onSettled: invalidate,
  });
  const acceptDrift = useMutation({
    mutationFn: acceptDesiredStateDrift,
    onSettled: invalidate,
  });

  const observing = observe.data?.observe === true;
  const adminAccessUnavailable = !adminVerified;
  const adminDisabledReason =
    !isAdmin && !session.isPending && !session.isError
      ? t("desiredState.administratorAccessIsRequiredTo")
      : t("desiredState.administratorAccessCouldNotBe");
  const effectsDisabled =
    adminAccessUnavailable || observing || observe.isPending || observe.isError;
  const disabledReason =
    !isAdmin && !session.isPending && !session.isError
      ? t("desiredState.administratorAccessIsRequiredTo2")
      : observing
        ? t("ux.observe.mutationsDenied")
        : session.isError || observe.isError
          ? t("desiredState.runtimeEffectStateIsUnavailable")
          : t("desiredState.checkingAdministratorAccessAndRuntime");

  if (!adminVerified) {
    const accessTitle = session.isPending
      ? t("desiredState.checkingAdministratorAccess")
      : session.isError
        ? t("desiredState.administratorAccessUnavailable")
        : t("desiredState.administratorAccessRequired");
    const accessDescription = session.isPending
      ? t("desiredState.desiredStateSourceMetadataRemains")
      : session.isError
        ? t("desiredState.mediarrCouldNotVerifyAdministrator")
        : t("desiredState.onlyAnAdministratorCanInspect");
    return (
      <Panel title={t("desiredState.desiredState")} description={t("desiredState.versionedPolicySourcesAndDrift")}>
        <EmptyState
          title={accessTitle}
          description={accessDescription}
          action={
            session.isError ? (
              <Button onClick={() => void session.refetch()}>{t("desiredState.retryAccessCheck")}</Button>
            ) : undefined
          }
        />
      </Panel>
    );
  }

  const items = state.data?.items ?? [];
  const counts = state.data?.counts ?? {};
  const differing = items.filter((item) => item.status !== "IN_SYNC");
  const inSync = items.filter((item) => item.status === "IN_SYNC");
  const shown = [...(showInSync ? items : differing)].sort(
    (left, right) =>
      ORDER.indexOf(left.status) - ORDER.indexOf(right.status) ||
      left.name.localeCompare(right.name)
  );

  return (
    <div className="space-y-4">
      <Panel
        title={t("desiredState.policySources")}
        description={t("desiredState.configureASourcePinA")}
      >
        {observing ? (
          <p className="mb-3 border-l-4 border-warning bg-warning/10 px-3 py-2 text-meta text-warning">{t("desiredState.shadowObserveSourceDocumentsAnd")}</p>
        ) : null}
        <div className="flex justify-end">
          <Button
            onClick={() => setAddingSource((value) => !value)}
            disabled={effectsDisabled}
            title={effectsDisabled ? disabledReason : undefined}
          >
            {addingSource ? t("desiredState.closeSourceForm") : t("desiredState.addPolicySource")}
          </Button>
        </div>
        {addingSource ? (
          <SourceCreateForm
            effectsDisabled={effectsDisabled}
            disabledReason={disabledReason}
            onCreated={() => {
              setAddingSource(false);
              void invalidate();
            }}
            onCancel={() => setAddingSource(false)}
          />
        ) : null}

        {sources.isPending ? (
          <p className="py-6 text-ui text-ink-3">{t("desiredState.loadingPolicySources")}</p>
        ) : null}
        {sources.isError ? (
          <div className="py-5">
            <p role="alert" className="text-ui text-danger">
              {messageFor(sources.error)}
            </p>
            <Button className="mt-3" onClick={() => void sources.refetch()}>{t("desiredState.retry")}</Button>
          </div>
        ) : null}
        {!sources.isPending && !sources.isError && sources.data?.sources.length === 0 ? (
          <EmptyState
            title={t("desiredState.noPolicySourceConfigured")}
            description={t("desiredState.addAVersionedPolicySource")}
            action={
              <Button
                variant="primary"
                onClick={() => setAddingSource(true)}
                disabled={effectsDisabled}
                title={effectsDisabled ? disabledReason : undefined}
              >{t("desiredState.addYourFirstSource")}</Button>
            }
          />
        ) : null}
        {sources.data?.sources.map((source) => (
          <PolicySourceManager
            key={source.id}
            source={source}
            observe={observing}
            effectsDisabled={effectsDisabled}
            disabledReason={disabledReason}
            previewDisabled={adminAccessUnavailable}
            previewDisabledReason={adminDisabledReason}
            onChanged={invalidate}
          />
        ))}
      </Panel>

      <Panel
        title={t("desiredState.desiredState")}
        description={t("desiredState.whatTheSourceSaysWhat")}
      >
        <div className="flex flex-wrap items-center gap-2 pb-3">
          {ORDER.filter((status) => (counts[status] ?? 0) > 0).map((status) => (
            <StateChip key={status} tone={STATUS_TONE[status]}>
              {counts[status]} {statusLabel(status)}
            </StateChip>
          ))}
          {inSync.length > 0 ? (
            <Button aria-expanded={showInSync} onClick={() => setShowInSync((value) => !value)}>
              {showInSync ? t("desiredState.hideMatchingItems") : t("desiredState.showMatching", { length: inSync.length })}
            </Button>
          ) : null}
        </div>

        {state.isPending ? (
          <p className="py-6 text-ui text-ink-3">{t("desiredState.computingDesiredState")}</p>
        ) : state.isError ? (
          <div className="py-5">
            <p role="alert" className="text-ui text-danger">
              {messageFor(state.error)}
            </p>
            <Button className="mt-3" onClick={() => void state.refetch()}>{t("desiredState.retry")}</Button>
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            title={t("desiredState.nothingManagedYet")}
            description={t("desiredState.addAPolicySourceAbove")}
            action={
              sources.data?.sources.length === 0 ? (
                <Button
                  onClick={() => setAddingSource(true)}
                  disabled={effectsDisabled}
                  title={effectsDisabled ? disabledReason : undefined}
                >{t("desiredState.addPolicySource")}</Button>
              ) : undefined
            }
          />
        ) : shown.length === 0 ? (
          <p className="py-4 text-center text-ui text-success">{t("desiredState.everythingMatchesItsSource")}</p>
        ) : (
          shown.map((item) => (
            <LedgerRow
              key={item.name}
              state={<StateChip tone={STATUS_TONE[item.status]}>{item.status}</StateChip>}
              metrics={item.revision ?? ""}
            >
              <div className="flex flex-wrap items-center gap-3">
                <div className="min-w-0">
                  <p className="text-ui font-medium">{item.name}</p>
                  <p className="text-meta text-ink-3">
                    {item.sourceName ? `${item.sourceName} · ` : ""}
                    {item.detail}
                  </p>
                  <p className="mt-1 font-mono text-meta text-ink-3">
                    {item.sourceName
                      ? t("desiredState.sourceRevision", { sourceName: item.sourceName, revision: item.revision ?? t("comicsPage.unknown") })
                      : t("desiredState.localProvenance")}
                    {item.externalId ? t("desiredState.upstream2", { externalId: item.externalId }) : ""}
                    {item.mode ? ` · ${item.mode}` : ""}
                    {item.fields.length ? t("desiredState.fields", { fields: item.fields.join(", ") }) : ""}
                  </p>
                </div>
                <span className="ml-auto flex gap-2">
                  {item.status === "DRIFTED" ? (
                    <>
                      <Button
                        onClick={() => acceptDrift.mutate(item.name)}
                        disabled={effectsDisabled || acceptDrift.isPending}
                        title={
                          effectsDisabled
                            ? disabledReason
                            : t("desiredState.treatTheCurrentContentAs")
                        }
                      >{t("desiredState.keepMyVersion")}</Button>
                      <Button
                        onClick={() => setMode.mutate({ name: item.name, mode: "managed" })}
                        disabled={effectsDisabled || setMode.isPending}
                        title={
                          effectsDisabled
                            ? disabledReason
                            : t("desiredState.handThisItemBackTo")
                        }
                      >{t("desiredState.handBackToSource")}</Button>
                    </>
                  ) : null}
                  {item.status === "OVERRIDDEN" ? (
                    <Button
                      onClick={() => setMode.mutate({ name: item.name, mode: "managed" })}
                      disabled={effectsDisabled || setMode.isPending}
                      title={effectsDisabled ? disabledReason : undefined}
                    >{t("desiredState.handBackToSource")}</Button>
                  ) : null}
                  {item.status === "MISSING" ? (
                    <Button
                      onClick={() =>
                        setMode.mutate({
                          name: item.name,
                          mode: "ignored",
                          reason: "removed deliberately",
                        })
                      }
                      disabled={effectsDisabled || setMode.isPending}
                      title={
                        effectsDisabled
                          ? disabledReason
                          : t("desiredState.stopTheSourceReAdding")
                      }
                    >{t("desiredState.doNotReAdd")}</Button>
                  ) : null}
                </span>
              </div>
            </LedgerRow>
          ))
        )}
        {setMode.isError || acceptDrift.isError ? (
          <p role="alert" className="mt-3 text-meta text-danger">
            {messageFor(setMode.error ?? acceptDrift.error)}
          </p>
        ) : null}
      </Panel>
    </div>
  );
}

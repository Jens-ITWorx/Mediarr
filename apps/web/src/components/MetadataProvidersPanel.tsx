import { statusLabel } from "../lib/status-catalog.js";
import { cacheFreshPercent } from "../lib/provider-cache.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { confirmDestructive } from "./ConfirmHost.js";
import { confirmThen } from "../lib/confirm-then.js";
import { useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { consumeSensitiveRequest } from "../lib/issued-token.js";
import {
  Button,
  EmptyState,
  FormField,
  LedgerRow,
  Panel,
  StateChip,
  SecretInput,
} from "./ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { missingWithoutCredential } from "../lib/metadata-missing.js";
import { ProviderFallbackOrder } from "./ProviderFallbackOrder.js";
import { PosterPreferenceSettings } from "./PosterPreferenceSettings.js";
import { providerBudgetView, type ProviderGovernance } from "../lib/provider-budget.js";
import { CATEGORY_LABEL, fieldChips } from "../lib/metadata-field-chips.js";

/** ST071: what this provider has actually supplied in the library, as chips. */
function SuppliedFields({ name, fields }: { name: string; fields: string[] | undefined }) {
  if (fields === undefined) return null;
  const { categories, other } = fieldChips(fields);
  return (
    <div className="mt-2" role="group" aria-label={t("st071.label", { name })}>
      {categories.length === 0 && other.length === 0 ? (
        <p className="text-meta text-ink-3">{t("st071.none")}</p>
      ) : (
        <p className="flex flex-wrap items-center gap-1.5 text-meta text-ink-2">
          <span>{t("st071.supplies")}</span>
          {categories.map((category) => (
            <StateChip key={category} tone="info">{t(CATEGORY_LABEL[category])}</StateChip>
          ))}
          {other.length > 0 && <span className="text-ink-3">{t("st071.other", { fields: other.join(", ") })}</span>}
        </p>
      )}
    </div>
  );
}

/** ST069: the minute's background requests against the provider budget, with any backoff. */
function ProviderBudgetBar({
  providerKey,
  name,
  governance,
}: {
  providerKey: string;
  name: string;
  governance: ProviderGovernance;
}) {
  const view = providerBudgetView(governance);
  const id = `provider-budget-${providerKey}`;
  return (
    <div className="mt-3">
      <p id={id} className="text-meta text-ink-2">
        {view.kind === "metered"
          ? t("st069.metered", { name, used: view.used, limit: view.limit })
          : t("st069.unmetered", { name, used: view.used })}
      </p>
      {view.kind === "metered" && (
        <meter aria-labelledby={id} min={0} max={view.limit} high={view.limit * 0.8} optimum={0} value={Math.min(view.used, view.limit)} className="block h-3 w-full max-w-md" />
      )}
      <p className={`text-meta ${view.kind === "metered" && view.level === "full" ? "text-warning" : "text-ink-3"}`}>
        {view.backoffSeconds > 0
          ? t("st069.backoff", { seconds: view.backoffSeconds })
          : t("st069.reset")}
      </p>
    </div>
  );
}

interface CredentialStatus {
  key: string;
  configured: boolean;
  source: "store" | "env" | null;
}

interface MetadataProvider {
  key: string;
  displayName: string;
  domains: string[];
  homepage: string;
  attribution: string;
  usage: {
    access: "keyless-public" | "requires-own-credential";
    attributionRequired: boolean;
    commercialUse: string;
    cachingRecommended: boolean;
    velocitySensitivity: string;
    termsUrl?: string;
    usageNotice: string;
  };
  credentialKeys: string[];
  optionalCredentialKeys?: string[];
  requiresCredential: boolean;
  credentialConfigured: boolean;
  enabled: boolean;
  credentialStatus: CredentialStatus[];
  governance: {
    foregroundLastMinute: number;
    backgroundLastMinute: number;
    backgroundBudget: number;
    backoffMs: number;
  };
  cache: { entries: number; fresh: number };
  health: {
    lastOkAt: string | null;
    lastError: string | null;
    lastLatencyMs: number | null;
    breakerOpen: boolean;
  } | null;
}

function ProviderCredentialForm({
  provider,
  effectsDisabled,
  saveDisabled,
  disabledReason,
}: {
  provider: MetadataProvider;
  effectsDisabled: boolean;
  saveDisabled: boolean;
  disabledReason: string;
}) {
  const qc = useQueryClient();
  const isArtworkProvider = provider.key === "tmdb" || provider.key === "tvdb";
  const supportsObserveSetup = isArtworkProvider || provider.key === "comicvine";
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  // The mutation function closes over this stable ref, never over a render that contains raw keys.
  // consumeSensitiveRequest clears the slot before the request promise can be retained by TanStack.
  const pendingCredentialSave = useRef<Record<string, string> | null>(null);
  const save = useMutation({
    mutationFn: () =>
      consumeSensitiveRequest(pendingCredentialSave, (credentials) =>
        api<{ jobId?: string | null }>(
          supportsObserveSetup
            ? `/metadata/artwork-credentials/${encodeURIComponent(provider.key)}`
            : `/metadata/providers/${encodeURIComponent(provider.key)}/credentials`,
          {
            method: "PUT",
            body: JSON.stringify({ secrets: credentials }),
          }
        )
      ),
    onSuccess: async () => {
      setSecrets({});
      await qc.invalidateQueries({ queryKey: ["metadata-providers"] });
    },
    onSettled: () => {
      pendingCredentialSave.current = null;
    },
  });
  const clear = useMutation({
    mutationFn: () =>
      api(`/metadata/providers/${encodeURIComponent(provider.key)}/credentials`, {
        method: "DELETE",
      }),
    onSuccess: async () => qc.invalidateQueries({ queryKey: ["metadata-providers"] }),
  });
  const hasInput = Object.values(secrets).some((value) => value.trim().length > 0);
  const hasStoredCredential = provider.credentialStatus.some((status) => status.source === "store");

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!hasInput || saveDisabled || save.isPending) return;
    pendingCredentialSave.current = Object.fromEntries(
      Object.entries(secrets).filter(([, value]) => value.trim().length > 0)
    );
    save.mutate();
  };

  return (
    <form onSubmit={submit} className="mt-4 border-t border-rule pt-4">
      <div className="grid gap-3 sm:grid-cols-2">
        {provider.credentialStatus.map((status) => (
          <FormField
            key={status.key}
            label={status.key === "TVDB_PIN" ? t("metadataProvidersPanel.subscriberPinUserSupportedKeys") : status.key}
            htmlFor={`metadata-${provider.key}-${status.key}`}
            hint={
              status.configured
                ? t("metadataProvidersPanel.credentialConfiguredViaLeaveBlank", { source: status.source })
                : provider.optionalCredentialKeys?.includes(status.key)
                  ? t("metadataProvidersPanel.requiredOnlyForAUser")
                  : t("metadataProvidersPanel.enterTheCredentialSuppliedBy")
            }
          >
            <SecretInput
              id={`metadata-${provider.key}-${status.key}`}
              autoComplete="off"
              value={secrets[status.key] ?? ""}
              placeholder={status.configured ? t("metadataProvidersPanel.storedUnchanged") : t("metadataProvidersPanel.notConfigured")}
              onChange={(event) => {
                save.reset();
                clear.reset();
                setSecrets((current) => ({ ...current, [status.key]: event.target.value }));
              }}
            />
          </FormField>
        ))}
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        <DirtyFormActions dirty={Object.values(secrets).some(value => value.length > 0)} busy={save.isPending} label={provider.key} onCancel={() => { setSecrets({}); save.reset(); }} className="flex flex-wrap gap-2"><Button
          type="submit"
          variant="primary"
          disabled={saveDisabled || !hasInput || save.isPending}
          title={
            saveDisabled
              ? disabledReason
              : !hasInput
                ? t("metadataProvidersPanel.enterACredentialToEnable")
                : undefined
          }
        >
          {save.isPending ? t("metadataProvidersPanel.saving") : t("metadataProvidersPanel.saveCredentials")}
        </Button></DirtyFormActions>
        {hasStoredCredential ? (
          <Button
            variant="danger"
            disabled={effectsDisabled || clear.isPending}
            title={effectsDisabled ? disabledReason : undefined}
            onClick={() =>
              void confirmThen(
                (question) => confirmDestructive(question, { confirmLabel: t("metadataProvidersPanel.removeStoredCredentials") }),
                t("metadataProvidersPanel.removeCredentialsQuestion", { name: provider.displayName }),
                () => clear.mutate()
              )
            }
          >{t("metadataProvidersPanel.removeStoredCredentials")}</Button>
        ) : null}
      </div>
      {!hasInput && !save.isSuccess ? (
        <p className="mt-2 text-meta text-ink-2">{t("metadataProvidersPanel.enterACredentialToEnable2")}</p>
      ) : null}
      {saveDisabled ? <p className="mt-2 text-meta text-ink-2">{disabledReason}</p> : null}
      {save.isSuccess ? (
        <p role="status" className="mt-2 text-meta text-ink-2">
          {isArtworkProvider
            ? save.data.jobId
              ? t("metadataProvidersPanel.credentialsSavedArtworkEnrichmentIs")
              : t("metadataProvidersPanel.credentialsSavedAddTheApi")
            : provider.key === "comicvine"
              ? t("metadataProvidersPanel.credentialsSavedAndAvailableFor")
              : t("metadataProvidersPanel.credentialsSaved")}
        </p>
      ) : null}
      {save.isError || clear.isError ? (
        <p role="alert" className="mt-2 text-meta text-danger">
          {(save.error ?? clear.error) instanceof Error
            ? (save.error ?? clear.error)?.message
            : t("metadataProvidersPanel.theCredentialRequestFailed")}
        </p>
      ) : null}
    </form>
  );
}

/** ST070: how much of the cache is still fresh, and emptying the cache of this one provider. */
function ProviderCacheControl({
  providerKey,
  name,
  cache,
  disabled,
  disabledReason,
}: {
  providerKey: string;
  name: string;
  cache: { entries: number; fresh: number };
  disabled: boolean;
  disabledReason: string;
}) {
  const qc = useQueryClient();
  const clear = useMutation({
    mutationFn: () => api<{ removed: number }>(`/metadata/providers/${encodeURIComponent(providerKey)}/cache/clear`, { method: "POST" }),
    onSuccess: async () => qc.invalidateQueries({ queryKey: ["metadata-providers"] }),
  });
  const percent = cacheFreshPercent(cache);
  return (
    <div className="mt-3">
      <div className="flex flex-wrap items-center gap-2 text-meta text-ink-2">
        <span>{percent === null ? t("providerCache.empty") : t("providerCache.fresh", { percent, fresh: cache.fresh, entries: cache.entries })}</span>
        {cache.entries > 0 ? (
          <Button
            variant="ghost"
            disabled={disabled || clear.isPending}
            onClick={() =>
              void confirmThen(
                (question) => confirmDestructive(question, { confirmLabel: t("providerCache.clear", { name }) }),
                t("providerCache.clearQuestion", { name }),
                () => clear.mutate()
              )
            }
          >
            {clear.isPending ? t("providerCache.clearing") : t("providerCache.clear", { name })}
          </Button>
        ) : null}
      </div>
      {percent !== null ? (
        <meter aria-label={t("providerCache.fresh", { percent, fresh: cache.fresh, entries: cache.entries })} min={0} max={100} low={30} optimum={100} value={percent} className="mt-1 block h-3 w-full max-w-md" />
      ) : null}
      {cache.entries > 0 ? <p className="mt-1 text-meta text-ink-3">{t("providerCache.warning")}</p> : null}
      {disabled && cache.entries > 0 ? <p className="mt-1 text-meta text-ink-3">{disabledReason}</p> : null}
      {clear.isSuccess ? <p role="status" className="mt-1 text-meta text-ink-2">{t("providerCache.cleared", { count: clear.data.removed })}</p> : null}
      {clear.isError ? <p role="alert" className="mt-1 text-meta text-danger">{clear.error.message}</p> : null}
    </div>
  );
}

/** Descriptor-driven provider administration; no provider name is hard-coded in the UI. */
export function MetadataProvidersPanel() {
  const session = useSession();
  const providers = useQuery({
    queryKey: ["metadata-providers"],
    queryFn: () => api<{ providers: MetadataProvider[] }>("/metadata/providers"),
    refetchInterval: 10_000,
  });
  const observe = useObserveMode();
  const isAdmin = session.data?.user.role === "admin";
  const supplied = useQuery({
    queryKey: ["metadata-providers", "fields"],
    enabled: isAdmin,
    staleTime: 5 * 60_000,
    queryFn: () => api<{ fields: Record<string, string[]> }>("/metadata/providers/fields"),
  });
  const effectsDisabled =
    !isAdmin || observe.isPending || observe.isError || observe.data?.observe === true;
  const disabledReason = !isAdmin
    ? t("metadataProvidersPanel.administratorAccessIsRequiredTo")
    : observe.data?.observe
      ? t("ux.observe.mutationsDenied")
      : t("metadataProvidersPanel.runtimeEffectStateMustBe");

  return (
    <section id="metadata-providers" className="scroll-mt-6">
      <Panel
        title={t("metadataProvidersPanel.metadataProviders")}
        description={t("metadataProvidersPanel.capabilitiesProvenanceObligationsLiveBud")}
      >
        <PosterPreferenceSettings />
        {observe.data?.observe ? (
          <p className="mb-4 border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui">{t("metadataProvidersPanel.shadowObserveIsActiveTmdb")}</p>
        ) : null}
        {providers.isPending ? (
          <p className="py-6 text-ui text-ink-3">{t("metadataProvidersPanel.loadingMetadataProviders")}</p>
        ) : providers.isError ? (
          <p role="alert" className="py-6 text-ui text-danger">
            {providers.error.message}
          </p>
        ) : providers.data.providers.length === 0 ? (
          <EmptyState
            title={t("metadataProvidersPanel.noMetadataProvidersRegistered")}
            description={t("metadataProvidersPanel.theRuntimeProviderRegistryIs")}
          />
        ) : (
          <div className="space-y-4">
            <ProviderFallbackOrder
              providers={providers.data.providers}
              disabled={effectsDisabled}
              disabledReason={disabledReason}
            />
            {providers.data.providers.map((provider) => (
              <article
                key={provider.key}
                className="rounded-panel border border-rule bg-canvas p-4"
              >
                <div className="flex flex-wrap items-start gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-ui font-semibold">{provider.displayName}</h3>
                      <StateChip
                        tone={
                          provider.health?.breakerOpen
                            ? "danger"
                            : provider.enabled
                              ? "success"
                              : "neutral"
                        }
                      >
                        {provider.health?.breakerOpen
                          ? t("metadataProvidersPanel.circuitOpen")
                          : provider.enabled
                            ? t("metadataProvidersPanel.enabled")
                            : t("metadataProvidersPanel.notConfigured2")}
                      </StateChip>
                    </div>
                    <p className="mt-1 text-meta leading-relaxed text-ink-2">
                      {provider.usage.usageNotice}
                    </p>
                    {missingWithoutCredential(provider.key, provider.credentialStatus, provider.optionalCredentialKeys) && (
                      // ST068: the concrete feature that is off until a credential is saved
                      <p className="mt-1 text-meta text-warning">
                        {missingWithoutCredential(provider.key, provider.credentialStatus, provider.optionalCredentialKeys)}
                      </p>
                    )}
                    {supplied.data && <SuppliedFields name={provider.displayName} fields={supplied.data.fields[provider.key] ?? []} />}
                    <p className="mt-2 text-meta text-ink-3">
                      {t("metadataProvidersPanel.velocity", { domains: provider.domains.join(" · "), commercialUse: statusLabel(provider.usage.commercialUse), velocitySensitivity: statusLabel(provider.usage.velocitySensitivity) })}
                    </p>
                  </div>
                  <a
                    href={provider.usage.termsUrl ?? provider.homepage}
                    target="_blank"
                    rel="noreferrer"
                    className="text-meta text-ink-2 underline decoration-rule underline-offset-2 hover:decoration-accent"
                  >{t("metadataProvidersPanel.providerTerms")}</a>
                </div>

                <div className="mt-3 grid gap-2 sm:grid-cols-3">
                  <LedgerRow metrics={String(provider.cache.fresh)}>
                    <span className="text-meta text-ink-2">{t("metadataProvidersPanel.freshCached", { entries: provider.cache.entries })}</span>
                  </LedgerRow>
                  <LedgerRow
                    metrics={`${provider.governance.foregroundLastMinute}/${provider.governance.backgroundLastMinute}`}
                  >
                    <span className="text-meta text-ink-2">{t("metadataProvidersPanel.foregroundBackgroundMin")}</span>
                  </LedgerRow>
                  <LedgerRow
                    metrics={
                      provider.health?.lastLatencyMs != null
                        ? `${provider.health.lastLatencyMs} ms`
                        : "—"
                    }
                  >
                    <span className="text-meta text-ink-2">
                      {provider.health?.lastOkAt
                        ? t("metadataProvidersPanel.lastOk", { formatDateTime: formatDateTime(provider.health.lastOkAt) })
                        : t("metadataProvidersPanel.notContacted")}
                    </span>
                  </LedgerRow>
                </div>

                <ProviderBudgetBar providerKey={provider.key} name={provider.displayName} governance={provider.governance} />
                <ProviderCacheControl providerKey={provider.key} name={provider.displayName} cache={provider.cache} disabled={effectsDisabled} disabledReason={disabledReason} />

                {provider.health?.lastError ? (
                  <p className="mt-2 text-meta text-danger">{t("metadataProvidersPanel.lastError", { lastError: provider.health.lastError })}
                  </p>
                ) : null}
                <p className="mt-3 text-meta text-ink-3">{provider.attribution}</p>

                {provider.credentialKeys.length > 0 ? (
                  <ProviderCredentialForm
                    provider={provider}
                    effectsDisabled={effectsDisabled}
                    saveDisabled={
                      provider.key === "tmdb" ||
                      provider.key === "tvdb" ||
                      provider.key === "comicvine"
                        ? !isAdmin
                        : effectsDisabled
                    }
                    disabledReason={disabledReason}
                  />
                ) : (
                  <p className="mt-3 border-t border-rule pt-3 text-meta text-ink-3">{t("metadataProvidersPanel.publicKeylessProviderNoCredential")}</p>
                )}
              </article>
            ))}
          </div>
        )}
      </Panel>
    </section>
  );
}

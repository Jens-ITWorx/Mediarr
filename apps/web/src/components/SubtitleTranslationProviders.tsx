import { DirtyFormActions } from "./DirtyFormActions.js";
import { useState } from "react";
import { formatDateTime } from "../lib/format.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { Button, SectionLabel, StateChip, TextInput, type StateTone } from "./ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { confirmDestructive } from "./ConfirmHost.js";

interface TranslationHealth {
  ok: boolean;
  checkedAt: string;
  detail: string;
  languages?: number;
  sourceLanguage?: string;
  targetLanguage?: string;
}

interface TranslationProvider {
  id: string;
  name: string;
  kind: "libretranslate";
  enabled: boolean;
  priority: number;
  settings: { baseUrl?: string; apiKey?: string };
  credentialPresent: boolean;
  health: TranslationHealth | null;
  lastHealthAt: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
}

interface Draft {
  name: string;
  baseUrl: string;
  apiKey: string;
  enabled: boolean;
  priority: string;
}

const blank = (): Draft => ({ name: "", baseUrl: "", apiKey: "", enabled: true, priority: "0" });
const toDraft = (provider: TranslationProvider): Draft => ({
  name: provider.name,
  baseUrl: provider.settings.baseUrl ?? "",
  apiKey: provider.settings.apiKey ?? "",
  enabled: provider.enabled,
  priority: String(provider.priority),
});

function payload(draft: Draft) {
  const name = draft.name.trim();
  if (!name || name.length > 80) throw new Error(t("subtitleTranslationProviders.providerNameMustContain1"));
  const baseUrl = draft.baseUrl.trim();
  if (!baseUrl || baseUrl.length > 2048)
    throw new Error(t("subtitleTranslationProviders.enterAValidEndpointUrl"));
  try {
    const url = new URL(baseUrl);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash)
      throw new Error();
  } catch {
    throw new Error(t("subtitleTranslationProviders.useAnHttpSEndpoint"));
  }
  const priority = Number(draft.priority);
  if (!Number.isInteger(priority) || priority < 0 || priority > 1000)
    throw new Error(t("subtitleTranslationProviders.priorityMustBeAWhole"));
  if (draft.apiKey.length > 1024) throw new Error(t("subtitleTranslationProviders.apiKeyMustBeAt"));
  return {
    name,
    baseUrl,
    // Empty is meaningful on update: it removes an optional credential. The redaction marker is
    // still passed through so the service can retain a stored key when an operator leaves it alone.
    apiKey: draft.apiKey,
    enabled: draft.enabled,
    priority,
  };
}

function timestamp(value: string | null): string {
  return value ? formatDateTime(value) : "never";
}

function healthTone(provider: TranslationProvider): StateTone {
  if (!provider.enabled) return "neutral";
  if (!provider.health) return "warning";
  return provider.health.ok ? "success" : "danger";
}

/** Configures the explicit endpoint that receives subtitle dialogue for machine translation. */
export function SubtitleTranslationProviders() {
  const qc = useQueryClient();
  const session = useSession();
  const providers = useQuery({
    queryKey: ["subtitle-translation-providers"],
    queryFn: () => api<{ providers: TranslationProvider[] }>("/subtitles/translation/providers"),
  });
  const observe = useObserveMode({ enabled: session.data?.user.role === "admin" });
  const canMutate =
    session.data?.user.role === "admin" && observe.isSuccess && !observe.data.observe;
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(blank);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = () => qc.invalidateQueries({ queryKey: ["subtitle-translation-providers"] });
  const save = useMutation({
    mutationFn: async () => {
      if (!canMutate) throw new Error(t("subtitleTranslationProviders.anAdministratorOutsideObserveMode"));
      const body = payload(draft);
      if (editingId) {
        await api(`/subtitles/translation/providers/${editingId}`, {
          method: "PUT",
          body: JSON.stringify(body),
        });
        return "updated" as const;
      }
      await api<{ id: string }>("/subtitles/translation/providers", {
        method: "POST",
        body: JSON.stringify(body),
      });
      return "created" as const;
    },
    onSuccess: (result) => {
      setEditingId(null);
      setDraft(blank());
      setError(null);
      setNotice(
        result === "created" ? t("residual.translation_provider_added_6bc766") : t("residual.translation_provider_updated_77c174")
      );
      void refresh();
    },
    onError: (value: Error) => setError(value.message),
  });
  const test = useMutation({
    mutationFn: (id: string) =>
      api<TranslationHealth>(`/subtitles/translation/providers/${id}/test`, { method: "POST" }),
    onSuccess: (health) => {
      setError(null);
      setNotice(
        t("residual.connection_verified_value0_117e4a", { value0: health.languages ? t("residual.value0_languages_available_325bea", { value0: health.languages }) : "" })
      );
      void refresh();
    },
    onError: (value: Error) => setError(value.message),
  });
  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      api(`/subtitles/translation/providers/${id}`, {
        method: "PUT",
        body: JSON.stringify({ enabled }),
      }),
    onSuccess: (_, input) => {
      setError(null);
      setNotice(input.enabled ? t("residual.translation_provider_enabled_8dc354") : t("residual.translation_provider_disabled_e47c9d"));
      void refresh();
    },
    onError: (value: Error) => setError(value.message),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/subtitles/translation/providers/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      if (editingId) {
        setEditingId(null);
        setDraft(blank());
      }
      setError(null);
      setNotice(t("residual.translation_provider_removed_existing_subtitle_files_8b7456"));
      void refresh();
    },
    onError: (value: Error) => setError(value.message),
  });
  const busy = save.isPending || test.isPending || toggle.isPending || remove.isPending;

  function edit(provider: TranslationProvider | null) {
    setEditingId(provider?.id ?? null);
    setDraft(provider ? toDraft(provider) : blank());
    setError(null);
    setNotice(null);
  }

  return (
    <section className="mt-4 space-y-4 rounded-control border border-rule bg-interactive p-3">
      <div>
        <SectionLabel>{t("subtitleTranslationProviders.translationProviders")}</SectionLabel>
        <p className="text-sm text-ink-2">{t("subtitleTranslationProviders.addTheLibretranslateEndpointThat")}</p>
      </div>
      {providers.isPending && <p role="status">{t("subtitleTranslationProviders.loadingTranslationProviders")}</p>}
      {providers.isError && (
        <div role="alert" className="space-y-2 text-sm">
          <p className="text-danger">{t("subtitleTranslationProviders.couldNotLoadTranslationProviders", { message: (providers.error as Error).message })}
          </p>
          <Button disabled={providers.isFetching} onClick={() => void providers.refetch()}>
            {providers.isFetching
              ? t("subtitleTranslationProviders.retryingTranslationProviders")
              : t("subtitleTranslationProviders.retryTranslationProviders")}
          </Button>
        </div>
      )}
      <div className="space-y-3">
        {providers.data?.providers.map((provider) => (
          <article key={provider.id} className="rounded-control border border-rule bg-canvas p-3">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{provider.name}</span>
                  <StateChip tone={healthTone(provider)}>
                    {!provider.enabled
                      ? t("subtitleTranslationProviders.disabled")
                      : provider.health?.ok
                        ? t("subtitleTranslationProviders.connected")
                        : provider.health
                          ? t("subtitleTranslationProviders.needsAttention")
                          : t("subtitleTranslationProviders.notTested")}
                  </StateChip>
                  <StateChip tone={provider.credentialPresent ? "success" : "neutral"}>
                    {provider.credentialPresent ? t("subtitleTranslationProviders.apiKeySet") : t("subtitleTranslationProviders.noApiKey")}
                  </StateChip>
                </div>
                <p className="mt-1 break-all text-xs text-ink-3">
                  {t("subtitleTranslationProviders.priority", { baseUrl: provider.settings.baseUrl ?? t("residual.endpoint_unavailable_9f41cd"), priority: provider.priority })}
                </p>
                {provider.health && (
                  <p className="mt-2 text-sm text-ink-2">{provider.health.detail}</p>
                )}
                {provider.lastError && (
                  <p role="alert" className="mt-2 text-sm text-danger">{t("subtitleTranslationProviders.lastFailure", { lastError: provider.lastError })}
                  </p>
                )}
                <p className="mt-2 text-xs text-ink-3">{t("subtitleTranslationProviders.lastSuccessLastFailure", { timestamp: timestamp(provider.lastSuccessAt), timestamp2: timestamp(provider.lastFailureAt), value: provider.consecutiveFailures > 0
                    ? t("residual.value0_consecutive_failure_s_f8aa33", { value0: provider.consecutiveFailures })
                    : "" })}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button disabled={!canMutate || busy} onClick={() => edit(provider)}>{t("subtitleTranslationProviders.edit")}</Button>
                <Button
                  disabled={!canMutate || !provider.enabled || busy}
                  onClick={() => test.mutate(provider.id)}
                >
                  {test.isPending ? t("subtitleTranslationProviders.testing") : t("subtitleTranslationProviders.testConnection")}
                </Button>
                <Button
                  disabled={!canMutate || busy}
                  onClick={() => toggle.mutate({ id: provider.id, enabled: !provider.enabled })}
                >
                  {provider.enabled ? t("subtitleTranslationProviders.disable") : t("subtitleTranslationProviders.enable")}
                </Button>
                <Button
                  variant="danger"
                  disabled={!canMutate || busy}
                  onClick={async () => {
                    if (
                      (await confirmDestructive(
                        t("subtitleTranslationProviders.removeTranslationProviderExistingSubtitl", { name: provider.name })
                      ))
                    )
                      remove.mutate(provider.id);
                  }}
                >{t("subtitleTranslationProviders.remove")}</Button>
              </div>
            </div>
          </article>
        ))}
      </div>
      {providers.isSuccess && providers.data.providers.length === 0 && (
        <p className="text-sm text-ink-3">{t("subtitleTranslationProviders.noTranslationEndpointIsConfigured")}</p>
      )}
      <form
        className="space-y-3 rounded-control border border-rule bg-raised p-3"
        onSubmit={(event) => {
          event.preventDefault();
          setError(null);
          setNotice(null);
          save.mutate();
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="font-medium">
            {editingId ? t("subtitleTranslationProviders.editTranslationProvider") : t("subtitleTranslationProviders.addTranslationProvider")}
          </h4>
          {editingId && (
            <Button type="button" disabled={busy} onClick={() => edit(null)}>{t("subtitleTranslationProviders.cancelEdit")}</Button>
          )}
        </div>
        <fieldset disabled={!canMutate || busy} className="grid gap-3 sm:grid-cols-2">
          <label className="block">{t("subtitleTranslationProviders.providerName")}<TextInput
              className="mt-1 w-full"
              value={draft.name}
              maxLength={80}
              placeholder={t("subtitleTranslationProviders.homeLibretranslate")}
              onChange={(event) => setDraft((value) => ({ ...value, name: event.target.value }))}
            />
          </label>
          <label className="block">{t("subtitleTranslationProviders.priority2")}<TextInput
              className="mt-1 w-full"
              type="number"
              min="0"
              max="1000"
              step="1"
              value={draft.priority}
              onChange={(event) =>
                setDraft((value) => ({ ...value, priority: event.target.value }))
              }
            />
          </label>
          <label className="block sm:col-span-2">{t("subtitleTranslationProviders.libretranslateEndpoint")}<TextInput
              className="mt-1 w-full"
              value={draft.baseUrl}
              inputMode="url"
              placeholder="https://translate.example.net"
              onChange={(event) => setDraft((value) => ({ ...value, baseUrl: event.target.value }))}
            />
            <span className="mt-1 block text-xs text-ink-3">{t("subtitleTranslationProviders.privateEndpointsMustBeOn")}</span>
          </label>
          <label className="block sm:col-span-2">{t("subtitleTranslationProviders.apiKeyOptional")}<TextInput
              className="mt-1 w-full"
              type="password"
              value={draft.apiKey}
              placeholder={t("subtitleTranslationProviders.optionalForSelfHostedLibretranslate")}
              onChange={(event) => setDraft((value) => ({ ...value, apiKey: event.target.value }))}
            />
            {editingId && (
              <span className="mt-1 block text-xs text-ink-3">{t("subtitleTranslationProviders.leaveTheMaskedValueUnchanged")}</span>
            )}
          </label>
          <label className="flex items-center gap-2 text-sm sm:col-span-2">
            <input
              type="checkbox"
              checked={draft.enabled}
              onChange={(event) =>
                setDraft((value) => ({ ...value, enabled: event.target.checked }))
              }
            />{t("subtitleTranslationProviders.enableThisProviderAfterSaving")}</label>
        </fieldset>
        <DirtyFormActions dirty={JSON.stringify(draft) !== JSON.stringify(providers.data?.providers.find(provider => provider.id === editingId) ? toDraft(providers.data!.providers.find(provider => provider.id === editingId)!) : blank())} revision={JSON.stringify(draft)} busy={busy} label={draft.name || t("subtitleTranslationProviders.saveProvider")} onCancel={() => edit(providers.data?.providers.find(provider => provider.id === editingId) ?? null)} className="flex flex-wrap gap-2"><Button type="submit" disabled={!canMutate || busy}>
          {save.isPending ? t("subtitleTranslationProviders.saving") : editingId ? t("subtitleTranslationProviders.saveProvider") : t("subtitleTranslationProviders.addProvider")}
        </Button></DirtyFormActions>
      </form>
      {!canMutate && (
        <p className="text-sm text-ink-3">{t("subtitleTranslationProviders.observeAllowsProviderStatusInspection")}</p>
      )}
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="text-sm text-success">
          {notice}
        </p>
      )}
    </section>
  );
}

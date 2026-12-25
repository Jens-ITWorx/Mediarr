import { cookieExpiryState, dateTimeLocalToIso } from "../lib/cookie-expiry.js";
import { providerAccountPatch } from "../lib/subtitle-provider-account.js";
import { movePriority, priorityOrder } from "../lib/indexer-admin.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import {
  Button,
  EmptyState,
  SectionLabel,
  StateChip,
  TextInput,
  type StateTone,
  SecretInput,
} from "./ui/index.js";
import { t } from "../i18n/messages.js";
import {
  subtitleProviderActivityLine,
  type SubtitleProviderActivityView,
} from "../lib/subtitle-provider-activity.js";

/** ST073: the last real delivery and the deliveries of the last day, plus the last check. */
function ProviderActivity({ provider }: { provider: Provider }) {
  const line = subtitleProviderActivityLine(provider.activity);
  if (!line) return null;
  const checked = provider.status?.lastCheckedAt;
  return (
    <p className="mt-1 text-meta text-ink-2">
      {line.text}
      {line.title ? ` (${line.title})` : ""}
      {checked ? ` · ${t("subtitleActivity.lastChecked", { when: formatDateTime(checked) })}` : ""}
    </p>
  );
}

/**
 * Subtitle provider management (§31).
 *
 * Rendered entirely from provider DESCRIPTORS — capabilities, auth model, usage terms — so adding a
 * provider never means adding a branch here. The governance fields are shown rather than hidden,
 * because a provider's API terms, its source licence and any commercial rights are three different
 * things and the operator is the one who has to live with them.
 */

interface ProviderCapabilities {
  hashMatching: boolean;
  forcedFlag: boolean;
  hearingImpairedFlag: boolean;
  episodes: boolean;
  movies: boolean;
  formats: string[];
}
interface ProviderUsage {
  velocitySensitivity: "low" | "medium" | "high";
  attributionRequired: boolean;
  commercialUse: "yes" | "no" | "unclear";
  termsUrl: string | null;
  usageNotice: string | null;
}
interface Provider {
  key: string;
  label: string;
  auth: "none" | "api-key" | "username-password";
  keyless: boolean;
  sources: string[];
  capabilities: ProviderCapabilities;
  usage: ProviderUsage;
  defaultPriority: number;
  defaultBaseUrl?: string;
  /** the provider also takes an optional account (OpenSubtitles login) */
  optionalAccount?: boolean;
  configured: boolean;
  enabled: boolean;
  priority: number;
  credentialPresent: boolean;
  /** TODO 186 — admins get the credential-free proxy URL; nobody ever gets the cookie value */
  access?: ProviderAccess;
  status?: ProviderStatus;
  /** ST073, administrators on an up-to-date server only */
  activity?: SubtitleProviderActivityView;
}
interface ProviderAccess {
  proxy: { url?: string | null; authConfigured?: boolean; configured?: boolean } | null;
  /** only whether an account is stored; the username and password are never returned */
  account?: { configured: boolean };
  cookie: {
    configured: boolean;
    updatedAt?: string | null;
    /** ST075: when the pasted cookie stops working, if known */
    expiresAt?: string | null;
    expirySource?: "operator" | "token" | null;
  };
}
interface ProviderStatus {
  state: "ok" | "cooling_down" | "challenge" | "error" | "unknown";
  lastError: string | null;
  lastCheckedAt: string | null;
  cooldownUntil: string | null;
  challenge: { kind: string; detectedAt: string; guidance: string } | null;
}
interface ProviderTestResult {
  ok: boolean;
  outcome: string;
  message: string;
  proxy: { used: boolean; url: string | null };
  cookie: { configured: boolean };
  candidates: number;
  durationMs: number;
}

const CHALLENGE_GUIDANCE = () =>
  t("residual.the_provider_asks_for_a_browser_check_refresh_the_co_9a73b7");

function when(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? iso
    : formatDateTime(iso);
}

/** Cooldown / browser-check state from the shared provider health registry. */
function ProviderAccessStatus({ status }: { status: ProviderStatus | undefined }) {
  if (!status || status.state === "unknown" || status.state === "ok") return null;
  if (status.challenge)
    return (
      <div
        className="mt-2 rounded-control border border-danger/50 bg-danger/10 p-2 text-xs text-ink"
        role="status"
      >
        <StateChip tone="danger">{t("subtitleProviders.browserCheck")}</StateChip>{t("subtitleProviders.mediarrNeverSolvesCaptchasOr", { guidance: status.challenge.guidance || CHALLENGE_GUIDANCE(), when: when(status.challenge.detectedAt), cooldownUntil: status.cooldownUntil && t("residual.paused_until_value0_7e56db", { value0: when(status.cooldownUntil) }) })}</div>
    );
  return (
    <p className="mt-2 text-xs text-ink-2" role="status">
      <StateChip tone="warning">
        {status.state === "cooling_down" ? t("subtitleProviders.coolingDown") : t("subtitleProviders.lastCallFailed")}
      </StateChip>{" "}
      {status.lastError}
      {status.cooldownUntil && t("subtitleProviders.pausedUntil", { when: when(status.cooldownUntil) })}
    </p>
  );
}

const COMMERCIAL_TONE: Record<ProviderUsage["commercialUse"], StateTone> = {
  yes: "success",
  no: "danger",
  unclear: "warning",
};
const VELOCITY_TONE: Record<ProviderUsage["velocitySensitivity"], StateTone> = {
  low: "success",
  medium: "warning",
  high: "danger",
};

function Cap({ on, children }: { on: boolean; children: string }) {
  return <span className={on ? "text-ink-2" : "text-ink-3 line-through"}>{children}</span>;
}

interface SaveRequest {
  clearKey?: boolean;
  clearProxy?: boolean;
  clearAccount?: boolean;
  clearCookie?: boolean;
  clearExpiry?: boolean;
}

/** ST075: the cookie's expiry, loud when it ends within a day; silent when nobody knows it. */
function CookieExpiry({ cookie, chipOnly = false }: { cookie: ProviderAccess["cookie"]; chipOnly?: boolean }) {
  const state = cookieExpiryState(cookie.expiresAt, new Date());
  if (state === "unknown") return chipOnly ? null : <span className="text-ink-3">{t("st075.expiryUnknown")}</span>;
  const at = when(cookie.expiresAt!);
  const chip = (
    <StateChip tone={state === "expired" ? "danger" : state === "soon" ? "warning" : "neutral"}>
      {state === "expired" ? t("st075.expired", { when: at }) : t("st075.expires", { when: at })}
    </StateChip>
  );
  if (chipOnly) return chip;
  return (
    <span>
      {chip} {cookie.expirySource === "token" ? t("st075.fromToken") : t("st075.fromOperator")}
    </span>
  );
}

/**
 * Enable/disable, priority and credential (TODO 181), plus proxy and cookie (TODO 186) for one
 * provider (admin only). Secrets are write-only: the form never receives the stored cookie or the
 * proxy credentials, only whether they are configured.
 */
function ProviderSettings({ provider }: { provider: Provider }) {
  const qc = useQueryClient();
  const [enabled, setEnabled] = useState(provider.enabled);
  const [priority, setPriority] = useState(String(provider.priority));
  const [apiKey, setApiKey] = useState("");
  const storedProxy = provider.access?.proxy?.url ?? "";
  const [proxyUrl, setProxyUrl] = useState(storedProxy);
  const [proxyUser, setProxyUser] = useState("");
  const [proxyPassword, setProxyPassword] = useState("");
  const [accountUser, setAccountUser] = useState("");
  const [accountPassword, setAccountPassword] = useState("");
  const [cookie, setCookie] = useState("");
  const [expiry, setExpiry] = useState("");
  const expiryIso = dateTimeLocalToIso(expiry);
  const save = useMutation({
    mutationFn: (request: SaveRequest) => {
      const proxyChanged =
        proxyUrl.trim() !== storedProxy || proxyUser.trim() !== "" || proxyPassword !== "";
      return api(`/subtitles/providers/${encodeURIComponent(provider.key)}`, {
        method: "PUT",
        body: JSON.stringify({
          enabled: request.clearKey ? false : enabled,
          priority: Number(priority),
          ...(request.clearKey ? { apiKey: "" } : apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          ...(request.clearProxy || (proxyChanged && !proxyUrl.trim())
            ? { proxy: null }
            : proxyChanged
              ? {
                  proxy: {
                    url: proxyUrl.trim(),
                    ...(proxyUser.trim() ? { username: proxyUser.trim() } : {}),
                    ...(proxyPassword ? { password: proxyPassword } : {}),
                  },
                }
              : {}),
          // the account is write-only: sent when typed, null when removed, otherwise kept
          ...providerAccountPatch(accountUser, accountPassword, request.clearAccount === true),
          ...(request.clearCookie
            ? { cookie: "" }
            : cookie.trim()
              ? { cookie: cookie.trim() }
              : {}),
          // ST075: the expiry an admin types; "forget" sends null
          ...(request.clearExpiry
            ? { cookieExpiresAt: null }
            : !request.clearCookie && expiryIso
              ? { cookieExpiresAt: expiryIso }
              : {}),
        }),
      });
    },
    onSuccess: (_data, request) => {
      setApiKey("");
      setCookie("");
      setExpiry("");
      setProxyUser("");
      setProxyPassword("");
      setAccountUser("");
      setAccountPassword("");
      if (request.clearProxy) setProxyUrl("");
      void qc.invalidateQueries({ queryKey: ["subtitles", "providers"] });
    },
  });
  const test = useMutation({
    mutationFn: () =>
      api<ProviderTestResult>(`/subtitles/providers/${encodeURIComponent(provider.key)}/test`, {
        method: "POST",
      }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["subtitles", "providers"] }),
  });
  const validPriority = /^\d{1,3}$/.test(priority) && Number(priority) <= 100;
  const needsKey = provider.auth === "api-key";
  const cookieState = provider.access?.cookie;
  const proxyState = provider.access?.proxy;
  const accountState = provider.access?.account;
  return (
    <details className="mt-2 text-xs">
      <summary className="cursor-pointer text-accent">{t("subtitleProviders.configure", { label: provider.label })}</summary>
      <form
        className="mt-2 flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate({});
        }}
      >
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(event) => setEnabled(event.target.checked)}
            />{t("subtitleProviders.enabled")}</label>
          <label className="flex flex-col gap-1">{t("subtitleProviders.priorityLowerRunsFirst")}<TextInput
              className="w-20"
              inputMode="numeric"
              value={priority}
              onChange={(event) => setPriority(event.target.value)}
            />
          </label>
          {needsKey && (
            <label className="flex flex-col gap-1">
              {provider.credentialPresent ? t("subtitleProviders.replaceApiKey") : t("subtitleProviders.apiKey")}
              <SecretInput
                autoComplete="off"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
              />
            </label>
          )}
        </div>

        {provider.optionalAccount && (
          <fieldset className="flex flex-col gap-2 rounded-control border border-rule-strong p-2">
            <legend className="px-1 text-ink-2">{t("subtitleProviders.accountOptional")}</legend>
            <p className="text-ink-3">{t("subtitleProviders.accountHint", { label: provider.label })}</p>
            <div className="flex flex-wrap items-end gap-3">
              <label className="flex flex-col gap-1">
                {accountState?.configured ? t("subtitleProviders.replaceAccountUsername") : t("subtitleProviders.accountUsername")}
                <TextInput
                  autoComplete="off"
                  value={accountUser}
                  onChange={(event) => setAccountUser(event.target.value)}
                />
              </label>
              <label className="flex flex-col gap-1">{t("subtitleProviders.accountPassword")}<SecretInput
                  autoComplete="new-password"
                  value={accountPassword}
                  onChange={(event) => setAccountPassword(event.target.value)}
                />
              </label>
              {accountState?.configured && (
                <Button
                  type="button"
                  disabled={save.isPending}
                  onClick={() => save.mutate({ clearAccount: true })}
                >{t("subtitleProviders.removeAccount")}</Button>
              )}
            </div>
            <p className="text-ink-2">
              {accountState?.configured ? (
                <StateChip tone="success">{t("subtitleProviders.accountConfigured")}</StateChip>
              ) : (
                <StateChip tone="neutral">{t("subtitleProviders.noAccount")}</StateChip>
              )}
            </p>
          </fieldset>
        )}

        <fieldset className="flex flex-col gap-2 rounded-control border border-rule-strong p-2">
          <legend className="px-1 text-ink-2">{t("subtitleProviders.proxyOptional")}</legend>
          <p className="text-ink-3">{t("subtitleProviders.routeThisProviderThroughAn")}</p>
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex flex-col gap-1">{t("subtitleProviders.proxyUrl")}<TextInput
                className="w-72"
                autoComplete="off"
                placeholder="socks5://host:1080"
                value={proxyUrl}
                onChange={(event) => setProxyUrl(event.target.value)}
              />
            </label>
            <label className="flex flex-col gap-1">
              {proxyState?.authConfigured ? t("subtitleProviders.replaceProxyUsername") : t("subtitleProviders.proxyUsername")}
              <TextInput
                autoComplete="off"
                value={proxyUser}
                onChange={(event) => setProxyUser(event.target.value)}
              />
            </label>
            <label className="flex flex-col gap-1">{t("subtitleProviders.proxyPassword")}<SecretInput
                autoComplete="off"
                value={proxyPassword}
                onChange={(event) => setProxyPassword(event.target.value)}
              />
            </label>
            {proxyState && (
              <Button
                type="button"
                disabled={save.isPending}
                onClick={() => save.mutate({ clearProxy: true })}
              >{t("subtitleProviders.removeProxy")}</Button>
            )}
          </div>
          {proxyState && (
            <p className="text-ink-2">
              <StateChip tone="info">{t("subtitleProviders.proxySet")}</StateChip> {proxyState.url}
              {proxyState.authConfigured ? t("subtitleProviders.credentialsStored") : t("subtitleProviders.noCredentials")}
            </p>
          )}
        </fieldset>

        <fieldset className="flex flex-col gap-2 rounded-control border border-rule-strong p-2">
          <legend className="px-1 text-ink-2">{t("subtitleProviders.cookieOptional")}</legend>
          <p className="text-ink-3">{t("subtitleProviders.whenTheProviderAsksFor", { value: provider.defaultBaseUrl
              ? new URL(provider.defaultBaseUrl).host
              : t("residual.the_provider_s_own_host_f8f343") })}</p>
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex flex-col gap-1">
              {cookieState?.configured ? t("subtitleProviders.replaceCookie") : t("subtitleProviders.cookie")}
              <SecretInput
                className="w-72"
                autoComplete="off"
                value={cookie}
                onChange={(event) => setCookie(event.target.value)}
              />
            </label>
            <label className="flex flex-col gap-1">
              {t("st075.expiresAtLabel")}
              <TextInput
                type="datetime-local"
                value={expiry}
                aria-describedby={`cookie-expiry-${provider.key}-hint`}
                onChange={(event) => setExpiry(event.target.value)}
              />
            </label>
            {cookieState?.configured && (
              <Button
                type="button"
                disabled={save.isPending}
                onClick={() => save.mutate({ clearCookie: true })}
              >{t("subtitleProviders.clearCookie")}</Button>
            )}
            {cookieState?.expiresAt && (
              <Button
                type="button"
                variant="ghost"
                disabled={save.isPending}
                onClick={() => save.mutate({ clearExpiry: true })}
              >{t("st075.forgetExpiry")}</Button>
            )}
          </div>
          <p id={`cookie-expiry-${provider.key}-hint`} className="text-ink-3">{t("st075.expiresAtHint")}</p>
          <p className="text-ink-2">
            {cookieState?.configured ? (
              <>
                <StateChip tone="success">{t("subtitleProviders.cookieConfigured")}</StateChip>
                {cookieState.updatedAt && t("subtitleProviders.lastUpdated", { when: when(cookieState.updatedAt) })}
                {" "}
                <CookieExpiry cookie={cookieState} />
              </>
            ) : (
              <StateChip tone="neutral">{t("subtitleProviders.noCookie")}</StateChip>
            )}
          </p>
        </fieldset>

        <div className="flex flex-wrap items-center gap-3">
          <DirtyFormActions dirty={enabled !== provider.enabled || priority !== String(provider.priority) || proxyUrl !== storedProxy || !!apiKey || !!cookie || !!expiry || !!proxyUser || !!proxyPassword || !!accountUser || !!accountPassword} busy={save.isPending} label={provider.label} onCancel={() => { setEnabled(provider.enabled); setPriority(String(provider.priority)); setProxyUrl(storedProxy); setApiKey(""); setCookie(""); setExpiry(""); setProxyUser(""); setProxyPassword(""); setAccountUser(""); setAccountPassword(""); save.reset(); }} className="flex flex-wrap gap-2"><Button type="submit" disabled={!validPriority || save.isPending}>
            {save.isPending ? t("subtitleProviders.saving") : t("subtitleProviders.saveProvider")}
          </Button></DirtyFormActions>
          {needsKey && provider.credentialPresent && (
            <Button
              type="button"
              disabled={save.isPending}
              onClick={() => save.mutate({ clearKey: true })}
            >{t("subtitleProviders.removeKeyAndDisable")}</Button>
          )}
          {provider.configured && (
            <Button type="button" disabled={test.isPending} onClick={() => test.mutate()}>
              {test.isPending ? t("subtitleProviders.testing") : t("subtitleProviders.testProvider")}
            </Button>
          )}
        </div>
      </form>
      {!validPriority && <p className="mt-1 text-danger">{t("subtitleProviders.priorityIsANumberFrom")}</p>}
      {save.isError && (
        <p className="mt-1 text-danger" role="alert">
          {(save.error as Error).message}
        </p>
      )}
      {save.isSuccess && <p className="mt-1 text-ink-2">{t("subtitleProviders.saved")}</p>}
      {test.isError && (
        <p className="mt-1 text-danger" role="alert">
          {(test.error as Error).message}
        </p>
      )}
      {test.data && (
        <p className={`mt-1 ${test.data.ok ? "text-ink-2" : "text-danger"}`} role="status">
          <StateChip
            tone={
              test.data.ok ? "success" : test.data.outcome === "challenge" ? "danger" : "warning"
            }
          >
            {test.data.outcome.replace(/_/g, " ").toUpperCase()}
          </StateChip>{" "}
          {test.data.message}
          {test.data.proxy.used && t("subtitleProviders.viaProxy")}
          {test.data.cookie.configured && t("subtitleProviders.cookieConfigured2")}
        </p>
      )}
    </details>
  );
}

/** ST074: enabled providers as a ranked list; moving one rewrites only the priorities it needs. */
function SubtitleProviderOrder({ providers, disabled }: { providers: Provider[]; disabled: boolean }) {
  const qc = useQueryClient();
  const enabled = providers.filter((provider) => provider.enabled);
  const rows = enabled.map((provider) => ({ id: provider.key, name: provider.label, priority: provider.priority }));
  const move = useMutation({
    mutationFn: async (writes: { id: string; priority: number }[]) => {
      for (const write of writes)
        await api(`/subtitles/providers/${encodeURIComponent(write.id)}`, {
          method: "PUT",
          body: JSON.stringify({ enabled: true, priority: write.priority }),
        });
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: ["subtitles", "providers"] }),
  });
  if (enabled.length < 2) return null;
  const ordered = priorityOrder(rows);
  return (
    <section aria-labelledby="subtitle-provider-order" className="rounded-panel border border-rule p-3">
      <h3 id="subtitle-provider-order" className="text-sm font-medium text-ink">{t("subtitleOrder.title")}</h3>
      <p className="mt-0.5 text-xs text-ink-3">{t("subtitleOrder.hint")}</p>
      <ol className="mt-2 space-y-1">
        {ordered.map((row, index) => (
          <li key={row.id} className="flex min-w-0 items-center gap-2 text-sm">
            <span className="w-6 shrink-0 text-right tabular-nums text-ink-3">{index + 1}.</span>
            <span className="min-w-0 flex-1 truncate">{row.name}</span>
            <span className="shrink-0 text-xs text-ink-3">{t("subtitleProviders.priority", { priority: row.priority })}</span>
            <Button variant="ghost" aria-label={t("indexerAdmin.order.up", { name: row.name })} disabled={disabled || move.isPending || index === 0} onClick={() => move.mutate(movePriority(rows, row.id, "up"))}>{t("indexerAdmin.order.upShort")}</Button>
            <Button variant="ghost" aria-label={t("indexerAdmin.order.down", { name: row.name })} disabled={disabled || move.isPending || index === ordered.length - 1} onClick={() => move.mutate(movePriority(rows, row.id, "down"))}>{t("indexerAdmin.order.downShort")}</Button>
          </li>
        ))}
      </ol>
      {move.isError && <p role="alert" className="mt-1 text-xs text-danger">{move.error.message}</p>}
    </section>
  );
}

export function useSubtitleProviders() {
  return useQuery({
    queryKey: ["subtitles", "providers"],
    queryFn: () =>
      api<{ providers: Provider[]; unknown: { key: string; enabled: boolean }[] }>(
        "/subtitles/providers"
      ),
  });
}

export function SubtitleProviders() {
  const session = useSession();
  const admin = session.data?.user.role === "admin";
  const providers = useSubtitleProviders();
  if (providers.isLoading) return <p className="text-sm text-ink-2">{t("subtitleProviders.loadingProviders")}</p>;
  if (providers.isError)
    return (
      <div className="space-y-2 text-sm" role="alert">
        <p className="text-danger">{t("subtitleProviders.couldNotLoadSubtitleProviders", { message: (providers.error as Error).message })}
        </p>
        <Button disabled={providers.isFetching} onClick={() => void providers.refetch()}>
          {providers.isFetching ? t("subtitleProviders.retryingProviders") : t("subtitleProviders.retryProviders")}
        </Button>
      </div>
    );
  if ((providers.data?.providers.length ?? 0) === 0)
    return (
      <EmptyState
        title={t("subtitleProviders.noSubtitleProviders")}
        description={t("subtitleProviders.noSubtitleProvidersAreAvailable")}
      />
    );

  return (
    <div className="flex flex-col gap-4">
      <SubtitleProviderOrder providers={providers.data?.providers ?? []} disabled={!admin} />
      <ul className="divide-y divide-rule-strong">
        {(providers.data?.providers ?? []).map((p) => (
          <li key={p.key} className="py-3">
            <div className="flex flex-wrap items-center gap-2">
              <StateChip tone={p.enabled ? "success" : "neutral"}>
                {p.enabled ? t("subtitleProviders.enabled2") : p.configured ? t("subtitleProviders.disabled") : t("subtitleProviders.notConfigured")}
              </StateChip>
              <span className="text-sm font-medium text-ink">{p.label}</span>
              <span className="text-xs text-ink-3">{t("subtitleProviders.priority", { priority: p.priority })}</span>
              {p.keyless ? (
                <StateChip tone="info">{t("subtitleProviders.keyless")}</StateChip>
              ) : (
                <StateChip tone={p.credentialPresent ? "success" : "warning"}>
                  {p.credentialPresent ? t("subtitleProviders.credentialSet") : t("subtitleProviders.needs", { toUpperCase: p.auth.toUpperCase() })}
                </StateChip>
              )}
              {p.access?.proxy && <StateChip tone="info">{t("subtitleProviders.viaProxy2")}</StateChip>}
              {p.access?.cookie.configured && <StateChip tone="info">{t("subtitleProviders.cookie2")}</StateChip>}
              {p.access?.cookie.configured && <CookieExpiry cookie={p.access.cookie} chipOnly />}
            </div>
            <ProviderAccessStatus status={p.status} />
            <ProviderActivity provider={p} />

            <div className="mt-2 grid gap-3 text-xs sm:grid-cols-2">
              <div>
                <SectionLabel>{t("subtitleProviders.capabilities")}</SectionLabel>
                <p className="mt-1 flex flex-wrap gap-x-3">
                  <Cap on={p.capabilities.movies}>{t("subtitleProviders.movies")}</Cap>
                  <Cap on={p.capabilities.episodes}>{t("subtitleProviders.episodes")}</Cap>
                  <Cap on={p.capabilities.hashMatching}>{t("subtitleProviders.hashMatching")}</Cap>
                  <Cap on={p.capabilities.forcedFlag}>{t("subtitleProviders.forcedFlag")}</Cap>
                  <Cap on={p.capabilities.hearingImpairedFlag}>{t("subtitleProviders.hearingImpairedFlag")}</Cap>
                </p>
                <p className="mt-1 text-ink-3">{t("subtitleProviders.formats", { formats: p.capabilities.formats.join(", "), length: p.sources.length > 0 && t("residual.sources_value0_409823", { value0: p.sources.join(", ") }) })}
                </p>
              </div>

              <div>
                <SectionLabel>{t("subtitleProviders.usageTerms")}</SectionLabel>
                <p className="mt-1 flex flex-wrap items-center gap-2">
                  <StateChip tone={VELOCITY_TONE[p.usage.velocitySensitivity]}>
                    {t("subtitleProviders.rateSensitivity", { toUpperCase: p.usage.velocitySensitivity.toUpperCase() })}</StateChip>
                  <StateChip tone={COMMERCIAL_TONE[p.usage.commercialUse]}>{t("subtitleProviders.commercial", { toUpperCase: p.usage.commercialUse.toUpperCase() })}
                  </StateChip>
                  {p.usage.attributionRequired && (
                    <StateChip tone="warning">{t("subtitleProviders.attributionRequired")}</StateChip>
                  )}
                </p>
                {p.usage.usageNotice && <p className="mt-1 text-ink-2">{p.usage.usageNotice}</p>}
                {p.usage.termsUrl && (
                  <p className="mt-1">
                    <a
                      className="text-accent underline hover:text-ink"
                      href={p.usage.termsUrl}
                      target="_blank"
                      rel="noreferrer noopener"
                    >{t("subtitleProviders.readTheProviderSTerms")}</a>
                  </p>
                )}
              </div>
            </div>
            {admin && <ProviderSettings provider={p} />}
          </li>
        ))}
      </ul>

      {(providers.data?.unknown.length ?? 0) > 0 && (
        <div className="rounded-control border border-warning/50 bg-warning/10 p-2 text-xs text-ink">{t("subtitleProviders.configuredButUnrecognisedProviderS", { map: providers.data!.unknown.map((u) => u.key).join(", ") })}</div>
      )}

      <p className="text-xs text-ink-3">{t("subtitleProviders.providersAreDescribedByTheir")}</p>
    </div>
  );
}

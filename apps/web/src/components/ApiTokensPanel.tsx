import { tokenLifeState, useApiTokenMetadata, type ApiTokenRow } from "../lib/api-token-metadata.js";
import { Tooltip } from "./ui/Tooltip.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { issueTokenOnce, type IssuedTokenResponse } from "../lib/issued-token.js";
import { tokenCurlExample } from "../lib/token-usage.js";
import { isSeerrLibraryToken } from "@mediarr/contracts/requests/tokens";
import { useSession, mixedReadScope } from "../auth.js";
import {
  Button,
  EmptyState,
  FormField,
  LedgerRow,
  Panel,
  StateChip,
  TextInput,
} from "./ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { daysUntilExpiry, needsReplacement, TOKEN_PRESETS, tokenPresetLabel } from "../lib/token-presets.js";

const TOKEN_SCOPES = [
  "calendar-feed",
  "compat:radarr",
  "compat:radarr-4k",
  "compat:radarr-library",
  "compat:sonarr",
  "compat:sonarr-4k",
  "compat:sonarr-library",
  "compat:lidarr",
  "metrics",
  "webhook-ingest",
  "release-push",
  "action:downloads-pause",
] as const;

const TOKEN_LIFETIMES = [30, 90, 180, 365] as const;


function mutationError(error: unknown): string {
  return error instanceof Error ? error.message : t("apiTokensPanel.theTokenRequestFailed");
}

/** Scoped token lifecycle: raw values only enter the DOM for the issuance response. */
export function ApiTokensPanel({ isAdmin }: { isAdmin: boolean }) {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!isAdmin || !session.isSuccess || !scope || session.data?.user.role !== "admin") return <section id="api-tokens" className="scroll-mt-6"><Panel title={t("apiTokensPanel.apiTokens")} description={t("apiTokensPanel.issueOnlyTheScopesAn")}><EmptyState title={t("apiTokensPanel.administratorAccessRequired")} description={t("apiTokensPanel.onlyAnAdministratorCanList")} /></Panel></section>;
  return <ScopedApiTokensPanel key={JSON.stringify([...scope, session.data.user.role])} isAdmin={true} />;
}

function ScopedApiTokensPanel({ isAdmin }: { isAdmin: boolean }) {
  const qc = useQueryClient();
  const session = useSession();
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>([]);
  const [expiresInDays, setExpiresInDays] = useState(90);
  const [issued, setIssued] = useState<IssuedTokenResponse | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  const tokens = useApiTokenMetadata();
  const observe = useObserveMode({ enabled: isAdmin });
  const stepUpRequired =
    session.data?.mfaRequired === true &&
    (!session.data.stepUpExpiresAt ||
      new Date(session.data.stepUpExpiresAt).getTime() <= Date.now());
  const credentialsDisabled =
    !session.isSuccess || session.data?.user.role !== "admin" ||
    observe.isPending ||
    observe.isError ||
    session.isPending ||
    stepUpRequired;
  const issueDisabled = (selected: readonly string[]) =>
    credentialsDisabled || (observe.data?.observe === true && !isSeerrLibraryToken(selected));
  const effectsDisabled = issueDisabled(scopes);
  const disabledReason = observe.data?.observe
    ? t("ux.observe.mutationsDenied")
    : stepUpRequired
      ? t("apiTokensPanel.reVerifyYourSecondFactor")
      : t("apiTokensPanel.runtimeEffectStateMustBe");

  const create = useMutation({
    mutationFn: () => issueTokenOnce({ name: name.trim(), scopes, expiresInDays }, setIssued),
    onSuccess: async () => {
      setName("");
      setScopes([]);
      setCopied(false);
      setCopyError(null);
      await qc.invalidateQueries({ queryKey: ["api-tokens"] });
    },
  });
  // ST098: a replacement keeps the expiring token's name and scopes; the old one stays until revoked.
  const replace = useMutation({
    mutationFn: (token: ApiTokenRow) =>
      issueTokenOnce({ name: token.name, scopes: token.scopes, expiresInDays }, setIssued),
    onSuccess: async () => {
      setCopied(false);
      setCopyError(null);
      await qc.invalidateQueries({ queryKey: ["api-tokens"] });
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api(`/tokens/${encodeURIComponent(id)}/revoke`, { method: "POST" }),
    onSuccess: async () => qc.invalidateQueries({ queryKey: ["api-tokens"] }),
  });

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!name.trim() || scopes.length === 0 || effectsDisabled) return;
    create.mutate();
  };
  const toggleScope = (scope: string, checked: boolean): void => {
    setScopes((current) =>
      checked ? [...current, scope] : current.filter((candidate) => candidate !== scope)
    );
  };
  const copyIssuedToken = async (): Promise<void> => {
    setCopied(false);
    setCopyError(null);
    try {
      if (!navigator.clipboard) throw new Error(t("apiTokensPanel.clipboardAccessIsUnavailable"));
      await navigator.clipboard.writeText(issued?.token ?? "");
      setCopied(true);
    } catch {
      setCopyError(t("apiTokensPanel.copyFailedSelectTheToken"));
    }
  };
  const hideIssuedToken = (): void => {
    setIssued(null);
    setCopied(false);
    setCopyError(null);
    create.reset();
  };

  return (
    <section id="api-tokens" className="scroll-mt-6">
      <Panel
        title={t("apiTokensPanel.apiTokens")}
        description={t("apiTokensPanel.issueOnlyTheScopesAn")}
      >
        {!isAdmin ? (
          <EmptyState
            title={t("apiTokensPanel.administratorAccessRequired")}
            description={t("apiTokensPanel.onlyAnAdministratorCanList")}
          />
        ) : (
          <div className="space-y-5">
            {observe.data?.observe ? (
              <p className="border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui">{t("apiTokensPanel.shadowObserveIsActiveExisting")}</p>
            ) : null}

            {issued ? (
              <div
                role="status"
                aria-live="polite"
                className="rounded-panel border border-warning/50 bg-warning/10 p-4"
              >
                <p className="text-ui font-semibold">{t("apiTokensPanel.copyThisTokenNow")}</p>
                <p className="mt-1 text-meta text-ink-2">{t("apiTokensPanel.thisIsTheOnlyTime")}</p>
                <p className="mt-1 text-meta text-ink-2">{t("apiTokensPanel.expires", { formatDateTime: formatDateTime(issued.expiresAt) })}</p>
                <code className="mt-3 block break-all rounded-control bg-canvas px-3 py-2 text-meta">
                  {issued.token}
                </code>
                {/* ST101: how to use it, with the header and base URL its scope expects */}
                {tokenCurlExample(issued.scopes, window.location.origin, issued.token) && (
                  <>
                    <p className="mt-3 text-meta text-ink-2">{t("tokenUsage.example")}</p>
                    <code className="mt-1 block break-all rounded-control bg-canvas px-3 py-2 text-meta">
                      {tokenCurlExample(issued.scopes, window.location.origin, issued.token)}
                    </code>
                  </>
                )}
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button onClick={() => void copyIssuedToken()}>
                    {copied ? t("apiTokensPanel.copied") : t("apiTokensPanel.copyToken")}
                  </Button>
                  <Button variant="ghost" onClick={hideIssuedToken}>{t("apiTokensPanel.iSavedItHideValue")}</Button>
                </div>
                {copyError ? (
                  <p role="alert" className="mt-2 text-meta text-danger">
                    {copyError}
                  </p>
                ) : null}
              </div>
            ) : null}

            <form onSubmit={submit} className="space-y-3">
              {/* ST099: a known consumer fills the name and its narrowest scopes in one step */}
              <div role="group" aria-label={t("tokenPresets.legend")} className="flex flex-wrap items-center gap-2">
                <span className="text-meta text-ink-3">{t("tokenPresets.legend")}</span>
                {TOKEN_PRESETS.map((preset) => (
                  <Button
                    key={preset.id}
                    variant="ghost"
                    aria-pressed={
                      scopes.length === preset.scopes.length && preset.scopes.every((scope) => scopes.includes(scope))
                    }
                    onClick={() => {
                      setName(preset.name);
                      setScopes([...preset.scopes]);
                    }}
                  >
                    {tokenPresetLabel(preset)}
                  </Button>
                ))}
              </div>
              <FormField
                label={t("apiTokensPanel.tokenName")}
                htmlFor="api-token-name"
                hint={t("apiTokensPanel.useANameThatIdentifies")}
              >
                <TextInput
                  id="api-token-name"
                  value={name}
                  maxLength={80}
                  onChange={(event) => setName(event.target.value)}
                  placeholder={t("apiTokensPanel.prometheusOnMonitoringHost")}
                />
              </FormField>
              <FormField
                label={t("apiTokensPanel.lifetime")}
                htmlFor="api-token-lifetime"
                hint={t("apiTokensPanel.tokensExpireAutomaticallyIssueA")}
              >
                <select
                  id="api-token-lifetime"
                  className="h-9 w-full rounded-panel border border-rule bg-canvas px-3 text-ui text-ink"
                  value={expiresInDays}
                  onChange={(event) => setExpiresInDays(Number(event.target.value))}
                >
                  {TOKEN_LIFETIMES.map((days) => (
                    <option key={days} value={days}>
                      {t("apiTokensPanel.days", { days })}</option>
                  ))}
                </select>
              </FormField>
              <fieldset>
                <legend className="mb-2 text-ui font-medium text-ink-2">{t("apiTokensPanel.allowedScopes")}</legend>
                <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {TOKEN_SCOPES.map((scope) => (
                    <label key={scope} className="flex items-center gap-2 text-ui text-ink-2">
                      <input
                        type="checkbox"
                        checked={scopes.includes(scope)}
                        onChange={(event) => toggleScope(scope, event.target.checked)}
                      />
                      <span className="text-meta">{scope}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
              <DirtyFormActions dirty={name.length > 0 || scopes.length > 0} revision={JSON.stringify([name, scopes, expiresInDays])} busy={create.isPending} label={t("apiTokensPanel.apiTokens")} onCancel={() => { setName(""); setScopes([]); setExpiresInDays(90); create.reset(); }} className="flex flex-wrap gap-2"><Tooltip content={effectsDisabled ? disabledReason : undefined}><span className="inline-flex" tabIndex={effectsDisabled ? 0 : undefined}><Button
                type="submit"
                variant="primary"
                disabled={
                  effectsDisabled || create.isPending || !name.trim() || scopes.length === 0
                }
              >
                {create.isPending ? t("apiTokensPanel.issuing") : t("apiTokensPanel.issueScopedToken")}
              </Button></span></Tooltip></DirtyFormActions>
              {create.isError ? (
                <p role="alert" className="text-meta text-danger">
                  {mutationError(create.error)}
                </p>
              ) : null}
            </form>

            <div>
              {tokens.isPending ? (
                <p className="py-3 text-ui text-ink-3">{t("apiTokensPanel.loadingApiTokens")}</p>
              ) : tokens.isError ? (
                <p role="alert" className="py-3 text-ui text-danger">
                  {mutationError(tokens.error)}
                </p>
              ) : tokens.data.tokens.length === 0 ? (
                <EmptyState
                  title={t("apiTokensPanel.noApiTokens")}
                  description={t("apiTokensPanel.createANarrowlyScopedToken")}
                />
              ) : (
                tokens.data.tokens.map((token) => (
                  <LedgerRow
                    key={token.id}
                    state={
                      <StateChip
                        tone={TOKEN_TONE[tokenLifeState(token)]}
                      >
                        {{ revoked: t("apiTokensPanel.revoked"), expired: t("apiTokensPanel.expired"), expiringSoon: t("apiTokensPanel.expiringSoon"), active: t("apiTokensPanel.active") }[tokenLifeState(token)]}
                      </StateChip>
                    }
                    metrics={
                      token.lastUsedAt ? t("tokenUsage.recorded", { time: formatDateTime(token.lastUsedAt), ip: token.lastUsedIp ?? t("tokenUsage.unknownIp") }) : t("tokenPresets.neverUsed")
                    }
                  >
                    <p className="text-ui font-medium">{token.name}</p>
                    <p className="text-meta text-ink-3">
                      {t("apiTokensPanel.created", { scopes: token.scopes.join(" · "), formatDateTime: formatDateTime(token.createdAt) })}
                    </p>
                    <p className="text-meta text-ink-3">
                      {token.expiresAt
                        ? t("apiTokensPanel.expires2", { formatDateTime: formatDateTime(token.expiresAt) })
                        : t("apiTokensPanel.expiryUnavailableDeniedByServer")}
                    </p>
                    {needsReplacement(token) ? (
                      <div className="mt-2 rounded-control border border-warning/40 bg-warning/10 px-3 py-2">
                        <p className="text-meta text-ink-2">
                          {t("tokenPresets.expiresSoon", { days: daysUntilExpiry(token) ?? 0 })}
                        </p>
                        <p className="text-meta text-ink-3">{t("tokenPresets.replaceHint")}</p>
                        <Button
                          className="mt-1"
                          variant="secondary"
                          onClick={() => replace.mutate(token)}
                          disabled={issueDisabled(token.scopes) || replace.isPending}
                        >
                          {t("tokenPresets.replace")}
                        </Button>
                        {replace.isError && replace.variables?.id === token.id ? (
                          <p role="alert" className="mt-1 text-meta text-danger">
                            {mutationError(replace.error)}
                          </p>
                        ) : null}
                      </div>
                    ) : null}
                    {!token.revokedAt && !token.expired ? (
                      <Tooltip content={credentialsDisabled ? disabledReason : undefined}><span className="inline-flex" tabIndex={credentialsDisabled ? 0 : undefined}><Button
                        className="mt-2"
                        variant="danger"
                        onClick={() => revoke.mutate(token.id)}
                        disabled={credentialsDisabled || revoke.isPending}
                      >{t("apiTokensPanel.revoke")}</Button></span></Tooltip>
                    ) : null}
                  </LedgerRow>
                ))
              )}
            </div>
          </div>
        )}
      </Panel>
    </section>
  );
}

/** ST100: a token close to expiry is flagged so it can be rotated before automations break. */
const TOKEN_TONE = { revoked: "neutral", expired: "danger", expiringSoon: "warning", active: "success" } as const;

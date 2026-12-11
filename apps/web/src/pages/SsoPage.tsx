import { useState } from "react";
import { formatDateTime } from "../lib/format.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { Button, FormField, PageHeader, Panel, StateChip, TextInput } from "../components/ui/index.js";
import { t } from "../i18n/messages.js";

interface OidcStatus {
  enabled: boolean;
  providerName: string | null;
  externalMfaMappingConfigured: boolean;
}

interface OidcLink {
  linked: boolean;
  issuer: string;
  providerName: string;
  email: string | null;
  displayName: string | null;
  linkedAt: string | null;
  lastLoginAt: string | null;
}

export function SsoPage() {
  const qc = useQueryClient();
  const [password, setPassword] = useState("");
  const [notice, setNotice] = useState<string | null>(() => {
    const result = new URLSearchParams(window.location.search).get("oidc");
    if (result === "linked") return t("ssoPage.externalIdentityLinkedSuccessfully");
    if (result === "verified") return t("ssoPage.externalIdentityReVerifiedThis");
    if (result === "conflict") return t("ssoPage.thatExternalIdentityIsAlready");
    if (result === "session") return t("ssoPage.theSsoCeremonyNoLonger");
    if (result === "assurance")
      return t("ssoPage.theProviderDidNotReturn");
    return null;
  });
  const [error, setError] = useState<string | null>(null);

  const status = useQuery({
    queryKey: ["auth", "oidc-status"],
    queryFn: () => api<OidcStatus>("/auth/oidc/status"),
    retry: false,
  });
  const statusKnown = status.isSuccess && status.data !== undefined;
  const link = useQuery({
    queryKey: ["auth", "oidc-link"],
    queryFn: () => api<OidcLink>("/auth/oidc/link"),
    retry: false,
    enabled: statusKnown && status.data?.enabled === true,
  });
  const linkKnown = link.isSuccess && link.data !== undefined;
  const actionsReady = statusKnown && !status.isFetching && linkKnown && !link.isFetching;

  const startLink = useMutation({
    mutationFn: () =>
      api<{ authorizationUrl: string }>("/auth/oidc/link", {
        method: "POST",
        body: JSON.stringify({ password }),
      }),
    onSuccess: ({ authorizationUrl }) => window.location.assign(authorizationUrl),
    onError: (cause: Error) => setError(cause.message),
  });
  const unlink = useMutation({
    mutationFn: () =>
      api<{ ok: true }>("/auth/oidc/link", {
        method: "DELETE",
        body: JSON.stringify({ password }),
      }),
    onSuccess: async () => {
      setPassword("");
      setError(null);
      setNotice(t("residual.external_identity_unlinked_local_password_and_mfa_re_b0e8f7"));
      await qc.invalidateQueries({ queryKey: ["auth", "oidc-link"] });
    },
    onError: (cause: Error) => setError(cause.message),
  });
  const stepUp = useMutation({
    mutationFn: () =>
      api<{ authorizationUrl: string }>("/auth/oidc/step-up", { method: "POST" }),
    onSuccess: ({ authorizationUrl }) => window.location.assign(authorizationUrl),
    onError: (cause: Error) => setError(cause.message),
  });

  const provider = status.data?.providerName ?? t("ssoPage.singleSignOn");

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-4 px-5 pb-16 md:px-8">
      <PageHeader
        title={t("ssoPage.singleSignOn")}
        subtitle={t("ssoPage.linkOneExternalOpenidConnect")}
        actions={
          status.data?.enabled ? (
            <StateChip tone={!statusKnown || !linkKnown ? "neutral" : link.data?.linked ? "success" : "warning"}>
              {!statusKnown || !linkKnown ? t("status.unknown") : link.data?.linked ? t("ssoPage.linked") : t("ssoPage.notLinked")}
            </StateChip>
          ) : undefined
        }
      />

      {notice && (
        <div
          role="status"
          className="rounded-control border border-rule bg-interactive px-4 py-3 text-sm text-ink-2"
        >
          {notice}
        </div>
      )}
      {error && (
        <div
          role="alert"
          className="rounded-control border border-danger/40 bg-danger/10 px-4 py-3 text-sm text-danger"
        >
          {error}
        </div>
      )}

      <Panel
        title={provider}
        description={t("ssoPage.oidcUsesAuthorizationCodePkce")}
      >
        {status.isPending && <p className="text-sm text-ink-3">{t("common.loading")}</p>}
        {status.isError && (
          <div role="alert" className="space-y-2 text-sm text-danger">
            <p>{t("common.error")}</p>
            <Button variant="secondary" disabled={status.isFetching} onClick={() => void status.refetch()}>{t("common.retry")}</Button>
          </div>
        )}
        {statusKnown && !status.data?.enabled && (
          <p className="text-sm text-ink-2">{t("ssoPage.oidcIsNotConfiguredFor")}</p>
        )}

        {status.data?.enabled && (
          <div className="space-y-4">
            {link.isError && (
              <div role="alert" className="space-y-2 text-sm text-danger">
                <p>{t("common.error")}</p>
                <Button variant="secondary" disabled={link.isFetching || !statusKnown} onClick={() => void link.refetch()}>{t("common.retry")}</Button>
              </div>
            )}
            <dl className="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-[11rem_1fr]">
              <dt className="text-ink-3">{t("ssoPage.issuer")}</dt>
              <dd className="break-all text-ink-2">{link.data?.issuer ?? (statusKnown && link.isPending ? t("ssoPage.loading") : t("status.unknown"))}</dd>
              <dt className="text-ink-3">{t("ssoPage.linkedIdentity")}</dt>
              <dd className="text-ink-2">
                {!linkKnown ? t("status.unknown") : link.data?.linked
                  ? link.data.displayName ?? link.data.email ?? t("ssoPage.linkedExternalSubject")
                  : t("ssoPage.none")}
              </dd>
              <dt className="text-ink-3">{t("ssoPage.externalMfaMapping")}</dt>
              <dd className="text-ink-2">
                {status.data.externalMfaMappingConfigured
                  ? t("ssoPage.explicitAmrAcrAllowlistConfigured")
                  : t("ssoPage.notTrustedMediarrLocalMfa")}
              </dd>
              {link.data?.linkedAt && (
                <>
                  <dt className="text-ink-3">{t("ssoPage.linked2")}</dt>
                  <dd className="text-ink-2">{formatDateTime(link.data.linkedAt)}</dd>
                </>
              )}
              {link.data?.lastLoginAt && (
                <>
                  <dt className="text-ink-3">{t("ssoPage.lastSsoLogin")}</dt>
                  <dd className="text-ink-2">{formatDateTime(link.data.lastLoginAt)}</dd>
                </>
              )}
            </dl>

            <div className="rounded-control border border-rule bg-interactive px-3 py-3 text-xs text-ink-2">{t("ssoPage.localPasswordTotpRecoveryCodes")}</div>

            <FormField label={t("ssoPage.confirmLocalPassword")} htmlFor="oidc-password">
              <TextInput
                id="oidc-password"
                type="password"
                value={password}
                autoComplete="current-password"
                onChange={(event) => setPassword(event.target.value)}
              />
            </FormField>

            <div className="flex flex-wrap gap-2">
              {!link.data?.linked ? (
                <Button
                  variant="primary"
                  disabled={!actionsReady || !password || startLink.isPending}
                  onClick={() => {
                    setError(null);
                    startLink.mutate();
                  }}
                >
                  {startLink.isPending ? t("ssoPage.openingProvider") : t("ssoPage.link", { provider })}
                </Button>
              ) : (
                <Button
                  variant="danger"
                  disabled={!actionsReady || !password || unlink.isPending}
                  onClick={() => {
                    setError(null);
                    unlink.mutate();
                  }}
                >
                  {unlink.isPending ? t("ssoPage.unlinking") : t("ssoPage.unlinkSsoIdentity")}
                </Button>
              )}

              {link.data?.linked && status.data.externalMfaMappingConfigured && (
                <Button
                  variant="secondary"
                  disabled={!actionsReady || stepUp.isPending}
                  onClick={() => {
                    setError(null);
                    stepUp.mutate();
                  }}
                >
                  {stepUp.isPending ? t("ssoPage.openingProvider") : t("ssoPage.reVerifyWithSso")}
                </Button>
              )}
            </div>
            <p className="text-xs text-ink-3">{t("ssoPage.linkAndUnlinkRequireYour")}</p>
          </div>
        )}
      </Panel>
    </div>
  );
}

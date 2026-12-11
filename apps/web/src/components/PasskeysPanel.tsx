import { useSession } from "../auth.js";
import { withReadableQueryData } from "../lib/cached-read.js";
import { useEffect, useState } from "react";
import { passkeyIcon } from "../lib/security-checklist.js";
import { UiIcon } from "./UiIcon.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PublicKeyCredentialCreationOptionsJSON } from "@simplewebauthn/browser";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { Button, FormField, LedgerRow, Panel, QueryErrorState, StateChip, TextInput, type StateTone } from "./ui/index.js";
import { t } from "../i18n/messages.js";
import { confirmDestructive } from "./ConfirmHost.js";

interface PasskeySummary {
  id: string;
  name: string;
  deviceType: string;
  backedUp: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

/** WebAuthn enrollment and lifecycle. The browser owns private keys; Mediarr stores public keys. */
export function PasskeysPanel({
  mfaEnabled,
  stepUpRequired,
}: {
  mfaEnabled: boolean;
  stepUpRequired: boolean;
}) {
  const qc = useQueryClient();
  const session = useSession();
  const sessionReady = session.isSuccess && Boolean(session.data?.user);
  const [name, setName] = useState("");
  const [authenticatorType, setAuthenticatorType] = useState<"localDevice" | "securityKey">(
    "localDevice"
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const supported =
    typeof window !== "undefined" && typeof window.PublicKeyCredential !== "undefined";
  const passkeysRead = useQuery({
    queryKey: ["auth", "passkeys"],
    queryFn: () => api<{ passkeys: PasskeySummary[] }>("/auth/passkeys"),
  });
  const passkeys = withReadableQueryData(passkeysRead);
  // P0B — readiness before the ceremony: the server explains origin/RP/proxy/cookie facts, the
  // browser adds its own capability facts. Registration stays disabled while anything is BLOCKED.
  const readinessRead = useQuery({
    queryKey: ["auth", "passkeys", "readiness"],
    queryFn: () => api<ReadinessReport>("/auth/passkeys/readiness"),
  });
  const readiness = withReadableQueryData(readinessRead);
  const browserChecks = useBrowserPasskeyChecks(supported);
  const serverBlocked = readiness.data?.verdict === "not_ready";
  const registrationReady = sessionReady && readiness.isSuccess && !readiness.isFetching && passkeys.isSuccess && !passkeys.isFetching;
  const register = useMutation({
    mutationFn: async () => {
      const ceremony = await api<{
        ceremonyId: string;
        options: PublicKeyCredentialCreationOptionsJSON;
      }>("/auth/passkeys/register/options", {
        method: "POST",
        body: JSON.stringify({ preferredAuthenticatorType: authenticatorType }),
      });
      const { startRegistration } = await import("@simplewebauthn/browser");
      const response = await startRegistration({ optionsJSON: ceremony.options });
      return api<{ passkey: PasskeySummary }>("/auth/passkeys/register/verify", {
        method: "POST",
        body: JSON.stringify({ ceremonyId: ceremony.ceremonyId, name: name.trim(), response }),
      });
    },
    onSuccess: async ({ passkey }) => {
      setName("");
      setError(null);
      setNotice(t("residual.value0_is_ready_for_second_factor_sign_in_b5f2ad", { value0: passkey.name }));
      await qc.invalidateQueries({ queryKey: ["auth", "passkeys"] });
    },
    onError: (cause: Error) => {
      setNotice(null);
      setError(cause.message || t("residual.passkey_registration_was_cancelled_or_rejected_1977cd"));
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/auth/passkeys/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onSuccess: async () => {
      setError(null);
      setNotice(t("residual.passkey_removed_it_can_no_longer_complete_a_mediarr__08e2cd"));
      await qc.invalidateQueries({ queryKey: ["auth", "passkeys"] });
    },
    onError: (cause: Error) => setError(cause.message),
  });

  const blockedReason = !mfaEnabled
    ? t("passkeysPanel.enableTotpAndSaveIts")
    : stepUpRequired
      ? t("passkeysPanel.reVerifyAboveBeforeChanging")
      : !supported
        ? t("passkeysPanel.thisBrowserOrOriginDoes")
        : serverBlocked
          ? t("passkeysPanel.thisDeploymentIsNotReady")
          : null;

  return (
    <Panel
      title={t("passkeysPanel.passkeys")}
      description={t("passkeysPanel.useWindowsHelloTouchId")}
    >
      {blockedReason && <p className="mb-3 text-ui text-warning">{blockedReason}</p>}
      {readiness.isError && <QueryErrorState error={readiness.error} onRetry={() => void readiness.refetch()} />}
      <ReadinessChecks readiness={readiness.data} browser={browserChecks} loading={readiness.isPending} unknown={readiness.isError} />
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (name.trim() && !blockedReason && registrationReady && !register.isPending) register.mutate();
        }}
      >
        <FormField
          label={t("passkeysPanel.passkeyName")}
          htmlFor="passkey-name"
          hint={t("passkeysPanel.forExampleLaptopOrYubikey")}
        >
          <TextInput
            id="passkey-name"
            value={name}
            maxLength={80}
            onChange={(event) => setName(event.target.value)}
          />
        </FormField>
        <FormField
          label={t("passkeysPanel.authenticator")}
          htmlFor="passkey-authenticator-type"
          hint={t("passkeysPanel.chooseWhereTheBrowserShould")}
        >
          <select
            id="passkey-authenticator-type"
            value={authenticatorType}
            onChange={(event) =>
              setAuthenticatorType(event.target.value as "localDevice" | "securityKey")
            }
            className="min-h-9 rounded-panel border border-rule-strong bg-canvas px-3 text-sm text-ink"
          >
            <option value="localDevice">{t("passkeysPanel.thisDeviceWindowsHelloTouch")}</option>
            <option value="securityKey">{t("passkeysPanel.hardwareSecurityKey")}</option>
          </select>
        </FormField>
        <Button
          type="submit"
          variant="primary"
          disabled={Boolean(blockedReason) || !registrationReady || !name.trim() || register.isPending}
        >
          {register.isPending ? t("passkeysPanel.waitingForAuthenticator") : t("passkeysPanel.addPasskey")}
        </Button>
      </form>

      <div className="mt-4">
        {passkeys.isPending && <p className="text-ui text-ink-3">{t("common.loading")}</p>}
        {passkeys.isError && <QueryErrorState error={passkeys.error} onRetry={() => void passkeys.refetch()} />}
        {passkeys.isSuccess && passkeys.data.passkeys.length === 0 && <p className="text-ui text-ink-3">{t("passkeysPanel.empty")}</p>}
        {(passkeys.data?.passkeys ?? []).map((passkey) => (
          <LedgerRow
            key={passkey.id}
            state={
              <StateChip tone={passkey.backedUp ? "success" : "neutral"}>
                {passkey.backedUp ? t("passkeysPanel.synced") : t("passkeysPanel.device")}
              </StateChip>
            }
            metrics={
              passkey.lastUsedAt ? t("residual.used_value0_0135e1", { value0: formatDateTime(passkey.lastUsedAt) }) : t("passkeysPanel.notUsedYet")
            }
          >
            <div className="flex flex-wrap items-center gap-3">
              <UiIcon name={passkeyIcon(passkey.name, passkey.deviceType, passkey.backedUp)} className="text-title text-ink-3" />
              <span className="text-ui font-medium">{passkey.name}</span>
              <span className="text-meta text-ink-3">{t("passkeysPanel.added", { formatDateTime: formatDateTime(passkey.createdAt) })}
              </span>
              <span className="ml-auto">
                <Button
                  disabled={!sessionReady || stepUpRequired || remove.isPending || !passkeys.isSuccess || passkeys.isFetching}
                  onClick={async () => {
                    if (
                      (await confirmDestructive(
                        t("passkeysPanel.removeThePasskeyItCan", { name: passkey.name })
                      ))
                    )
                      remove.mutate(passkey.id);
                  }}
                >{t("passkeysPanel.remove")}</Button>
              </span>
            </div>
          </LedgerRow>
        ))}
      </div>
      {notice && (
        <p role="status" className="mt-3 text-ui text-success">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-3 text-ui text-danger">
          {error}
        </p>
      )}
    </Panel>
  );
}

// ---------------------------------------------------------------------------------------------
// P0B — readiness diagnostics
// ---------------------------------------------------------------------------------------------

interface ReadinessCheck {
  id: string;
  level: "READY" | "WARNING" | "BLOCKED";
  title: string;
  detail: string;
  remedy?: string;
}
interface ReadinessReport {
  verdict: "ready" | "not_ready";
  rpId: string | null;
  expectedOrigin: string | null;
  requestOrigin: string | null;
  oidcRedirectUri: string | null;
  checks: ReadinessCheck[];
}

const LEVEL_TONE: Record<ReadinessCheck["level"], StateTone> = {
  READY: "success",
  WARNING: "warning",
  BLOCKED: "danger",
};

/** Browser-side capability facts: what THIS browser at THIS origin can do, probed without a ceremony. */
function useBrowserPasskeyChecks(supported: boolean): ReadinessCheck[] {
  const [checks, setChecks] = useState<ReadinessCheck[]>([]);
  useEffect(() => {
    let cancelled = false;
    const run = async (): Promise<void> => {
      const out: ReadinessCheck[] = [];
      const secure = typeof window !== "undefined" && window.isSecureContext;
      out.push(
        secure
          ? { id: "browser-secure", level: "READY", title: t("passkeysPanel.browserSecureContext"), detail: t("passkeysPanel.isASecureContext", { origin: window.location.origin }) }
          : {
              id: "browser-secure",
              level: "BLOCKED",
              title: t("passkeysPanel.browserRefusesWebauthnHere"),
              detail: t("passkeysPanel.isNotASecureContext", { value: typeof window !== "undefined" ? window.location.origin : t("residual.this_page_270e42") }),
              remedy: t("residual.open_mediarr_over_https_with_a_hostname_049210"),
            }
      );
      out.push(
        supported
          ? { id: "browser-webauthn", level: "READY", title: t("passkeysPanel.webauthnApiAvailable"), detail: t("passkeysPanel.publickeycredentialIsExposedByThis") }
          : { id: "browser-webauthn", level: "BLOCKED", title: t("passkeysPanel.webauthnApiUnavailable"), detail: t("passkeysPanel.thisBrowserDoesNotExpose"), remedy: t("residual.use_a_current_chrome_edge_safari_or_firefox_over_htt_4c713a") }
      );
      if (supported) {
        try {
          const platform = await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
          out.push(
            platform
              ? { id: "browser-platform", level: "READY", title: t("passkeysPanel.platformAuthenticator"), detail: t("passkeysPanel.windowsHelloTouchIdScreen") }
              : { id: "browser-platform", level: "WARNING", title: t("passkeysPanel.noPlatformAuthenticator"), detail: t("passkeysPanel.thisDeviceReportsNoWindows") }
          );
        } catch {
          out.push({ id: "browser-platform", level: "WARNING", title: t("passkeysPanel.platformAuthenticatorUnknown"), detail: t("passkeysPanel.theBrowserCouldNotReport") });
        }
        try {
          const cm = (window.PublicKeyCredential as unknown as { isConditionalMediationAvailable?: () => Promise<boolean> }).isConditionalMediationAvailable;
          if (cm) {
            const available = await cm.call(window.PublicKeyCredential);
            out.push({ id: "browser-conditional", level: "READY", title: t("passkeysPanel.passkeyAutofill"), detail: available ? t("passkeysPanel.conditionalMediationPasskeyAutofillIs") : t("passkeysPanel.passkeyAutofillIsNotSupported") });
          }
        } catch {
          /* optional capability */
        }
      }
      if (!cancelled) setChecks(out);
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [supported]);
  return checks;
}

function ReadinessChecks({
  readiness,
  browser,
  loading,
  unknown,
}: {
  readiness: ReadinessReport | undefined;
  browser: ReadinessCheck[];
  loading: boolean;
  unknown: boolean;
}) {
  const [open, setOpen] = useState(false);
  const all = [...(readiness?.checks ?? []), ...browser];
  const blocked = all.filter((c) => c.level === "BLOCKED").length;
  const warnings = all.filter((c) => c.level === "WARNING").length;
  const verdictTone: StateTone = blocked > 0 ? "danger" : warnings > 0 ? "warning" : "success";
  return (
    <div className="mb-4 rounded-panel border border-rule p-3">
      <div className="flex flex-wrap items-center gap-2">
        <StateChip tone={loading || unknown ? "neutral" : verdictTone}>
          {unknown ? t("status.unknown") : loading ? t("passkeysPanel.checking") : blocked > 0 ? t("passkeysPanel.notReady") : warnings > 0 ? t("passkeysPanel.readyWithWarnings") : t("passkeysPanel.ready")}
        </StateChip>
        <span className="text-ui text-ink-2">{t("passkeysPanel.passkeyReadiness")}</span>
        {readiness?.rpId && (
          <span className="font-mono text-meta text-ink-3">{t("passkeysPanel.rpOrigin", { rpId: readiness.rpId, expectedOrigin: readiness.expectedOrigin })}
          </span>
        )}
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="ml-auto rounded-panel border border-rule px-2 py-1 text-meta text-ink-3 hover:text-ink"
        >
          {open ? t("passkeysPanel.hideChecks") : t("passkeysPanel.checks", { length: all.length })}
        </button>
      </div>
      {(open || blocked > 0) && (
        <ul className="mt-3 space-y-2">
          {all.map((c) => (
            <li key={c.id} className="text-ui">
              <div className="flex items-start gap-2">
                <StateChip tone={LEVEL_TONE[c.level]}>{c.level.toLowerCase()}</StateChip>
                <div>
                  <p className="font-medium text-ink">{c.title}</p>
                  <p className="text-ink-3">{c.detail}</p>
                  {c.remedy && <p className="text-meta text-ink-2">→ {c.remedy}</p>}
                </div>
              </div>
            </li>
          ))}
          {readiness?.oidcRedirectUri && (
            <li className="font-mono text-meta text-ink-3">{t("passkeysPanel.oidcRedirectUri", { oidcRedirectUri: readiness.oidcRedirectUri })}</li>
          )}
        </ul>
      )}
    </div>
  );
}

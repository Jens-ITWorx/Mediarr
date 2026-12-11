import { PhoneQrLink } from "../components/PhoneQrLink.js";
import { formatClockTime } from "../lib/format.js";
import { withReadableQueryData } from "../lib/cached-read.js";
import { SHIPPED_DEFAULTS } from "../lib/settings-deviations.js";
import { DefaultDeviation } from "../components/DefaultDeviation.js";
import { outsideLanLocksOut, outsideLanNotes, type OutsideLanStatus } from "../lib/mfa-outside-lan.js";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import QRCode from "qrcode";
import { api, ApiRequestError } from "../lib/api.js";
import { useApiTokenMetadata } from "../lib/api-token-metadata.js";
import { securityChecklist } from "../lib/security-checklist.js";
import { UiIcon } from "../components/UiIcon.js";
import { usePasskeyStepUp, useSession } from "../auth.js";
import type { SessionResponse } from "@mediarr/contracts";
import {
  confirmMfaOnce,
  enrollMfaOnce,
  regenerateMfaRecoveryCodesOnce,
} from "../lib/mfa-one-time.js";
import {
  AdminAccessPanel,
  PasswordPanel,
  SessionsPanel,
  type SessionRow,
} from "../components/AccountSecurity.js";
import { ApiTokensPanel } from "../components/ApiTokensPanel.js";
import { SecretAgesPanel } from "../components/SecretAgesPanel.js";
import { PrivacyOverview } from "../components/PrivacyOverview.js";
import { LoginAttemptsPanel } from "../components/LoginAttemptsPanel.js";
import { downloadRecoveryCodes, recoveryCodesSummary } from "../lib/recovery-codes.js";
import { PasskeysPanel } from "../components/PasskeysPanel.js";
import {
  Button,
  EmptyState,
  FormField,
  PageHeader,
  Panel,
  DangerZone,
  SectionLabel,
  StateChip,
  TextInput,
  Toggle,
} from "../components/ui/index.js";
import { t } from "../i18n/messages.js";

/**
 * Security / MFA (§22, §24).
 *
 * The enable flow is deliberately ordered so the account never depends on a factor that has not been
 * proven to work: generate → scan → enter a live code → only then activate and reveal the recovery
 * codes. The secret is shown exactly once during setup and is never readable again, so the UI must
 * make that explicit rather than let an operator assume they can come back for it.
 */

interface MfaStatus {
  enrolled: boolean;
  confirmed: boolean;
  recoveryCodesRemaining: number;
  /** ST094: size of the current set (older servers omit it) */
  recoveryCodesTotal?: number;
}

type MfaPolicy = "optional" | "admins" | "all";
interface MfaPolicyStatus {
  policy: MfaPolicy;
  appliesToCurrentUser: boolean;
  enrollmentRequired: boolean;
  canManage: boolean;
  /** ST096 (absent on an older server) */
  outsideLan?: OutsideLanStatus;
}

type Step = "idle" | "scan" | "codes";

export function SecurityPage() {
  const session = useSession();
  const qc = useQueryClient();
  const [step, setStep] = useState<Step>("idle");
  const [secret, setSecret] = useState<string | null>(null);
  const [uri, setUri] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [disableCode, setDisableCode] = useState("");
  const [stepUpCode, setStepUpCode] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [savedConfirmed, setSavedConfirmed] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedPolicy, setSelectedPolicy] = useState<MfaPolicy | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const statusRead = useQuery({
    queryKey: ["auth", "mfa"],
    queryFn: () => api<MfaStatus>("/auth/mfa"),
  });
  const status = withReadableQueryData(statusRead);
  const statusKnown = status.isSuccess && status.data !== undefined;
  const statusReady = statusKnown && !status.isFetching && session.isSuccess && Boolean(session.data?.user);
  // §9 — password, sessions and MFA belong on ONE page: they are the same decision ("is this account
  // safe?"), and splitting them is how a stale session survives a password change unnoticed.
  const accountRead = useQuery({
    queryKey: ["account", "security"],
    queryFn: () => api<{ sessions: SessionRow[] }>("/account/security"),
  });
  const account = withReadableQueryData(accountRead);
  const passkeyStepUp = usePasskeyStepUp();
  const passkeysRead = useQuery({
    queryKey: ["auth", "passkeys"],
    queryFn: () => api<{ passkeys: { id: string }[] }>("/auth/passkeys"),
  });
  const passkeys = withReadableQueryData(passkeysRead);
  const isAdmin = session.isSuccess && session.data?.user.role === "admin";
  // ST090: the same query the API token panel runs (shared cache key), for the checklist
  const tokenRows = useApiTokenMetadata();
  const checklist = securityChecklist({
    mfaConfirmed: statusKnown ? status.data?.confirmed : undefined,
    passkeys: passkeys.data?.passkeys.length,
    recoveryCodesRemaining: statusKnown ? status.data?.recoveryCodesRemaining : undefined,
    tokens: isAdmin ? tokenRows.data?.tokens : undefined,
  });
  const policyRead = useQuery({
    queryKey: ["auth", "mfa-policy"],
    queryFn: () => api<MfaPolicyStatus>("/auth/mfa-policy"),
  });
  const policy = withReadableQueryData(policyRead);
  const policyKnown = policy.isSuccess && policy.data !== undefined;
  const policyReady = policyKnown && !policy.isFetching;
  const effectivePolicy = selectedPolicy ?? policy.data?.policy ?? "optional";
  const updateOutsideLan = useMutation({
    mutationFn: (outsideLan: boolean) =>
      api<{ outsideLan: boolean }>("/auth/mfa-policy", {
        method: "PUT",
        body: JSON.stringify({ outsideLan }),
      }),
    onSuccess: async (result) => {
      setError(null);
      setNotice(result.outsideLan ? t("st096.turnedOn") : t("st096.turnedOff"));
      await qc.invalidateQueries({ queryKey: ["auth", "mfa-policy"] });
    },
    onError: (cause: Error) => setError(cause.message),
  });
  const outsideLan = policy.data?.outsideLan;
  const updatePolicy = useMutation({
    mutationFn: (next: MfaPolicy) =>
      api<{ policy: MfaPolicy }>("/auth/mfa-policy", {
        method: "PUT",
        body: JSON.stringify({ policy: next }),
      }),
    onSuccess: async (result) => {
      setSelectedPolicy(null);
      setError(null);
      setNotice(t("residual.deployment_mfa_policy_changed_to_value0_01fee0", { value0: result.policy }));
      await qc.invalidateQueries({ queryKey: ["auth", "mfa-policy"] });
      await qc.invalidateQueries({ queryKey: ["session"] });
    },
    onError: (cause: Error) => setError(cause.message),
  });

  // Render the provisioning QR locally — the secret must never leave this origin, and a strict CSP
  // blocks external image services anyway.
  useEffect(() => {
    if (step === "scan" && uri && canvasRef.current) {
      void QRCode.toCanvas(canvasRef.current, uri, { width: 200, margin: 1 }).catch(() => {
        setError(t("residual.could_not_render_the_qr_code_use_the_manual_key_belo_efb2b4"));
      });
    }
  }, [step, uri]);

  const enroll = useMutation({
    mutationFn: () =>
      enrollMfaOnce((result) => {
        setSecret(result.secret);
        setUri(result.otpauthUri);
      }),
    onSuccess: () => {
      setStep("scan");
      setError(null);
    },
    onError: (e: Error) => setError(e.message),
  });

  const confirm = useMutation({
    mutationFn: () =>
      confirmMfaOnce(code.trim(), (result) => setRecoveryCodes(result.recoveryCodes)),
    onSuccess: async () => {
      setSecret(null); // the secret is never shown again
      setUri(null);
      setCode("");
      setSavedConfirmed(false);
      setStep("codes");
      setError(null);
      await qc.invalidateQueries({ queryKey: ["auth", "mfa"] });
      await qc.invalidateQueries({ queryKey: ["session"] });
      await qc.invalidateQueries({ queryKey: ["account", "security"] });
    },
    onError: () => setError(t("residual.that_code_was_not_accepted_check_your_authenticator__5707fd")),
  });

  const regenerate = useMutation({
    mutationFn: () =>
      regenerateMfaRecoveryCodesOnce(password, (result) => setRecoveryCodes(result.recoveryCodes)),
    onSuccess: async () => {
      setSavedConfirmed(false);
      setStep("codes");
      setPassword("");
      setError(null);
      setNotice(t("residual.new_recovery_codes_generated_every_previous_code_is__2e0d09"));
      await qc.invalidateQueries({ queryKey: ["auth", "mfa"] });
    },
    onError: (err) =>
      setError(
        err instanceof ApiRequestError && err.apiError.details?.reason === "MFA_STEP_UP_REQUIRED"
          ? t("residual.unlock_sensitive_controls_with_an_authenticator_or_p_c074fe")
          : t("residual.incorrect_password_30f897")
      ),
  });

  const disable = useMutation({
    mutationFn: () =>
      api("/auth/mfa/disable", {
        method: "POST",
        body: JSON.stringify({ password, code: disableCode.trim() }),
      }),
    onSuccess: async () => {
      setPassword("");
      setDisableCode("");
      setError(null);
      setNotice(t("residual.two_factor_authentication_is_disabled_every_recovery_040c92"));
      await qc.invalidateQueries({ queryKey: ["auth", "mfa"] });
      await qc.invalidateQueries({ queryKey: ["session"] });
      await qc.invalidateQueries({ queryKey: ["account", "security"] });
    },
    onError: () =>
      setError(t("residual.disabling_failed_both_your_password_and_a_current_co_08c724")),
  });

  const enabled = status.data?.confirmed === true;
  const stepUpRequired =
    enabled &&
    (!session.data?.stepUpExpiresAt ||
      new Date(session.data.stepUpExpiresAt).getTime() <= Date.now());
  const stepUp = useMutation({
    mutationFn: () =>
      api<Pick<SessionResponse, "mfaRequired" | "mfaVerifiedAt" | "stepUpExpiresAt">>(
        "/auth/mfa/step-up",
        { method: "POST", body: JSON.stringify({ code: stepUpCode.trim() }) }
      ),
    onSuccess: (assurance) => {
      qc.setQueryData<SessionResponse | null>(["session"], (current) =>
        current ? { ...current, ...assurance } : current
      );
      setStepUpCode("");
      setError(null);
      setNotice(t("residual.identity_re_verified_sensitive_security_controls_are_d71f02"));
    },
    onError: () => setError(t("residual.step_up_failed_enter_a_fresh_authenticator_or_recove_942236")),
  });

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-4 px-5 pb-16 md:px-8">
      <PageHeader
        title={t("securityPage.security")}
        subtitle={t("securityPage.yourPasswordYourSessionsAnd")}
        actions={
          <StateChip tone={!statusKnown ? "neutral" : enabled ? "success" : "warning"}>
            {!statusKnown ? t("status.unknown") : enabled ? t("securityPage.mfaEnabled") : t("securityPage.mfaOff")}
          </StateChip>
        }
      />

      {checklist.length > 0 && (
        <section aria-labelledby="security-checklist-title" className="rounded-panel border border-rule bg-raised p-4">
          <h2 id="security-checklist-title" className="text-ui font-semibold">
            {t("securityChecklist.title", {
              done: checklist.filter((check) => check.done).length,
              total: checklist.length,
            })}
          </h2>
          <ul className="mt-2 space-y-1.5">
            {checklist.map((check) => (
              <li key={check.key} className="flex flex-wrap items-center gap-2 text-ui">
                <UiIcon
                  name={check.done ? "check_circle" : "radio_button_unchecked"}
                  className={check.done ? "text-success" : "text-warning"}
                />
                <span className={check.done ? "text-ink-2" : "text-ink"}>{check.label}</span>
                {check.todo && (
                  <>
                    <span className="text-meta text-ink-3">{check.todo}</span>
                    <a href={`#${check.anchor}`} className="text-meta text-accent underline">
                      {t("securityChecklist.go")}
                    </a>
                  </>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      <section id="users-security" className="scroll-mt-6 space-y-4">
        <Panel
          title={t("securityPage.singleSignOn")}
          description={t("securityPage.linkOrUnlinkYourExternal")}
        >
          <Link to="/security/sso" className="text-sm text-accent underline">{t("securityPage.manageSingleSignOnSso")}</Link>
        </Panel>
        {session.data?.mfaEnrollmentRequired && (
          <div
            role="alert"
            className="rounded-panel border border-warning/50 bg-warning/10 px-4 py-3 text-sm text-ink"
          >{t("securityPage.thisDeploymentRequiresMfaFor")}</div>
        )}
        {notice && (
          <div
            role="status"
            aria-live="polite"
            className="rounded-panel border border-rule-strong bg-raised px-4 py-3 text-sm text-ink"
          >
            {notice}
          </div>
        )}
        {error && (
          <div
            role="alert"
            className="rounded-panel border border-danger/40 bg-danger/10 px-4 py-3 text-sm text-danger"
          >
            {error}
          </div>
        )}

        {enabled && (
          <Panel
            title={t("securityPage.sensitiveActionVerification")}
            description={t("securityPage.securityControlsRequireARecent")}
          >
            {stepUpRequired ? (
              <form
                className="flex flex-col gap-3 sm:max-w-md"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (statusReady && stepUpCode.trim()) stepUp.mutate();
                }}
              >
                <FormField label={t("securityPage.authenticatorOrRecoveryCode")} htmlFor="mfa-step-up-code">
                  <TextInput
                    id="mfa-step-up-code"
                    value={stepUpCode}
                    autoComplete="one-time-code"
                    onChange={(event) => setStepUpCode(event.target.value)}
                  />
                </FormField>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={!statusReady || !stepUpCode.trim() || stepUp.isPending}
                >
                  {stepUp.isPending ? t("securityPage.verifying") : t("securityPage.unlockSensitiveControls")}
                </Button>
                {(passkeys.data?.passkeys.length ?? 0) > 0 &&
                  typeof window.PublicKeyCredential !== "undefined" && (
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={!statusReady || passkeyStepUp.isPending}
                      onClick={() =>
                        passkeyStepUp.mutate(undefined, {
                          onSuccess: () => {
                            setError(null);
                            setNotice(
                              t("residual.identity_re_verified_with_your_passkey_sensitive_con_34e596")
                            );
                          },
                          onError: () =>
                            setError(t("residual.passkey_verification_was_cancelled_or_rejected_0be62b")),
                        })
                      }
                    >
                      {passkeyStepUp.isPending ? t("securityPage.waitingForPasskey") : t("securityPage.useAPasskey")}
                    </Button>
                  )}
              </form>
            ) : (
              <p className="text-sm text-ink-3">{t("securityPage.recentlyVerifiedSensitiveControlsRemain", { value: session.data?.stepUpExpiresAt
                  ? formatClockTime(session.data.stepUpExpiresAt)
                  : t("residual.the_assurance_window_ends_9c27ed") })}</p>
            )}
          </Panel>
        )}

        {isAdmin && (
          <Panel
            title={t("securityPage.deploymentMfaPolicy")}
            description={t("securityPage.requireConfirmedMfaForAdministrators")}
          >
            {policy.isPending && <p className="text-sm text-ink-3">{t("common.loading")}</p>}
            {policy.isError && (
              <div role="alert" className="mb-3 space-y-2 text-sm text-danger">
                <p>{t("common.error")}</p>
                <Button variant="secondary" disabled={policy.isFetching} onClick={() => void policy.refetch()}>{t("common.retry")}</Button>
              </div>
            )}
            <div className="flex flex-wrap items-end gap-3">
              <FormField deepLink label={t("securityPage.requiredFor")} htmlFor="mfa-policy">
                <select
                  id="mfa-policy"
                  value={policyKnown ? effectivePolicy : "unknown"}
                  onChange={(event) => setSelectedPolicy(event.target.value as MfaPolicy)}
                  className="min-h-9 rounded-panel border border-rule-strong bg-canvas px-3 text-sm text-ink"
                  disabled={!policyReady || !policy.data?.canManage || updatePolicy.isPending}
                >
                  {!policyKnown && <option value="unknown">{t("status.unknown")}</option>}
                  <option value="optional">{t("securityPage.optionalPerAccount")}</option>
                  <option value="admins">{t("securityPage.allAdministrators")}</option>
                  <option value="all">{t("securityPage.everyActiveAccount")}</option>
                </select>
              </FormField>
              <Button
                variant="primary"
                disabled={
                  !policyReady || !policy.data?.canManage ||
                  updatePolicy.isPending ||
                  effectivePolicy === policy.data?.policy
                }
                onClick={() => updatePolicy.mutate(effectivePolicy)}
              >
                {updatePolicy.isPending ? t("securityPage.applying") : t("securityPage.applyPolicy")}
              </Button>
            </div>
            {policy.data && policy.data.policy !== SHIPPED_DEFAULTS.mfaPolicy && (
              <DefaultDeviation
                fieldLabel={t("securityPage.requiredFor")}
                standard={t("securityPage.optionalPerAccount")}
                disabled={!policyReady || !policy.data.canManage || updatePolicy.isPending}
                onReset={() => setSelectedPolicy(SHIPPED_DEFAULTS.mfaPolicy)}
              />
            )}
            {policyKnown && !policy.data?.canManage && (
              <p className="mt-3 text-xs text-warning">{t("securityPage.completeYourOwnMfaEnrollment")}</p>
            )}
            {outsideLan && (
              <section aria-labelledby="mfa-outside-lan-title" className="mt-4 border-t border-rule pt-3">
                <h3 id="mfa-outside-lan-title" className="text-ui font-medium text-ink">{t("st096.title")}</h3>
                <p className="mt-1 text-meta text-ink-3">{t("st096.description")}</p>
                <div className="mt-2">
                  <Toggle
                    id="mfa-outside-lan"
                    label={t("st096.toggle")}
                    checked={outsideLan.required}
                    disabled={
                      !policyReady || !policy.data?.canManage ||
                      updateOutsideLan.isPending ||
                      (!outsideLan.required && outsideLanLocksOut(outsideLan))
                    }
                    onChange={(next) => updateOutsideLan.mutate(next)}
                  />
                </div>
                {outsideLan.required !== SHIPPED_DEFAULTS.mfaOutsideLan && (
                  <DefaultDeviation fieldLabel={t("st096.toggle")} standard={t("st007.off")} />
                )}
                <ul className="mt-2 space-y-1 text-meta">
                  {outsideLanNotes(outsideLan).map((note) => (
                    <li key={note.key} className={note.tone === "warning" ? "text-warning" : "text-ink-2"}>
                      {t(note.key, { address: outsideLan.requestAddress ?? "" })}
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </Panel>
        )}

        <Panel id="security-mfa" title={t("securityPage.twoFactorAuthentication")}>
          {status.isPending && <p className="text-sm text-ink-3">{t("securityPage.loading")}</p>}
          {status.isError && (
            <div role="alert" className="mb-3 space-y-2 text-sm text-danger">
              <p>{t("common.error")}</p>
              <Button variant="secondary" disabled={status.isFetching} onClick={() => void status.refetch()}>{t("common.retry")}</Button>
            </div>
          )}

          {/* ---- not enabled ---- */}
          {statusKnown && !enabled && step === "idle" && (
            <div className="flex flex-col gap-3">
              <p className="text-sm text-ink-3">{t("securityPage.aTimeBasedCodeFrom")}</p>
              <div>
                <Button onClick={() => enroll.mutate()} disabled={!statusReady || enroll.isPending}>
                  {enroll.isPending ? t("securityPage.preparing") : t("securityPage.enableTwoFactorAuthentication")}
                </Button>
              </div>
            </div>
          )}

          {/* ---- scan + verify ---- */}
          {step === "scan" && (
            <div className="flex flex-col gap-4">
              <p className="text-sm text-ink-2">{t("securityPage.scanThisWithYourAuthenticator")}</p>
              <div className="flex flex-wrap items-start gap-6">
                <canvas
                  ref={canvasRef}
                  aria-label={t("securityPage.twoFactorSetupQrCode")}
                  className="rounded-control bg-white p-2"
                />
                <div className="min-w-0">
                  <SectionLabel>{t("securityPage.manualEntryKey")}</SectionLabel>
                  <p className="font-mono mt-1 break-all text-sm text-ink">{secret}</p>
                  <p className="mt-2 text-xs text-warning">{t("securityPage.thisKeyIsShownOnce")}</p>
                </div>
              </div>
              <FormField label={t("securityPage.codeFromYourAuthenticator")} htmlFor="mfa-setup-code">
                <TextInput
                  id="mfa-setup-code"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  placeholder="123456"
                />
              </FormField>
              <div className="flex gap-2">
                <Button
                  onClick={() => confirm.mutate()}
                  disabled={!statusReady || code.trim().length !== 6 || confirm.isPending}
                >
                  {confirm.isPending ? t("securityPage.verifying") : t("securityPage.verifyAndActivate")}
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => {
                    setStep("idle");
                    setSecret(null);
                    setUri(null);
                    setCode("");
                    setError(null);
                  }}
                >{t("securityPage.cancel")}</Button>
              </div>
            </div>
          )}

          {/* ---- recovery codes, shown once ---- */}
          {step === "codes" && recoveryCodes && (
            <div className="flex flex-col gap-3">
              <div className="rounded-control border border-warning/50 bg-warning/10 p-3 text-sm text-ink">
                <strong className="font-semibold">{t("securityPage.saveTheseNow")}</strong>{t("securityPage.eachCodeWorksOnceAnd")}</div>
              <ul className="grid grid-cols-2 gap-1 text-sm text-ink sm:grid-cols-3">
                {recoveryCodes.map((c) => (
                  <li key={c} className="rounded-control bg-raised px-2 py-1">
                    {c}
                  </li>
                ))}
              </ul>
              <div>
                {/* ST094: keep them offline as a text file, built in this browser */}
                <Button
                  variant="secondary"
                  onClick={() => downloadRecoveryCodes(recoveryCodes, session.data?.user.username ?? "Mediarr")}
                >
                  {t("st094.download")}
                </Button>
              </div>
              <label className="flex items-center gap-2 text-sm text-ink-2">
                <input
                  type="checkbox"
                  checked={savedConfirmed}
                  onChange={(e) => setSavedConfirmed(e.target.checked)}
                />{t("securityPage.iHaveSavedTheseRecovery")}</label>
              <div>
                <Button
                  disabled={!savedConfirmed}
                  onClick={() => {
                    setRecoveryCodes(null);
                    setStep("idle");
                    setNotice(t("residual.two_factor_authentication_is_active_on_this_account_201f0c"));
                  }}
                >{t("securityPage.done")}</Button>
              </div>
            </div>
          )}

          {/* ---- enabled: manage ---- */}
          {enabled && step === "idle" && (
            <div className="flex flex-col gap-5">
              <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-3">
                <dt className="text-ink-3">{t("securityPage.status")}</dt>
                <dd className="col-span-1 text-ink-2 sm:col-span-2">{statusKnown ? t("securityPage.enabled") : t("status.unknown")}</dd>
                <dt className="text-ink-3">{t("securityPage.recoveryCodesLeft")}</dt>
                <dd className="col-span-1 text-ink-2 sm:col-span-2">
                  {statusKnown ? recoveryCodesSummary(status.data?.recoveryCodesRemaining ?? 0, status.data?.recoveryCodesTotal) : t("status.unknown")}
                  {statusKnown && (status.data?.recoveryCodesRemaining ?? 0) <= 2 && (
                    <span className="ml-2 text-warning">{t("securityPage.runningLowRegenerateThem")}</span>
                  )}
                </dd>
              </dl>

              <div>
                <SectionLabel>{t("securityPage.regenerateRecoveryCodes")}</SectionLabel>
                <p className="mt-1 text-xs text-ink-3">{t("securityPage.generatesANewSetAnd")}</p>
                <div className="mt-2 flex flex-wrap items-end gap-2">
                  <FormField label={t("securityPage.confirmYourPassword")} htmlFor="mfa-regen-password">
                    <TextInput
                      id="mfa-regen-password"
                      type="password"
                      value={password}
                      autoComplete="current-password"
                      onChange={(e) => setPassword(e.target.value)}
                    />
                  </FormField>
                  <Button
                    variant="secondary"
                    onClick={() => regenerate.mutate()}
                    disabled={!statusReady || stepUpRequired || password.length === 0 || regenerate.isPending}
                  >{t("securityPage.regenerate")}</Button>
                </div>
              </div>

              <DangerZone>
              <div>
                <SectionLabel>{t("securityPage.disableTwoFactorAuthentication")}</SectionLabel>
                <p className="mt-1 text-xs text-ink-3">{t("securityPage.requiresBothYourPasswordAnd")}</p>
                <div className="mt-2 flex flex-wrap items-end gap-2">
                  <FormField label={t("securityPage.password")} htmlFor="mfa-disable-password">
                    <TextInput
                      id="mfa-disable-password"
                      type="password"
                      value={password}
                      autoComplete="current-password"
                      onChange={(e) => setPassword(e.target.value)}
                    />
                  </FormField>
                  <FormField label={t("securityPage.currentCode")} htmlFor="mfa-disable-code">
                    <TextInput
                      id="mfa-disable-code"
                      value={disableCode}
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={10}
                      onChange={(e) => setDisableCode(e.target.value)}
                    />
                  </FormField>
                  <Button
                    variant="danger"
                    onClick={() => disable.mutate()}
                    disabled={
                      !statusReady || !policyReady ||
                      policy.data?.appliesToCurrentUser === true ||
                      password.length === 0 ||
                      disableCode.length === 0 ||
                      disable.isPending
                    }
                  >{t("securityPage.disable")}</Button>
                </div>
                {policy.data?.appliesToCurrentUser && (
                  <p className="mt-2 text-xs text-warning">{t("securityPage.disabledByDeploymentPolicyChange")}</p>
                )}
              </div>
              </DangerZone>
            </div>
          )}

          {statusKnown && !enabled && status.data?.enrolled && step === "idle" && (
            <EmptyState
              title={t("securityPage.setupWasStartedButNever")}
              description={t("securityPage.enablingAgainIssuesAFresh")}
            />
          )}
        </Panel>

        <PasswordPanel sessionCount={account.data?.sessions.length ?? 0} />
        <div id="security-passkeys" className="scroll-mt-6">
          <Panel title={t("phoneSecurity.title")}><PhoneQrLink purpose="security" /></Panel>
          {statusKnown && <PasskeysPanel mfaEnabled={enabled} stepUpRequired={!statusReady || stepUpRequired} />}
        </div>
        <SessionsPanel sessions={account.data?.sessions ?? []} />
        {isAdmin && <AdminAccessPanel />}
      </section>

      <div id="security-tokens" className="scroll-mt-6">
        <ApiTokensPanel isAdmin={isAdmin} />
      </div>
      {isAdmin && (
        <div id="security-secret-ages" className="mt-3 scroll-mt-6">
          <SecretAgesPanel />
        </div>
      )}
      {isAdmin && <PrivacyOverview />}
      {isAdmin && (
        <div id="security-login-attempts" className="mt-3 scroll-mt-6">
          <LoginAttemptsPanel />
        </div>
      )}
    </div>
  );
}

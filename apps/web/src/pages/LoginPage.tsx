import { PASSWORD_MIN_LENGTH, passwordStrength, type PasswordStrength } from "../lib/password-strength.js";
import { useEffect, useState, type FormEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useLogin, useMfaVerify, usePasskeyVerify, useSetup } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import { readUiLocale, setUiLocale, UI_LOCALES } from "../i18n/locale.js";
import { BrandMark } from "../components/BrandMark.js";
import { Button, TextInput } from "../components/ui/index.js";
import { useReplaceUrl } from "../lib/replace-url.js";
import { rememberReturnTo } from "../lib/shell-continuity.js";
import { SESSION_TERM_DAYS } from "../lib/session-term.js";
import { passkeyFirstAvailable, markFreshSetup } from "../lib/sign-in-flow.js";
import { BootstrapRestoreSetup } from "../components/BootstrapRestoreSetup.js";

interface OidcStatus {
  enabled: boolean;
  providerName: string | null;
  externalMfaMappingConfigured: boolean;
}

interface OidcMfaBridge {
  challengeToken: string;
  passkeyAvailable: boolean;
}

/** Shared credential form used by both first-run setup and normal login. */
const STRENGTH_TONE: Record<PasswordStrength, string> = {
  short: "text-warning",
  weak: "text-warning",
  fair: "text-ink-2",
  strong: "text-success",
};

export function CredentialsPage({ mode }: { mode: "login" | "setup" }) {
  const login = useLogin();
  const setup = useSetup();
  const mutation = mode === "login" ? login : setup;
  const replaceUrl = useReplaceUrl();
  // SN082: remember the page (with its tab and filters) the session ended on; the shell returns there.
  useEffect(() => {
    if (mode === "login")
      rememberReturnTo(`${window.location.pathname}${window.location.search}${window.location.hash}`);
  }, [mode]);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [bootstrapToken, setBootstrapToken] = useState("");
  const [setupPath, setSetupPath] = useState<"account" | "restore">("account"), [restoreLocked, setRestoreLocked] = useState(false);
  // §23 — a correct password for an MFA account yields a CHALLENGE, not a session. Holding it here
  // moves the form to the second-factor step without ever having created a session.
  const [challenge, setChallenge] = useState<string | null>(null);
  const [passkeyAvailable, setPasskeyAvailable] = useState(false);
  const [code, setCode] = useState("");
  const verify = useMfaVerify();
  const passkey = usePasskeyVerify();

  const oidcResult =
    mode === "login" ? new URLSearchParams(window.location.search).get("oidc") : null;
  const oidcStatus = useQuery({
    queryKey: ["auth", "oidc-status"],
    queryFn: () => api<OidcStatus>("/auth/oidc/status"),
    staleTime: 60_000,
    retry: false,
    enabled: mode === "login",
  });
  // The callback puts the local-MFA continuation in a signed HttpOnly cookie. This GET consumes that
  // bridge exactly once and hands the existing second-factor UI the ordinary challenge token. React
  // Query keeps the successful response stable across StrictMode's development remount behavior.
  const oidcMfa = useQuery({
    queryKey: ["auth", "oidc-mfa-bridge"],
    queryFn: () => api<OidcMfaBridge>("/auth/oidc/mfa"),
    enabled: mode === "login" && oidcResult === "mfa",
    staleTime: Infinity,
    retry: false,
  });
  useEffect(() => {
    if (oidcMfa.data && !challenge) {
      setChallenge(oidcMfa.data.challengeToken);
      setPasskeyAvailable(oidcMfa.data.passkeyAvailable);
    }
  }, [challenge, oidcMfa.data]);

  const oidcLogin = useMutation({
    mutationFn: () => api<{ authorizationUrl: string }>("/auth/oidc/login", { method: "POST" }),
    onSuccess: ({ authorizationUrl }) => window.location.assign(authorizationUrl),
  });

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (mode === "login") {
      login.submit({ username, password }, (outcome) => {
        if (outcome.kind === "mfa") {
          setChallenge(outcome.challengeToken);
          setPasskeyAvailable(outcome.passkeyAvailable);
        }
      });
      setPassword("");
      return;
    }
    setup.submit(
      {
        username,
        password,
        ...(bootstrapToken.trim() ? { bootstrapToken: bootstrapToken.trim() } : {}),
      },
      // SN079: the first account gets one screen offering strong sign-in
      { onSuccess: () => markFreshSetup() }
    );
    setPassword("");
    setBootstrapToken("");
  };

  const onVerify = (e: FormEvent) => {
    e.preventDefault();
    if (challenge) {
      verify.submit({ challengeToken: challenge, code: code.trim() });
      setCode("");
    }
  };

  const inputClass =
    "mt-1 w-full rounded-control border border-rule bg-interactive px-3 py-2 text-ink outline-none focus:border-accent";

  const passkeyFirst = passkeyFirstAvailable(passkeyAvailable, typeof window !== "undefined" && typeof window.PublicKeyCredential !== "undefined");

  const verifyErrorText = (() => {
    const err = verify.error ?? passkey.error ?? oidcMfa.error;
    if (!err) return null;
    if (err instanceof ApiRequestError && err.apiError.code === "RATE_LIMITED")
      return t("auth.mfa.locked");
    // Deliberately one message for every rejection: an expired, replayed, already-used or simply
    // wrong code all read the same, so the form is not an oracle for which one it was.
    return t("auth.mfa.failed");
  })();

  const errorText = (() => {
    const err = mutation.error;
    if (!err) return null;
    if (err instanceof ApiRequestError && err.apiError.code === "RATE_LIMITED")
      return t("auth.login.locked");
    if (err instanceof ApiRequestError && err.status === 401) return t("auth.login.failed");
    return err.message;
  })();

  const oidcNotice = (() => {
    if (oidcResult === "unlinked")
      return t("loginPage.thatSsoIdentityIsNot");
    if (oidcResult === "state")
      return t("loginPage.thatSsoAttemptExpiredOr");
    if (oidcResult === "account") return t("loginPage.thatLinkedMediarrAccountIs");
    if (oidcResult === "session") return t("loginPage.theSsoSessionCouldNot");
    if (oidcResult === "error") return t("loginPage.singleSignOnWasCancelled");
    return null;
  })();

  if (challenge || (oidcResult === "mfa" && oidcMfa.isPending)) {
    return (
      <main className="flex min-h-dvh items-center justify-center p-6">
        <form
          onSubmit={onVerify}
          className="w-full max-w-sm login-form"
        >
          <p className="flex items-center gap-3 font-display text-heading font-normal text-ink"><BrandMark className="h-10 w-10" />{t("loginPage.mediarr")}</p>
          <h1 className="mt-10 text-heading font-light">{t("auth.mfa.title")}</h1>
          <p className="mt-1 text-sm text-ink-2">
            {oidcResult === "mfa"
              ? t("loginPage.yourSsoIdentityWasVerified")
              : t("auth.mfa.subtitle")}
          </p>

          {/* SN083: when this account has a passkey, it is the first way in; the code form folds away */}
          {challenge && passkeyFirst ? (
            <div className="mt-6">
              <Button
                type="button"
                variant="primary"
                className="w-full justify-center"
                disabled={passkey.isPending}
                onClick={() => challenge && passkey.submit(challenge)}
              >
                {passkey.isPending ? t("loginPage.waitingForPasskey") : t("sn083.passkeyFirst")}
              </Button>
              <details className="mt-4 rounded-control border border-rule px-3 py-2">
                <summary className="cursor-pointer text-sm text-ink-2">{t("sn083.useCodeInstead")}</summary>
                <label className="mt-3 block text-sm text-ink-2" htmlFor="mfa-code">
                  {t("auth.mfa.code")}
                </label>
                <TextInput
                  id="mfa-code"
                  autoComplete="one-time-code"
                  inputMode="text"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  className="mt-1 w-full"
                />
                <p className="mt-2 text-xs text-ink-2">{t("auth.mfa.recoveryHint")}</p>
                <div className="mt-3">
                  <Button type="submit" variant="secondary" disabled={verify.isPending || !code.trim()}>
                    {t("auth.mfa.submit")}
                  </Button>
                </div>
              </details>
            </div>
          ) : challenge ? (
            <>
              <label className="mt-6 block text-sm text-ink-2" htmlFor="mfa-code">
                {t("auth.mfa.code")}
              </label>
              <input
                id="mfa-code"
                autoComplete="one-time-code"
                inputMode="text"
                autoFocus
                required
                value={code}
                onChange={(e) => setCode(e.target.value)}
                className={inputClass}
              />
              <p className="mt-2 text-xs text-ink-2">{t("auth.mfa.recoveryHint")}</p>
            </>
          ) : (
            <p className="mt-6 text-sm text-ink-2">{t("loginPage.preparingLocalVerification")}</p>
          )}

          {verifyErrorText && (
            <p role="alert" className="mt-4 text-sm text-danger">
              <span className="text-meta">{t("loginPage.eAuth")}</span>
              {verifyErrorText}
            </p>
          )}

          {challenge && (
            <div className="mt-6 flex flex-wrap gap-2">
              {!passkeyFirst && (
                <Button type="submit" variant="primary" disabled={verify.isPending}>
                  {t("auth.mfa.submit")}
                </Button>
              )}
              {!passkeyFirst && passkeyAvailable && typeof window.PublicKeyCredential !== "undefined" && (
                <Button
                  type="button"
                  variant="secondary"
                  disabled={passkey.isPending}
                  onClick={() => challenge && passkey.submit(challenge)}
                >
                  {passkey.isPending ? t("loginPage.waitingForPasskey") : t("loginPage.useAPasskey")}
                </Button>
              )}
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  setChallenge(null);
                  setCode("");
                  setPasskeyAvailable(false);
                  verify.reset();
                  passkey.reset();
                  replaceUrl(window.location.pathname);
                }}
              >
                {t("auth.mfa.back")}
              </Button>
            </div>
          )}
        </form>
      </main>
    );
  }

  return (
    <main className="flex min-h-dvh items-center justify-center p-6">
      <div className="w-full max-w-sm">
      {mode === "setup" && <div className="mb-3 flex flex-wrap gap-2" aria-label={t("bootstrapRestore.choice")}><Button type="button" variant={setupPath === "account" ? "primary" : "secondary"} disabled={restoreLocked} aria-pressed={setupPath === "account"} onClick={() => setSetupPath("account")}>{t("auth.setup.submit")}</Button><Button type="button" variant={setupPath === "restore" ? "primary" : "secondary"} aria-pressed={setupPath === "restore"} onClick={() => { setPassword(""); setBootstrapToken(""); setSetupPath("restore"); }}>{t("bootstrapRestore.open")}</Button></div>}
      {mode === "setup" && setupPath === "restore" ? <BootstrapRestoreSetup onLockAccount={() => setRestoreLocked(true)} /> : <>
      <form
        onSubmit={onSubmit}
        className="w-full max-w-sm login-form"
      >
        <div className="flex items-center justify-between gap-2">
          <p className="flex items-center gap-3 font-display text-heading font-normal text-ink"><BrandMark className="h-10 w-10" />{t("loginPage.mediarr")}</p>
          {/* AU-K01: the language can be chosen before the first sign-in */}
          <span className="flex gap-1 text-meta">
            {UI_LOCALES.map((locale) => (
              <Button
                key={locale.id}
                type="button"
                variant="ghost"
                lang={locale.id}
                aria-pressed={readUiLocale() === locale.id}
                onClick={() => readUiLocale() !== locale.id && setUiLocale(locale.id)}
                className={`px-1.5 ${readUiLocale() === locale.id ? "font-semibold text-ink" : ""}`}
              >
                {locale.label}
              </Button>
            ))}
          </span>
        </div>
        <h1 className="mt-10 text-heading font-light">
          {mode === "setup" ? t("auth.setup.title") : t("auth.login.title")}
        </h1>
        {mode === "setup" && <p className="mt-1 text-sm text-ink-2">{t("auth.setup.subtitle")}</p>}

        {oidcNotice && (
          <p
            role="status"
            className="mt-4 rounded-control border border-rule bg-interactive px-3 py-2 text-sm text-ink-2"
          >
            {oidcNotice}
          </p>
        )}

        {mode === "login" && oidcStatus.data?.enabled && (
          <div className="mt-6 border-b border-rule pb-6">
            <Button
              type="button"
              variant="secondary"
              disabled={oidcLogin.isPending}
              onClick={() => oidcLogin.mutate()}
            >
              {oidcLogin.isPending
                ? t("loginPage.openingSingleSignOn")
                : t("loginPage.continueWith", { providerName: oidcStatus.data.providerName ?? t("residual.single_sign_on_909808") })}
            </Button>
            <p className="mt-2 text-xs text-ink-3">{t("loginPage.ssoWorksOnlyAfterThis")}</p>
            {oidcLogin.error && (
              <p role="alert" className="mt-2 text-sm text-danger">{t("loginPage.singleSignOnCouldNot")}</p>
            )}
          </div>
        )}

        <label className="mt-6 block text-sm text-ink-2" htmlFor="username">
          {t("auth.login.username")}
        </label>
        <input
          id="username"
          autoComplete="username"
          required
          minLength={2}
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          className={inputClass}
        />

        <label className="mt-4 block text-sm text-ink-2" htmlFor="password">
          {t("auth.login.password")}
        </label>
        <input
          id="password"
          type="password"
          autoComplete={mode === "setup" ? "new-password" : "current-password"}
          required
          minLength={mode === "setup" ? PASSWORD_MIN_LENGTH : 1}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          aria-describedby={mode === "setup" ? "password-strength" : undefined}
          className={inputClass}
        />
        {/* SN080: while choosing the admin password, how strong it is and what would help */}
        {mode === "setup" && (
          <p
            id="password-strength"
            aria-live="polite"
            className={`mt-1 min-h-5 text-meta ${STRENGTH_TONE[passwordStrength(password)]}`}
          >
            {password
              ? passwordStrength(password) === "short"
                ? t("auth.strength.short", { count: PASSWORD_MIN_LENGTH - password.length })
                : t(`auth.strength.${passwordStrength(password)}`)
              : ""}
          </p>
        )}

        {mode === "setup" && (
          <>
            <label className="mt-4 block text-sm text-ink-2" htmlFor="bootstrap-token">
              {t("auth.setup.bootstrapToken")}
            </label>
            <input
              id="bootstrap-token"
              type="password"
              autoComplete="off"
              minLength={32}
              value={bootstrapToken}
              onChange={(e) => setBootstrapToken(e.target.value)}
              className={inputClass}
            />
            <p className="mt-2 text-xs text-ink-2">{t("auth.setup.bootstrapHint")}</p>
          </>
        )}

        {errorText && (
          <p role="alert" className="mt-4 text-sm text-danger">
            <span className="text-meta">{t("loginPage.eAuth")}</span>
            {errorText}
          </p>
        )}

        <div className="mt-6">
          <Button type="submit" variant="primary" disabled={mutation.isPending}>
            {mode === "setup" ? t("auth.setup.submit") : t("auth.login.submit")}
          </Button>
        </div>
        {/* SN085: the sign-in term is stated before you sign in; Security > Sessions shows the exact date */}
        <p className="mt-3 text-meta text-ink-3">{t("auth.login.rememberTerm", { days: SESSION_TERM_DAYS })}</p>
      </form>
      </>}
      </div>
    </main>
  );
}

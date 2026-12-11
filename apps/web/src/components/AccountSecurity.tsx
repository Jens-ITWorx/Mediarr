import { useSession } from "../auth.js";
import { withReadableQueryData } from "../lib/cached-read.js";
import { UserManagement } from "./UserManagement.js";
import { AccountMediaTypes } from "./AccountMediaTypes.js";
import { AdultDomainSettings } from "./AdultDomainSettings.js";
import { useRef, useState, type FormEvent } from "react";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ApiRequestError } from "../lib/api.js";
import { formatDateTime, formatRecent } from "../lib/format.js";
import { sessionDevice, sessionNetwork } from "../lib/session-context.js";
import { sessionDaysLeft } from "../lib/session-term.js";
import {
  Button,
  ExactTime,
  FormField,
  LedgerRow,
  Panel,
  StateChip,
  TextInput,
  Toggle,
} from "./ui/index.js";
import { t } from "../i18n/messages.js";

/**
 * Account security (§9–§12): password, active sessions, and — for an admin — who across the
 * deployment actually has a second factor.
 *
 * These are the controls a person reaches for when something has gone wrong, so each one states its
 * consequence before it is used rather than after: how many sessions a password change will end,
 * which session is the one you are reading this in, and that an MFA reset destroys the old
 * authenticator rather than temporarily stepping around it.
 */

interface SessionRow {
  id: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  ip: string | null;
  userAgent: string | null;
  current: boolean;
}

interface AdminUser {
  id: string;
  username: string;
  role: string;
  disabled: boolean;
  adultAccess?: boolean;
  /** SN097: the media types the account sees (null = all) */
  mediaTypes?: string[] | null;
  mfa: { enrolled: boolean; confirmed: boolean; recoveryCodesRemaining: number };
  activeSessions: number;
  lastSeenAt: string | null;
}

function errorMessage(err: unknown): string {
  return err instanceof ApiRequestError ? err.message : t("accountSecurity.somethingWentWrong");
}

/** Shortened UA — the useful signal is which browser and platform this is, not the full token soup. */
function describeAgent(ua: string | null): string {
  if (!ua) return "unknown client";
  const browser = /Firefox\/[\d.]+/.exec(ua)?.[0] ?? /Edg\/[\d.]+/.exec(ua)?.[0] ?? /Chrome\/[\d.]+/.exec(ua)?.[0] ?? /Safari\/[\d.]+/.exec(ua)?.[0];
  const os = /Windows NT [\d.]+|Mac OS X [\d_.]+|Android [\d.]+|Linux|iPhone|iPad/.exec(ua)?.[0];
  return [browser, os].filter(Boolean).join(" · ") || ua.slice(0, 60);
}

export function PasswordPanel({ sessionCount }: { sessionCount: number }) {
  const qc = useQueryClient();
  const passwordForm = useRef<HTMLFormElement>(null);
  const [passwordEdited, setPasswordEdited] = useState(false);
  const [passwordReady, setPasswordReady] = useState(false);
  const [revokeOthers, setRevokeOthers] = useState(true);
  const [revokeBaseline, setRevokeBaseline] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const change = useMutation({
    mutationFn: (body: {
      currentPassword: string;
      newPassword: string;
      revokeOtherSessions: boolean;
    }) =>
      api<{ sessionsRevoked: number }>("/account/password", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    onSuccess: (result, submitted) => {
      setRevokeBaseline(submitted.revokeOtherSessions);
      // The original submit still clears secrets immediately. Do not hide a later new entry.
      setPasswordEdited(Array.from(passwordForm.current?.querySelectorAll<HTMLInputElement>('input[type="password"]') ?? []).some(input => input.value.length > 0));
      setError(null);
      setNotice(
        result.sessionsRevoked > 0
          ? t("residual.password_changed_value0_other_session_value1_signed__ebf76d", { value0: result.sessionsRevoked, value1: result.sessionsRevoked === 1 ? t("studioPage.was") : t("studioPage.sWere") })
          : t("residual.password_changed_a768c7")
      );
      void qc.invalidateQueries({ queryKey: ["account", "security"] });
    },
    onError: (err) => {
      setNotice(null);
      setError(errorMessage(err));
    },
  });

  const others = Math.max(0, sessionCount - 1);

  return (
    <Panel
      title={t("accountSecurity.password")}
      description={t("accountSecurity.changingYourPasswordRequiresThe")}
    >
      <form
        ref={passwordForm}
        className="grid gap-3 sm:grid-cols-2"
        onInput={(event) => {
          const fields = Array.from(event.currentTarget.querySelectorAll<HTMLInputElement>("input[required]"));
          setPasswordEdited(fields.some(input => input.value.length > 0));
          const fresh = event.currentTarget.elements.namedItem("newPassword") as HTMLInputElement | null;
          const confirmation = event.currentTarget.elements.namedItem("confirmPassword") as HTMLInputElement | null;
          setPasswordReady(fields.every(input => input.validity.valid) && fresh?.value === confirmation?.value);
        }}
        onReset={() => { setPasswordEdited(false); setPasswordReady(false); }}
        onSubmit={(e: FormEvent<HTMLFormElement>) => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          const currentPassword = String(data.get("currentPassword") ?? "");
          const newPassword = String(data.get("newPassword") ?? "");
          const confirmPassword = String(data.get("confirmPassword") ?? "");
          if (newPassword !== confirmPassword) {
            setNotice(null);
            setError(t("residual.the_new_password_and_its_confirmation_do_not_match_da8dd7"));
            return;
          }
          change.mutate({ currentPassword, newPassword, revokeOtherSessions: revokeOthers });
          e.currentTarget.reset();
        }}
      >
        <FormField label={t("accountSecurity.currentPassword")} htmlFor="current-password">
          <TextInput
            id="current-password"
            name="currentPassword"
            type="password"
            autoComplete="current-password"
            required
          />
        </FormField>
        <div className="hidden sm:block" />
        <FormField
          label={t("accountSecurity.newPassword")}
          htmlFor="new-password"
          hint={t("accountSecurity.atLeast12CharactersLength")}
        >
          <TextInput
            id="new-password"
            name="newPassword"
            type="password"
            autoComplete="new-password"
            minLength={12}
            required
          />
        </FormField>
        <FormField label={t("accountSecurity.confirmNewPassword")} htmlFor="confirm-password">
          <TextInput
            id="confirm-password"
            name="confirmPassword"
            type="password"
            autoComplete="new-password"
            minLength={12}
            required
          />
        </FormField>
        <div className="sm:col-span-2 flex flex-wrap items-center gap-4">
          <Toggle
            id="revoke-others"
            label={
              others > 0
                ? (Boolean(others === 1) ? t("accountSecurity.signOutMyOtherSession", { others }) : t("accountSecurity.signOutMyOtherSessions", { others }))
                : t("accountSecurity.signOutMyOtherSessions2")
            }
            checked={revokeOthers}
            onChange={setRevokeOthers}
          />
          <DirtyFormActions dirty={passwordEdited || revokeOthers !== revokeBaseline || change.isPending || change.isError} busy={change.isPending} label={t("accountSecurity.changePassword")} onCancel={() => { setRevokeOthers(revokeBaseline); change.reset(); setError(null); setNotice(null); }} className="flex flex-wrap gap-2"><Button type="submit" variant="primary" disabled={change.isPending || (change.isError && !passwordReady)}>
            {change.isPending ? t("accountSecurity.changing") : t("accountSecurity.changePassword")}
          </Button></DirtyFormActions>
        </div>
      </form>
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

export function SessionsPanel({ sessions: cachedSessions }: { sessions: SessionRow[] }) {
  const session = useSession();
  const sessionReady = session.isSuccess && Boolean(session.data?.user);
  const sessions = sessionReady ? cachedSessions : [];
  const qc = useQueryClient();
  const invalidate = (): void => {
    void qc.invalidateQueries({ queryKey: ["account", "security"] });
    // the admin table counts the same sessions — leaving it stale would show a session that is
    // already gone, which is exactly the wrong thing to be unsure about
    void qc.invalidateQueries({ queryKey: ["admin", "users"] });
  };
  const revoke = useMutation({
    mutationFn: (id: string) => api(`/account/sessions/${id}`, { method: "DELETE" }),
    onSettled: invalidate,
  });
  const revokeOthers = useMutation({
    mutationFn: () => api("/account/sessions/revoke-others", { method: "POST" }),
    onSettled: invalidate,
  });

  const others = sessions.filter((s) => !s.current).length;

  return (
    <Panel
      title={t("accountSecurity.activeSessions")}
      description={t("accountSecurity.everyPlaceThisAccountIs")}
    >
      {revoke.isError && <p role="alert" className="mt-2 text-ui text-danger">{revoke.error.message || t("settings.error.request")}</p>}
      {revokeOthers.isError && <p role="alert" className="mt-2 text-ui text-danger">{revokeOthers.error.message || t("settings.error.request")}</p>}
      <div>
        {sessions.map((session) => (
          <LedgerRow
            key={session.id}
            state={
              session.current ? (
                <StateChip tone="success">{t("accountSecurity.thisDevice")}</StateChip>
              ) : (
                <StateChip tone="neutral">{t("accountSecurity.signedIn")}</StateChip>
              )
            }
            metrics={formatDateTime(session.lastSeenAt)}
          >
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-ui">{describeAgent(session.userAgent)}</span>
              {/* ST091: device kind, home network or outside, and when it was last active. */}
              <span className="text-meta text-ink-2">{t(`accountSecurity.device.${sessionDevice(session.userAgent)}`)}</span>
              <span className="text-meta text-ink-3">{session.ip ?? t("accountSecurity.noAddress")}</span>
              {session.ip && (
                <StateChip tone={sessionNetwork(session.ip) === "external" ? "warning" : "neutral"}>
                  {t(`accountSecurity.network.${sessionNetwork(session.ip)}`)}
                </StateChip>
              )}
              <ExactTime at={session.lastSeenAt} className="text-meta text-ink-3">
                {t("accountSecurity.lastActive", { age: formatRecent(session.lastSeenAt) })}
              </ExactTime>
              <span className="text-meta text-ink-3">{t("accountSecurity.started", { formatDateTime: formatDateTime(session.createdAt) })}
              </span>
              {/* SN085: when this sign-in ends; a fixed term that use never extends */}
              {sessionDaysLeft(session.expiresAt, Date.now()) !== null && (
                <ExactTime at={session.expiresAt} className="text-meta text-ink-3">
                  {t("accountSecurity.expires", { date: formatDateTime(session.expiresAt), days: sessionDaysLeft(session.expiresAt, Date.now()) ?? 0 })}
                </ExactTime>
              )}
              {!session.current && (
                <span className="ml-auto">
                  <Button onClick={() => revoke.mutate(session.id)} disabled={revoke.isPending}>{t("accountSecurity.signOut")}</Button>
                </span>
              )}
            </div>
          </LedgerRow>
        ))}
      </div>
      {others > 0 && (
        <div className="mt-3">
          <Button onClick={() => revokeOthers.mutate()} disabled={revokeOthers.isPending}>
            {revokeOthers.isPending
              ? t("accountSecurity.signingOut")
              : (Boolean(others === 1) ? t("accountSecurity.signOutAllOtherSession", { others }) : t("accountSecurity.signOutAllOtherSessions", { others }))}
          </Button>
        </div>
      )}
    </Panel>
  );
}

/** §10/§11 — admin visibility and the controlled reset. */
export function AdminAccessPanel() {
  const session = useSession();
  const isAdmin = session.isSuccess && session.data?.user.role === "admin";
  const qc = useQueryClient();
  const [resetting, setResetting] = useState<AdminUser | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const usersRead = useQuery({
    queryKey: ["admin", "users"],
    enabled: isAdmin,
    queryFn: () => api<{ users: AdminUser[]; withoutMfa: number }>("/admin/users"),
  });
  const users = withReadableQueryData(usersRead);
  const reset = useMutation({
    mutationFn: (body: { id: string; adminPassword: string; reason: string; revokeSessions: boolean }) =>
      api<{ sessionsRevoked: number }>(`/admin/users/${body.id}/mfa/reset`, {
        method: "POST",
        body: JSON.stringify({
          adminPassword: body.adminPassword,
          reason: body.reason,
          revokeSessions: body.revokeSessions,
        }),
      }),
    onSuccess: (r) => {
      setError(null);
      setResult(
        t("residual.second_factor_reset_the_previous_authenticator_and_e_3765e5", { value0: r.sessionsRevoked, value1: r.sessionsRevoked === 1 ? t("studioPage.was") : t("studioPage.sWere") })
      );
      setResetting(null);
      void qc.invalidateQueries({ queryKey: ["admin", "users"] });
    },
    onError: (err) => {
      setResult(null);
      setError(errorMessage(err));
    },
  });
  const revokeSessions = useMutation({
    mutationFn: (id: string) => api(`/admin/users/${id}/sessions/revoke`, { method: "POST" }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["admin", "users"] }),
  });

  if (!isAdmin) return null;
  const rows = users.data?.users ?? [];
  const withoutMfa = users.data?.withoutMfa ?? 0;

  return (
    <Panel
      title={t("accountSecurity.usersAndAccess")}
      description={t("accountSecurity.whoCanSignInWho")}
    >
      {revokeSessions.isError && <p role="alert" className="mt-2 text-ui text-danger">{revokeSessions.error.message || t("settings.error.request")}</p>}
      {users.isError && <p role="alert" className="text-ui text-danger">{users.error.message || t("common.error")} <Button onClick={() => void users.refetch()}>{t("common.retry")}</Button></p>}
      {users.isPending ? (
        <p className="text-ui text-ink-3">{t("accountSecurity.loadingUsers")}</p>
      ) : (
        <>
          {withoutMfa > 0 && (
            <p className="mb-3 border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui">
              {(Boolean(withoutMfa === 1) ? t("accountSecurity.activeAccountCanSignIn", { withoutMfa }) : t("accountSecurity.activeAccountsCanSignIn", { withoutMfa }))}</p>
          )}
          <div>
            {rows.map((user) => (
              <LedgerRow
                key={user.id}
                state={
                  user.mfa.confirmed ? (
                    <StateChip tone="success">{t("accountSecurity.mfaOn")}</StateChip>
                  ) : (
                    <StateChip tone="warning">{t("accountSecurity.passwordOnly")}</StateChip>
                  )
                }
                metrics={
                  user.lastSeenAt ? formatDateTime(user.lastSeenAt) : t("accountSecurity.neverSignedIn")
                }
              >
                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-ui font-medium">{user.username}</span>
                  <span className="text-label uppercase tracking-label text-ink-3">
                    {user.role}
                  </span>
                  {user.disabled && <StateChip tone="danger">{t("accountSecurity.disabled")}</StateChip>}
                  <span className="text-meta text-ink-3">
                    {(Boolean(user.activeSessions === 1) ? t("accountSecurity.activeSession", { activeSessions: user.activeSessions }) : t("accountSecurity.activeSessions2", { activeSessions: user.activeSessions }))}
                  </span>
                  {user.mfa.confirmed && (
                    <span className="text-meta text-ink-3">
                      {(Boolean(user.mfa.recoveryCodesRemaining === 1) ? t("accountSecurity.recoveryCodeLeft", { recoveryCodesRemaining: user.mfa.recoveryCodesRemaining }) : t("accountSecurity.recoveryCodesLeft", { recoveryCodesRemaining: user.mfa.recoveryCodesRemaining }))}</span>
                  )}
                  <span className="ml-auto flex gap-2">
                    {user.activeSessions > 0 && (
                      <Button
                        onClick={() => revokeSessions.mutate(user.id)}
                        disabled={revokeSessions.isPending || !users.isSuccess || users.isFetching}
                      >{t("accountSecurity.signOutEverywhere")}</Button>
                    )}
                    {user.mfa.enrolled && (
                      <Button disabled={!users.isSuccess || users.isFetching} onClick={() => setResetting(user)}>{t("accountSecurity.resetSecondFactor")}</Button>
                    )}
                  </span>
                </div>
              </LedgerRow>
            ))}
          </div>
        </>
      )}

      {resetting && users.data !== undefined && (
        <form
          className="mt-4 border-l-4 border-danger bg-danger/10 px-4 py-3"
          onSubmit={(e: FormEvent<HTMLFormElement>) => {
            e.preventDefault();
            if (!users.isSuccess || users.isFetching) return;
            const data = new FormData(e.currentTarget);
            reset.mutate({
              id: resetting.id,
              adminPassword: String(data.get("adminPassword") ?? ""),
              reason: String(data.get("reason") ?? ""),
              revokeSessions: data.get("revokeSessions") !== null,
            });
          }}
        >
          <p className="text-ui font-medium">{t("accountSecurity.resetTheSecondFactorFor", { username: resetting.username })}</p>
          <p className="mt-1 text-meta text-ink-2">{t("accountSecurity.thisDestroysTheirAuthenticatorSecret")}</p>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <FormField
              label={t("accountSecurity.yourPassword")}
              htmlFor="admin-password"
              hint={t("accountSecurity.reEnteredSoABorrowed")}
            >
              <TextInput
                id="admin-password"
                name="adminPassword"
                type="password"
                autoComplete="current-password"
                required
              />
            </FormField>
            <FormField
              label={t("accountSecurity.reason")}
              htmlFor="reset-reason"
              hint={t("accountSecurity.recordedInTheAuditLog")}
            >
              <TextInput id="reset-reason" name="reason" minLength={3} required />
            </FormField>
          </div>
          <label className="mt-3 flex items-center gap-2 text-ui text-ink-2">
            <input type="checkbox" name="revokeSessions" defaultChecked />{t("accountSecurity.alsoSignThisAccountOut")}</label>
          <DirtyFormActions native additionalDirty={reset.isPending || reset.isError} busy={reset.isPending} label={t("accountSecurity.resetSecondFactor")} className="mt-3 flex flex-wrap gap-2">
            <Button type="submit" variant="primary" disabled={reset.isPending || !users.isSuccess || users.isFetching}>
              {reset.isPending ? t("accountSecurity.resetting") : t("accountSecurity.resetSecondFactor")}
            </Button>
            <Button disabled={reset.isPending} onClick={() => setResetting(null)}>{t("accountSecurity.cancel")}</Button>
          </DirtyFormActions>
        </form>
      )}

      {result && (
        <p role="status" className="mt-3 text-ui text-success">
          {result}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-3 text-ui text-danger">
          {error}
        </p>
      )}
      {!users.isPending && <UserManagement users={rows} />}
      {!users.isPending && rows.length > 0 && <AccountMediaTypes users={rows} />}
      <AdultDomainSettings />
    </Panel>
  );
}

export type { SessionRow };

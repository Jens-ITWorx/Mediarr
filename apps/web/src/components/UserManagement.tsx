import { DirtyFormActions } from "./DirtyFormActions.js";
import { useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { Button, FormField, SelectInput, TextInput } from "./ui/index.js";
import { t } from "../i18n/messages.js";
import { ROLES, roleRightsRows } from "../lib/role-rights.js";
import { UiIcon } from "./UiIcon.js";

const ROLE_LABEL: Record<string, string> = {
  get admin() { return t("userManagement.adminEverythingIncludingConfigurationAnd"); },
  get operator() { return t("userManagement.operatorSearchDownloadAndJob"); },
  get user() { return t("userManagement.viewerReadOnly"); },
};

/**
 * Accounts and roles (TODO 322). Every change re-enters the acting admin's password; the server
 * also needs a recent second factor, ends the target's sessions on a role change or disable, and
 * never demotes or disables the last active admin.
 */
export function UserManagement({
  users,
}: {
  users: {
    id: string;
    username: string;
    role: string;
    disabled: boolean;
    adultAccess?: boolean;
  }[];
}) {
  const qc = useQueryClient();
  const [mode, setMode] = useState<"none" | "add" | "change">("none");
  const [message, setMessage] = useState<string | null>(null);
  const done = (text: string) => {
    setMessage(text);
    setMode("none");
    void qc.invalidateQueries({ queryKey: ["admin", "users"] });
  };
  const add = useMutation({
    mutationFn: (body: {
      username: string;
      password: string;
      role: string;
      adminPassword: string;
    }) =>
      api<{ username: string; role: string }>("/admin/users", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    onSuccess: (user) =>
      done(t("residual.account_value0_created_as_value1_1b481c", { value0: user.username, value1: user.role === "user" ? t("userManagement.viewer") : user.role })),
  });
  // the change form always starts from the selected account's CURRENT role and status, so only
  // what the admin actually edits is sent
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = users.find((user) => user.id === selectedId) ?? users[0];
  const [draftRole, setDraftRole] = useState(selected?.role ?? "user");
  const [draftDisabled, setDraftDisabled] = useState(selected?.disabled ?? false);
  const [draftAdult, setDraftAdult] = useState(selected?.adultAccess === true);
  const pick = (id: string) => {
    const user = users.find((entry) => entry.id === id);
    setSelectedId(id);
    setDraftRole(user?.role ?? "user");
    setDraftDisabled(user?.disabled ?? false);
    setDraftAdult(user?.adultAccess === true);
  };
  const change = useMutation({
    mutationFn: async (body: {
      id: string;
      role: string;
      disabled: boolean;
      adultAccess: boolean;
      adminPassword: string;
    }) => {
      const target = users.find((user) => user.id === body.id);
      if (!target) throw new Error(t("userManagement.selectAnAccount"));
      const applied: string[] = [];
      try {
        if (target.role !== body.role) {
          await api(`/admin/users/${body.id}/role`, {
            method: "PUT",
            body: JSON.stringify({ role: body.role, adminPassword: body.adminPassword }),
          });
          applied.push("role");
        }
        if (target.disabled !== body.disabled) {
          await api(`/admin/users/${body.id}/disabled`, {
            method: "PUT",
            body: JSON.stringify({ disabled: body.disabled, adminPassword: body.adminPassword }),
          });
          applied.push(body.disabled ? "disabled" : "re-enabled");
        }
        if ((target.adultAccess === true) !== body.adultAccess) {
          await api(`/admin/users/${body.id}/adult-access`, {
            method: "PUT",
            body: JSON.stringify({ granted: body.adultAccess, adminPassword: body.adminPassword }),
          });
          applied.push(body.adultAccess ? "adult content access granted" : "adult content access revoked");
        }
      } catch (error) {
        void qc.invalidateQueries({ queryKey: ["admin", "users"] });
        throw new Error(
          applied.length > 0
            ? t("userManagement.onlyPartOfTheChange", { applied: applied.join(", "), message: (error as Error).message })
            : (error as Error).message
        );
      }
      if (applied.length === 0) throw new Error(t("userManagement.nothingChangedForThisAccount"));
      return applied;
    },
    onSuccess: (applied) =>
      done(
        applied.some((entry) => entry === "role" || entry === "disabled" || entry === "re-enabled")
          ? t("residual.access_updated_value0_the_account_was_signed_out_eve_792fef", { value0: applied.join(", ") })
          : t("residual.access_updated_value0_it_applies_on_the_account_s_ne_29a7a6", { value0: applied.join(", ") })
      ),
  });
  const error = add.error ?? change.error;
  return (
    <div className="mt-5 border-t border-rule pt-4">
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => setMode(mode === "add" ? "none" : "add")}>{t("userManagement.addAccount")}</Button>
        <Button onClick={() => setMode(mode === "change" ? "none" : "change")}>{t("userManagement.changeAccess")}</Button>
      </div>
      <RoleRightsTable />
      {mode === "add" && (
        <form
          className="mt-3 grid gap-3 sm:grid-cols-2"
          onSubmit={(event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            add.mutate({
              username: String(data.get("username") ?? ""),
              password: String(data.get("password") ?? ""),
              role: String(data.get("role") ?? "user"),
              adminPassword: String(data.get("adminPassword") ?? ""),
            });
          }}
        >
          <FormField label={t("userManagement.username")} htmlFor="new-username">
            <TextInput
              id="new-username"
              name="username"
              autoComplete="off"
              minLength={2}
              required
            />
          </FormField>
          <FormField label={t("userManagement.initialPassword")} htmlFor="new-password" hint={t("userManagement.atLeast10Characters")}>
            <TextInput
              id="new-password"
              name="password"
              type="password"
              autoComplete="new-password"
              minLength={10}
              required
            />
          </FormField>
          <FormField label={t("userManagement.role")} htmlFor="new-role">
            <SelectInput id="new-role" name="role" defaultValue="user">
              {Object.entries(ROLE_LABEL).map(([role, label]) => (
                <option key={role} value={role}>
                  {label}
                </option>
              ))}
            </SelectInput>
          </FormField>
          <FormField label={t("userManagement.yourPassword")} htmlFor="add-admin-password">
            <TextInput
              id="add-admin-password"
              name="adminPassword"
              type="password"
              autoComplete="current-password"
              required
            />
          </FormField>
          <div className="sm:col-span-2">
            <DirtyFormActions native busy={add.isPending} label={t("userManagement.createAccount")} cancel onCancel={() => setMode("none")} className="flex flex-wrap gap-2"><Button type="submit" variant="primary" disabled={add.isPending}>
              {add.isPending ? t("userManagement.creating") : t("userManagement.createAccount")}
            </Button></DirtyFormActions>
          </div>
        </form>
      )}
      {mode === "change" && (
        <form
          className="mt-3 grid gap-3 sm:grid-cols-2"
          onSubmit={(event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            if (!selected) return;
            change.mutate({
              id: selected.id,
              role: draftRole,
              disabled: draftDisabled,
              adultAccess: draftAdult,
              adminPassword: String(data.get("adminPassword") ?? ""),
            });
          }}
        >
          <FormField label={t("userManagement.account")} htmlFor="change-user">
            <SelectInput
              id="change-user"
              value={selected?.id ?? ""}
              onChange={(event) => pick(event.target.value)}
              required
            >
              {users.map((user) => (
                <option key={user.id} value={user.id}>
                  {user.username} ({user.role === "user" ? t("userManagement.viewer") : user.role}
                  {user.disabled ? t("userManagement.disabled") : ""})
                </option>
              ))}
            </SelectInput>
          </FormField>
          <FormField label={t("userManagement.newRole")} htmlFor="change-role">
            <SelectInput
              id="change-role"
              value={draftRole}
              onChange={(event) => setDraftRole(event.target.value)}
            >
              {Object.entries(ROLE_LABEL).map(([role, label]) => (
                <option key={role} value={role}>
                  {label}
                </option>
              ))}
            </SelectInput>
          </FormField>
          <label className="flex items-center gap-2 text-ui text-ink-2 sm:col-span-2">
            <input
              type="checkbox"
              checked={draftDisabled}
              onChange={(event) => setDraftDisabled(event.target.checked)}
            />{t("userManagement.disableThisAccountItCannot")}</label>
          <label className="flex items-center gap-2 text-ui text-ink-2 sm:col-span-2">
            <input
              type="checkbox"
              checked={draftAdult}
              onChange={(event) => setDraftAdult(event.target.checked)}
            />{t("userManagement.adultContentAccessTheOptional")}</label>
          <FormField label={t("userManagement.yourPassword")} htmlFor="change-admin-password">
            <TextInput
              id="change-admin-password"
              name="adminPassword"
              type="password"
              autoComplete="current-password"
              required
            />
          </FormField>
          <div className="sm:col-span-2">
            <DirtyFormActions native additionalDirty={!!selected && (draftRole !== selected.role || draftDisabled !== selected.disabled || draftAdult !== (selected.adultAccess === true))} revision={JSON.stringify([draftRole, draftDisabled, draftAdult])} busy={change.isPending} label={t("userManagement.changeAccess")} cancel onCancel={() => { if (selected) pick(selected.id); setMode("none"); }} className="flex flex-wrap gap-2"><Button type="submit" variant="primary" disabled={change.isPending}>
              {change.isPending ? t("userManagement.saving") : t("userManagement.apply")}
            </Button></DirtyFormActions>
          </div>
        </form>
      )}
      {message && (
        <p role="status" className="mt-3 text-ui text-success">
          {message}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-3 text-ui text-danger">
          {error.message}
        </p>
      )}
    </div>
  );
}


/** SN102: what each role may do, from the matrix the server enforces. */
function RoleRightsTable() {
  return (
    <details className="mt-3 rounded-panel border border-rule bg-canvas/40 px-3 py-2 text-ui">
      <summary className="flex min-h-11 cursor-pointer items-center text-ink-2 md:min-h-0">{t("roleRights.title")}</summary>
      <div className="mt-2 overflow-x-auto">
        <table className="w-full min-w-[22rem] text-left text-meta">
          <thead>
            <tr className="border-b border-rule text-label uppercase tracking-label text-ink-3">
              <th scope="col" className="py-1.5 pr-3 font-medium">{t("roleRights.action")}</th>
              {ROLES.map((role) => (
                <th key={role} scope="col" className="px-2 py-1.5 text-center font-medium">
                  {t(`roleRights.role.${role}`)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {roleRightsRows().map((row) => (
              <tr key={row.action} className="border-b border-rule/60 last:border-0">
                <th scope="row" className="py-1.5 pr-3 font-normal text-ink-2">{t(row.labelKey)}</th>
                {ROLES.map((role) => (
                  <td key={role} className="px-2 py-1.5 text-center">
                    <UiIcon
                      name={row.allowed[role] ? "check" : "remove"}
                      className={row.allowed[role] ? "text-success" : "text-ink-3"}
                    />
                    <span className="sr-only">{row.allowed[role] ? t("roleRights.allowed") : t("roleRights.denied")}</span>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

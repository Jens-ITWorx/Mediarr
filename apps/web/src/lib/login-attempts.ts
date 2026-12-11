import { t } from "../i18n/messages.js";

/** ST093: one row of recent failed sign-in evidence, as the server reports it. */
export interface LoginAttempt {
  scope: "pair" | "address" | "account";
  ip: string | null;
  username: string | null;
  failures: number;
  lockedUntil: string | null;
  lastAttemptAt: string;
}

/** "mfa" is the server's shared pseudo-name for second-factor attempts, not a real account. */
export function loginAttemptLabel(row: LoginAttempt): string {
  const name = row.username === "mfa" ? t("st093.secondFactor") : row.username;
  if (row.scope === "address") return t("st093.address", { ip: row.ip ?? "?" });
  if (row.scope === "account") return t("st093.account", { name: name ?? "?" });
  return t("st093.pair", { ip: row.ip ?? "?", name: name ?? "?" });
}

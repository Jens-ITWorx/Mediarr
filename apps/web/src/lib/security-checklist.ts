import { t } from "../i18n/messages.js";

export interface SecurityCheck {
  key: "mfa" | "passkey" | "recoveryCodes" | "tokenExpiry";
  label: string;
  done: boolean;
  /** what still needs doing, when not done */
  todo: string | null;
  /** the panel on this page that fixes it */
  anchor: string;
}

/** Below this many unused recovery codes the account is one lost phone from a lockout. */
export const RECOVERY_CODE_FLOOR = 3;

/**
 * ST090 — the security checklist at the top of Security: second factor on, a passkey registered,
 * recovery codes kept, no API token without an end date. Token state is only known to admins;
 * without it that check is left out rather than guessed.
 */
export function securityChecklist(input: {
  mfaConfirmed: boolean | undefined;
  passkeys: number | undefined;
  recoveryCodesRemaining: number | undefined;
  tokens?: readonly { expiresAt: string | null; revokedAt: string | null; expired: boolean }[] | undefined;
}): SecurityCheck[] {
  const checks: SecurityCheck[] = [];
  if (input.mfaConfirmed !== undefined)
    checks.push({
      key: "mfa",
      label: t("securityChecklist.mfa"),
      done: input.mfaConfirmed,
      todo: input.mfaConfirmed ? null : t("securityChecklist.mfaTodo"),
      anchor: "security-mfa",
    });
  if (input.passkeys !== undefined)
    checks.push({
      key: "passkey",
      label: t("securityChecklist.passkey"),
      done: input.passkeys > 0,
      todo: input.passkeys > 0 ? null : t("securityChecklist.passkeyTodo"),
      anchor: "security-passkeys",
    });
  if (input.mfaConfirmed && input.recoveryCodesRemaining !== undefined) {
    const enough = input.recoveryCodesRemaining >= RECOVERY_CODE_FLOOR;
    checks.push({
      key: "recoveryCodes",
      label: t("securityChecklist.recoveryCodes"),
      done: enough,
      todo: enough
        ? null
        : t("securityChecklist.recoveryCodesTodo", { count: input.recoveryCodesRemaining }),
      anchor: "security-mfa",
    });
  }
  if (input.tokens) {
    const open = input.tokens.filter((token) => !token.revokedAt && !token.expired && !token.expiresAt).length;
    checks.push({
      key: "tokenExpiry",
      label: t("securityChecklist.tokenExpiry"),
      done: open === 0,
      todo: open === 0 ? null : t("securityChecklist.tokenExpiryTodo", { count: open }),
      anchor: "security-tokens",
    });
  }
  return checks;
}

/**
 * VI077: an icon for a passkey from what its owner named it and how it is stored — a phone, a
 * computer, a hardware key, or a synced passkey when the name says nothing.
 */
export function passkeyIcon(name: string, deviceType: string, backedUp: boolean): "smartphone" | "laptop" | "key" | "cloud_sync" | "passkey" {
  const value = name.toLowerCase();
  if (/(phone|iphone|android|pixel|galaxy|gsm|telefoon|mobiel|ipad|tablet)/.test(value)) return "smartphone";
  if (/(yubi|security key|sleutel|hardware|titan|solo|nitro|fido)/.test(value)) return "key";
  if (/(mac|laptop|desktop|windows|pc\b|computer|linux|chromebook|werk|work)/.test(value)) return "laptop";
  if (backedUp || deviceType === "multiDevice") return "cloud_sync";
  return deviceType === "singleDevice" ? "key" : "passkey";
}

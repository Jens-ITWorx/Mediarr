import { api } from "./api.js";
import { consumeOneTimeResponse } from "./issued-token.js";

export interface MfaEnrollmentSecret {
  secret: string;
  otpauthUri: string;
}

export interface MfaRecoveryCodes {
  recoveryCodes: string[];
}

export function enrollMfaOnce(reveal: (value: MfaEnrollmentSecret) => void): Promise<void> {
  return consumeOneTimeResponse(
    () => api<MfaEnrollmentSecret>("/auth/mfa/enroll", { method: "POST" }),
    reveal
  );
}

export function confirmMfaOnce(
  code: string,
  reveal: (value: MfaRecoveryCodes) => void
): Promise<void> {
  return consumeOneTimeResponse(
    () =>
      api<MfaRecoveryCodes>("/auth/mfa/confirm", {
        method: "POST",
        body: JSON.stringify({ code }),
      }),
    reveal
  );
}

export function regenerateMfaRecoveryCodesOnce(
  password: string,
  reveal: (value: MfaRecoveryCodes) => void
): Promise<void> {
  return consumeOneTimeResponse(
    () =>
      api<MfaRecoveryCodes>("/auth/mfa/recovery-codes", {
        method: "POST",
        body: JSON.stringify({ password }),
      }),
    reveal
  );
}

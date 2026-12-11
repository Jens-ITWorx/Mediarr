/**
 * SN079 / SN083: small sign-in decisions.
 *
 * SN083: in Mediarr a passkey is the second factor after the password. When the server says this
 * account has one and the browser can use it, the passkey is offered first and the code form folds
 * away under it.
 *
 * SN079: right after the first administrator account is created, one screen offers strong sign-in
 * (authenticator, then a passkey for this device) with Skip. The marker lives in sessionStorage of
 * this tab only and holds no secret.
 */
export function passkeyFirstAvailable(passkeyAvailable: boolean, browserSupportsPasskeys: boolean): boolean {
  return passkeyAvailable && browserSupportsPasskeys;
}

const FRESH_SETUP_KEY = "mediarr.setup.fresh";

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function storage(): StorageLike | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

export function markFreshSetup(store: StorageLike | null = storage()): void {
  try {
    store?.setItem(FRESH_SETUP_KEY, "1");
  } catch {
    /* private mode: the offer is simply not shown */
  }
}

export function isFreshSetup(store: StorageLike | null = storage()): boolean {
  try {
    return store?.getItem(FRESH_SETUP_KEY) === "1";
  } catch {
    return false;
  }
}

export function clearFreshSetup(store: StorageLike | null = storage()): void {
  try {
    store?.removeItem(FRESH_SETUP_KEY);
  } catch {
    /* nothing to clear */
  }
}

/** The offer shows only for an administrator who just created the first account on this tab. */
export function showsStrongSignInOffer(fresh: boolean, role: string | null | undefined, mfaEnabled: boolean | null | undefined): boolean {
  return fresh && role === "admin" && mfaEnabled !== true;
}

# Passkeys (WebAuthn) setup and acceptance checklist

Everything under "Manual ceremonies" needs a real device, biometric or security key. Mediarr's automated lane (virtual CTAP2 in Chrome, plus the server negative-path suite) proves
the protocol; it cannot consent to a Windows Hello, Touch ID or FIDO2 prompt on your behalf.
Record the observed result for each manual ceremony.

## Precondition: an origin browsers accept

An install reached as `http://<lan-ip>:9494` is **not** a valid WebAuthn origin: it is plain HTTP on
an IP address. Browsers refuse the ceremony (no secure context) and an IP can never be a relying-party
id. **Security → Passkeys → Passkey readiness** shows exactly which checks are BLOCKED and the remedy;
it is also available as `GET /api/v1/auth/passkeys/readiness`.

Infrastructure steps (one-time):

1. Pick a stable hostname, e.g. `mediarr.example.com` or `mediarr.lan`, resolvable from every device
   that will use a passkey.
2. Terminate TLS in front of the container with a certificate browsers trust without a warning
   (public CA via the existing reverse proxy, or an internal CA installed on every device).
3. Set in the deploy environment and redeploy:
   ```yaml
   MEDIARR_PUBLIC_URL: "https://mediarr.example" # scheme + host [+ port] only
   MEDIARR_SECURE_COOKIES: "1"
   MEDIARR_TRUSTED_PROXIES: "<proxy IP or CIDR>"
   ```
4. Open `https://mediarr.example/security` and confirm the readiness panel reports **ready**
   (relying-party id = the hostname, origin match READY, secure cookies READY, proxy trusted READY).
   Expected: no BLOCKED check. If a check is BLOCKED the panel names the variable to fix.
5. If OIDC is enabled, register the redirect URI the panel prints
   (`https://mediarr.example/api/v1/auth/oidc/callback`) at the identity provider.

Changing the hostname later invalidates every registered passkey (the RP id is part of the
credential); users must re-enrol.

## Manual ceremonies (record result: PASS / FAIL + date + device)

Prerequisites: TOTP enabled, recovery codes saved, signed in on the HTTPS hostname.

| #   | Ceremony                              | Steps                                                                                                          | Expected result                                                                            |
| --- | ------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 1   | Platform registration (Windows Hello) | Security → Passkeys → name "Desktop Hello" → **This device** → Add passkey → complete the Windows Hello prompt | Row appears with device type _platform_, "backed up" state shown; no console error         |
| 2   | Platform registration (Touch ID)      | Same on a Mac/iPhone with **This device**                                                                      | Row appears; iCloud-synced passkeys show _multiDevice / backed up_                         |
| 3   | Roaming registration (security key)   | name "YubiKey" → **Hardware security key** → touch the key, enter PIN                                          | Row appears with device type _singleDevice_; PIN prompt was required (user verification)   |
| 4   | Login with platform passkey           | Sign out → username + password → **Use a passkey** → OS prompt                                                 | Session created; Security shows _last used_ updated for that passkey                       |
| 5   | Login with roaming key                | Sign out → password → **Use a passkey** → touch key                                                            | Session created; other passkeys' _last used_ unchanged                                     |
| 6   | Multiple credentials                  | With ≥2 passkeys registered, sign in and pick the second one in the OS chooser                                 | The chosen credential's _last used_ changes, the other does not                            |
| 7   | Step-up                               | Wait >15 min after login → Security → change a security control → re-verify with a passkey                     | Control unlocks; audit event `security.step-up` present                                    |
| 8   | Cancellation                          | Start registration, cancel the OS prompt                                                                       | Friendly error "cancelled or rejected"; no row created; a retry works                      |
| 9   | Wrong origin                          | Open Mediarr via a different hostname/IP and try to register                                                   | Readiness panel BLOCKED; registration disabled with the reason; server returns 403/409     |
| 10  | Credential removal                    | Remove one passkey                                                                                             | Row gone; that authenticator can no longer complete step 4/5; the others still can         |
| 11  | Recovery                              | Remove all passkeys, sign in with password + recovery code                                                     | Login succeeds; a new passkey can be enrolled afterwards                                   |
| 12  | Device loss simulation                | Admin: reset MFA for the account                                                                               | All passkeys and TOTP removed; account forced to re-enrol; passkey login no longer offered |

Automated coverage already present (no manual action): registration/step-up/login with a virtual
CTAP2 authenticator (`passkeys-browser.e2e.test.ts`), origin binding and challenge scoping
(`passkeys.test.ts`), expired/reused/forged ceremonies, origin and IP rejections, readiness verdicts
and credential removal (`passkeys-readiness.test.ts`).

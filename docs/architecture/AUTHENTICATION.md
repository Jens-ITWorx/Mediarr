# Authentication architecture

Mediarr uses one local-account authentication plane. Passwords are Argon2id hashes, sessions are
opaque signed-cookie credentials whose raw value is never stored, and every local second-factor login
is a password-first exchange through a short-lived, single-use database challenge. Optional OIDC is
an additional sign-in ceremony for an explicitly linked local account; it is not a second account
system and never replaces Mediarr's recovery authorities.

## Passkeys

Passkeys are WebAuthn second factors, not a parallel account system and not an identity-provider
substitute. A user first enables TOTP and receives recovery codes; a recent second-factor step-up is
then required to add or remove a passkey. This keeps a durable recovery path when a synced passkey or
hardware authenticator is lost.

The browser ceremony uses `@simplewebauthn/browser` and the server verifies it with
`@simplewebauthn/server`. Registration requires user verification and requests a discoverable
credential where available. Mediarr stores the credential id, COSE public key, signature counter,
transports, device/back-up classification and operator label. Private keys and biometric data never
reach Mediarr.

Every ceremony persists its challenge, purpose, user, RP ID, exact origin and expiry. Verification
requires all of them, consumes the ceremony atomically, and updates the signature counter. During
login, credential ids are returned only after password proof; successful verification atomically
consumes both the WebAuthn ceremony and the original MFA challenge before a session is minted.
An authenticated user can also use an existing passkey as the fresh-MFA proof that unlocks sensitive
account controls for 15 minutes. This step-up ceremony cannot be exchanged for a new session.

Registration offers an explicit authenticator choice. **This device** asks the platform
authenticator (Windows Hello, Touch ID, Android screen lock); **hardware security key** asks for a
roaming authenticator such as a USB/NFC FIDO2 key. The choice is a browser hint, while the signed
result is verified identically and always requires user verification.

Disabling or administratively resetting MFA deletes TOTP material, recovery codes, passkeys and all
outstanding second-factor ceremonies together. Passkey lifecycle routes are explicit
`SECURITY_CONTROL` exemptions under DENY_ALL; assertion routes are explicit `AUTH_CONTROL`
exemptions so Shadow Observe cannot lock an operator out.

## OpenID Connect (optional SSO)

OIDC uses Authorization Code + PKCE. It is disabled unless the deployment supplies an issuer, client
id and canonical `MEDIARR_PUBLIC_URL`. A client secret is optional so both confidential and public
OIDC clients can be supported when the provider advertises the corresponding token-endpoint method.

The protocol boundary is deliberately narrow:

- the authorization `state` is 256-bit, stored only as SHA-256, expires after ten minutes and is
  consumed exactly once; expired ceremony rows are deleted opportunistically at the next begin, so
  the table stays bounded without a scheduler;
- every ceremony is additionally bound to the browser that began it: the raw state is set as a
  signed, HttpOnly, SameSite=Lax transaction cookie at begin time and must match the callback's
  `state` parameter. A callback forced onto a browser that never initiated the flow (login CSRF /
  session fixation) is rejected without consuming the server-side state or contacting the provider;
- the PKCE verifier and OIDC nonce are HMAC-derived from the opaque state and the deployment secret,
  so neither is stored;
- the configured issuer identifier is preserved verbatim (never URL-normalized) because discovery
  and ID-token `iss` comparison are byte-exact per OIDC Core;
- discovery, token and JWKS requests use Mediarr's bounded SSRF/DNS-rebinding-safe HTTP client;
- ID tokens are signature-verified locally and must satisfy issuer, audience/authorized-party,
  expiry/not-before/issued-at and nonce checks;
- access and refresh tokens are ignored after the callback and are never stored;
- callback `code`, `state` and `session_state` values are redacted from application request logs.

An external identity is **issuer + subject**. Email, username and display-name claims are merely
operator-visible evidence and never auto-link an account. The operator must first sign in locally,
provide the local password and, when enrolled, have fresh Mediarr MFA assurance before starting the
link ceremony. A subject already linked to another account and a second subject at the same issuer
for the same account both fail closed.

OIDC does not silently weaken MFA. By default an OIDC login to an MFA-enrolled Mediarr account
continues into the existing TOTP/recovery-code/passkey challenge. A deployment may explicitly map
specific OIDC `amr` or `acr` values as trusted MFA assurance with `MEDIARR_OIDC_TRUSTED_AMR` or
`MEDIARR_OIDC_TRUSTED_ACR`; only exact allowlisted values count. That same explicit mapping permits
an already-linked account to use the provider for the 15-minute security-control step-up window.
Provider authentication that lacks a trusted assurance value never substitutes for local MFA.

Local password, TOTP, recovery codes and passkeys remain available after linking and remain the
recovery path if the IdP is unavailable. Unlinking SSO requires the local password and fresh local MFA
where applicable. Mediarr does not perform RP-initiated single logout in this slice; signing out ends
the Mediarr session only.

OIDC login is an `AUTH_CONTROL` exemption under DENY_ALL. Link/unlink and external assurance step-up
are `SECURITY_CONTROL` exemptions. These ceremonies mutate authentication state only; they do not
exempt media, filesystem, integration or download effects from Shadow Observe.

## Deployment requirements

WebAuthn and OIDC are origin-bound. Production use therefore requires HTTPS and a hostname; raw IP
addresses are rejected for `MEDIARR_PUBLIC_URL` because browsers cannot use them as WebAuthn
relying-party domains. Browsers allow plain HTTP only for `localhost` development. Set
`MEDIARR_PUBLIC_URL` to the exact public origin (for example `https://mediarr.example`) when using a
reverse proxy. Mediarr compares WebAuthn ceremonies with that origin and uses it as the fixed OIDC
callback base. Configure the proxy's IP/CIDR in `MEDIARR_TRUSTED_PROXIES`; forwarded headers are not
trusted by default.

For OIDC, register exactly this redirect URI at the provider:

`<MEDIARR_PUBLIC_URL>/api/v1/auth/oidc/callback`

The WebAuthn RP ID is intentionally stable. Changing the hostname means credentials registered under
the old hostname cannot authenticate under the new one and must be re-enrolled. Changing the public
origin also requires the OIDC redirect URI registration to be updated at the provider.

## Readiness diagnostics (P0B)

`GET /api/v1/auth/passkeys/readiness` (authenticated) and the Security → Passkeys panel explain,
before any ceremony, whether this deployment and this browser can use passkeys: pinned public origin,
secure context (HTTPS or localhost), DNS relying-party id, request-origin match, forwarded-header
trust, Secure cookies and the OIDC redirect URI, each with a remedy. The browser adds its own facts
(secure context, WebAuthn API, platform authenticator, conditional mediation). Registration stays
disabled while any check is BLOCKED. Manual ceremonies: `docs/deployment/PASSKEYS.md`.

## Deliberate residuals

- Automated passkey acceptance uses Chrome's virtual CTAP2 authenticator and performs real key
  generation, attestation and signed registration/step-up/login assertions. A physical Windows Hello,
  Touch ID or hardware-key prompt is left to the operator because only they can consent to their OS
  ceremony.
- Passwordless/discoverable-credential passkey login is not claimed; the current passkey flow
  intentionally avoids exposing account or credential existence before password proof.
- OIDC protocol behavior is mock/provider-contract verified without bundling an IdP or credentials.
  A deployment-specific live OIDC acceptance remains `BLOCKED_EXTERNAL` until an operator configures
  a disposable/real IdP client and its redirect URI.

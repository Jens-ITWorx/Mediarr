# Seerr Integration — External Portal, Native-Feeling Fulfillment

## Boundary

**Seerr remains separate. Mediarr must not replace Seerr's discovery/request portal.**

Mediarr is the fulfillment/automation system behind Seerr.

## Compatibility strategy

Current Seerr configuration is built around Sonarr and Radarr services, including API keys, profiles, root folders, scan behavior and automatic-search settings. The least disruptive user experience is therefore a **Sonarr/Radarr Compatibility Gateway** in Mediarr.

### Personas

Expose logically separate compatibility personas:
- `sonarr-compat` for series/anime requests;
- `radarr-compat` for movie requests.

They can share one Mediarr server/process while presenting service-specific endpoints/contracts to Seerr.

Do **not** model Mediarr internally as Sonarr/Radarr. The gateway maps compatibility DTOs/commands to Mediarr application commands.

## Contract discovery — no guessing

At M12:
1. inspect current Seerr official docs/OpenAPI and source integration clients;
2. enumerate every Sonarr/Radarr endpoint + field Seerr currently reads/writes;
3. record them in a versioned compatibility contract;
4. create contract fixtures/tests;
5. if practical, run a real Seerr container against Mediarr and capture actual request traces;
6. implement only required compatibility behavior plus safe version/status endpoints, not an unnecessary full clone of Sonarr/Radarr APIs.

Likely concepts include system status, quality profiles, root folders, lookup/add, monitored/season settings, search commands and library status — but implementation must be based on current evidence, not this assumption.

## Mapping

### Seerr quality profile
Map compatibility profile IDs to Mediarr Policy Bundles. IDs presented to Seerr must be stable.

### Root folders
Expose eligible Mediarr library roots in the expected compatibility shape. Respect domain/policy restrictions.

### 4K / alternate services
If Seerr expects separate normal/4K Radarr/Sonarr instances, Mediarr may expose multiple **virtual compatibility personas** mapping to different Mediarr policies/root folders without requiring multiple Mediarr installations.

### Add/request
Seerr-approved add calls create an internal `FulfillmentRequest`/media monitor intent, then enqueue search according to Seerr's configured automatic-search flag and Mediarr policy.

### Status scan
Compatibility endpoints reflect Mediarr's monitored/available/requested state so Seerr's scan sees existing media correctly.

## Direct Seerr connector

In addition to the compatibility gateway, implement a direct Seerr integration adapter for:
- connectivity/version diagnostics using Seerr API key (`X-Api-Key`);
- optional request/status reconciliation;
- inbound webhook event ingestion where useful;
- link-outs from Mediarr admin UI to the relevant Seerr item/request;
- integration health.

Do not require Seerr database access.

## Security

Use distinct scoped API tokens for compatibility personas. Do not reuse Mediarr's master admin credential. Rate-limit and audit request-side mutations.

## UX

Integration Center should show:
- Seerr connection health;
- detected version;
- movie persona endpoint/API key;
- series persona endpoint/API key;
- mapped policies/root folders;
- last webhook/sync;
- test request simulation;
- concise setup instructions.

The ideal experience: user replaces Radarr/Sonarr with Mediarr, changes Seerr service URLs/API keys, chooses Mediarr-exposed profiles/root folders, and Seerr continues working normally.

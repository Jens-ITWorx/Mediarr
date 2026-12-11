# ADR 0004 — No PWA service worker for 1.0

Date: 2026-08-25 · Status: accepted

## Context

The M12 UX prompt left a PWA/service-worker decision open: installable app, offline shell,
push notifications.

## Decision

Ship 1.0 WITHOUT a service worker.

- Mediarr is a server console: every meaningful screen is live data (jobs, downloads,
  decisions). An offline shell that renders stale automation state is actively misleading.
- Stale-cache bugs after upgrades are the classic service-worker failure mode; for a
  self-hosted tool upgraded via container pulls, cache-busting complexity buys nothing.
- Web Push (the one real PWA win) is deferred with the notification-mesh residuals — ntfy/
  Gotify/Telegram already deliver push to phones today, without VAPID key management.

A `manifest.webmanifest` (name/icon/theme, installable tab) MAY ship without a worker; that
is cosmetic and carries no cache risk.

## Consequences

- Revisit only with a concrete offline or Web Push requirement, as its own design pass.

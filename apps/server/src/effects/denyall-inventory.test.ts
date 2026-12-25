import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "../app.js";
import {
  DENY_ALL_EXEMPTION_INVENTORY,
  GUARDED_PREFIXES,
  MUTATING_METHODS,
  exemptionForPath,
  isExempt,
  type DenyAllExemptionClass,
} from "../plugins/effectGuard.js";
import { createRuntime, type Runtime } from "../services/runtime.js";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
const routes: { method: string; url: string }[] = [];

const REAL_UUID = randomUUID();
const REAL_SESSION_ID = "8c48e2ae96f5b6d1";

function concrete(url: string): string {
  switch (url) {
    case "/api/v1/metadata/artwork-credentials/:key":
      return "/api/v1/metadata/artwork-credentials/tmdb";
    case "/api/v1/account/sessions/:id":
      return `/api/v1/account/sessions/${REAL_SESSION_ID}`;
    case "/api/v1/admin/users/:id/mfa/reset":
      return `/api/v1/admin/users/${REAL_UUID}/mfa/reset`;
    case "/api/v1/admin/users/:id/sessions/revoke":
      return `/api/v1/admin/users/${REAL_UUID}/sessions/revoke`;
    case "/api/v1/admin/users/:id/role":
      return `/api/v1/admin/users/${REAL_UUID}/role`;
    case "/api/v1/admin/users/:id/adult-access":
      return `/api/v1/admin/users/${REAL_UUID}/adult-access`;
    case "/api/v1/admin/users/:id/disabled":
      return `/api/v1/admin/users/${REAL_UUID}/disabled`;
    case "/api/v1/auth/passkeys/:id":
      return "/api/v1/auth/passkeys/AbCdEfGhIjKlMnOp";
    case "/api/v1/policy/sources/:id/preview":
      return `/api/v1/policy/sources/${REAL_UUID}/preview`;
    case "/api/v1/integrity/duplicate-copies/:candidateId/remediations":
      return `/api/v1/integrity/duplicate-copies/${"a".repeat(64)}/remediations`;
    default:
      return url.replace(/:[^/]+/g, REAL_UUID);
  }
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-denyall-inv-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 30, dataDir: tmp });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
    onRoute: (r) => {
      const methods = Array.isArray(r.method) ? r.method : [r.method];
      for (const m of methods) routes.push({ method: m.toUpperCase(), url: r.url });
    },
  });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await dbCtx?.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

const EXPECTED_EXEMPT = [
  "/api/v1/integrations/:id/media-collections/preview",
  "/api/v1/integrations/media-server/preview",
  "/api/v1/telegram/download-actions/:id/callback",
  "/api/v1/integrations/trakt/watchlist/preview",
  "/api/v1/observe-intents",
  "/api/v1/observe-intents/:id",
  "/api/v1/integrations/:id/music-account/preview",
  "/api/v1/games/metadata/credentials",
  "/api/v1/games/:id/artwork/search",
  "/api/v1/games/:id/artwork",
  "/api/v1/music/artists/:id/source-link",
  "/api/v1/music/artists/:id/catalog/refresh",
  "/api/v1/music/deduplication/recover-lock",
  "/api/v1/music/deduplication/scan",
  "/api/v1/music/deduplication/plans",
  "/api/v1/integrity/audio-duplicates/plans",
  "/api/v1/integrity/duplicate-assessments",
  "/api/v1/integrity/duplicate-assessments/:id/review",
  "/api/v1/integrity/audio-duplicates/plans/:id/approve",
  "/api/v1/integrity/audio-duplicates/plans/:id/revalidate",
  "/api/v1/integrity/audio-duplicates/plans/:id/remediations",
  "/api/v1/integrity/audio-duplicates/recover-lock",
  "/api/v1/integrity/duplicate-copies/:candidateId/remediations",
  "/api/v1/integrity/duplicate-copy-remediations/recover-lock",
  "/api/v1/integrity/repairs/dry-run",
  "/api/v1/integrity/repairs/plans",
  "/api/v1/workbench/existing-libraries/jobs/:id/cancel",
  "/api/v1/metadata/artwork-credentials/:key",
  "/api/v1/download-clients/:id/credentials",
  "/api/v1/download-clients/:id/disable-duplicate",
  // Reviewed narrowing only: current Observe/drain/CAS/ownership checks; no enable or adapter call.
  "/api/v1/download-clients/:id/disable-unused",
  "/api/v1/download-clients/:id/prepare-path-mappings",
  "/api/v1/download-clients/:id/prepare-deluge-replacement",
  "/api/v1/download-clients/:id/domain-categories",
  "/api/v1/migration/arr/profile-roots",
  "/api/v1/migration/registration-roots",
  "/api/v1/migration/daily-services",
  "/api/v1/operations/attention/:id/resolve-deluge-rejection",
  "/api/v1/migration/takeover/preview",
  "/api/v1/migration/takeover/backup",
  "/api/v1/download-clients/adoption/preview",
  "/api/v1/download-clients/adoption/apply",
  "/api/v1/download-clients/adoption/batches",
  "/api/v1/download-clients/adoption/batches/:id/items/:itemId/resolve",
  "/api/v1/download-clients/adoption/batches/:id/apply",
  "/api/v1/download-clients/adoption/adoptions/:grabId/release",
  "/api/v1/migration/takeover/transition",
  "/api/v1/migration/takeover/rollback",
  "/api/v1/account/password",
  "/api/v1/account/sessions/:id",
  "/api/v1/account/sessions/revoke-others",
  "/api/v1/admin/users/:id/mfa/reset",
  "/api/v1/admin/users/:id/sessions/revoke",
  "/api/v1/admin/users",
  "/api/v1/admin/users/:id/role",
  "/api/v1/admin/users/:id/adult-access",
  "/api/v1/admin/users/:id/disabled",
  "/api/v1/auth/login",
  "/api/v1/auth/logout",
  "/api/v1/auth/session/extend",
  "/api/v1/system/backups/:name/download-ticket",
  "/api/v1/tokens",
  "/api/v1/tokens/:id/revoke",
  "/api/v1/system/backups/:name/verify",
  "/api/v1/system/backups/:name/restore-drill",
  "/api/v1/migration/conflict-reviews",
  "/api/v1/migration/arr/apply",
  "/api/v1/auth/mfa-policy",
  "/api/v1/auth/mfa/confirm",
  "/api/v1/auth/mfa/disable",
  "/api/v1/auth/mfa/enroll",
  "/api/v1/auth/mfa/recovery-codes",
  "/api/v1/auth/mfa/step-up",
  "/api/v1/auth/mfa/verify",
  "/api/v1/auth/mfa/passkey/options",
  "/api/v1/auth/mfa/passkey/verify",
  "/api/v1/auth/oidc/link",
  "/api/v1/auth/oidc/login",
  "/api/v1/auth/oidc/step-up",
  "/api/v1/auth/passkeys/:id",
  "/api/v1/auth/passkeys/register/options",
  "/api/v1/auth/passkeys/register/verify",
  "/api/v1/auth/passkeys/step-up/options",
  "/api/v1/auth/passkeys/step-up/verify",
  "/api/v1/auth/setup",
  "/api/v1/auth/restore/list",
  "/api/v1/auth/restore/preview",
  "/api/v1/auth/restore/stage",
  "/api/v1/download-clients/observe",
  "/api/v1/migration/aonarr/preview",
  "/api/v1/migration/arr/files/reconcile",
  "/api/v1/migration/source-links",
  "/api/v1/migration/source-links/:id",
  "/api/v1/migration/source-links/local",
  "/api/v1/migration/source-links/sync",
  "/api/v1/migration/source-items/review",
  "/api/v1/workbench/existing-libraries/scan",
  "/api/v1/migration/arr/preview",
  "/api/v1/migration/arr/backup/preview",
  "/api/v1/migration/arr/quality-bases/preview",
  "/api/v1/migration/arr/quality-bases/apply",
  "/api/v1/migration/radarr/links-rules/preview",
  "/api/v1/migration/radarr/links-rules/apply",
  "/api/v1/migration/sonarr/links-rules/preview",
  "/api/v1/migration/sonarr/links-rules/apply",
  "/api/v1/migration/prowlarr/reconcile",
  "/api/v1/migration/prowlarr/credentials/preview",
  "/api/v1/migration/prowlarr/credentials/apply",
  "/api/v1/migration/prowlarr/takeover",
  "/api/v1/library/empty-movie-root",
  "/api/v1/migration/shadow/compare",
  "/api/v1/naming/preview",
  "/api/v1/operations/changes/plan-root",
  "/api/v1/operations/changes/plan-profile",
  "/api/v1/operations/changes/plan-naming",
  "/api/v1/config-drafts",
  "/api/v1/config-drafts/:id",
  "/api/v1/operations/changes/plan-representation",
  "/api/v1/series/:id/file-assignments/:fileAssetId/review",
  "/api/v1/movies/:id/file-assignments/:fileAssetId/review",
  "/api/v1/music/albums/:albumId/file-assignments/:fileAssetId/review",
  "/api/v1/operations/mode",
  "/api/v1/operations/observe",
  "/api/v1/policy/formats/test",
  "/api/v1/policy/formats/test-recent",
  "/api/v1/policy/formats/plan",
  "/api/v1/policy/formats/rollback/plan",
  "/api/v1/migration/formats/repair/preview",
  "/api/v1/policy/release-lab",
  "/api/v1/policy/release-restrictions/test",
  "/api/v1/policy/sources/:id/preview",
  "/api/v1/policy/simulate",
  "/api/v1/policy/effective",
  "/api/v1/policy/for",
  "/api/v1/policy/for/simulate",
  "/api/v1/series/season-pass/review",
  "/api/v1/workbench/orphans/preview",
  "/api/v1/games/wishlist/search",
  "/api/v1/download-clients/:id/vpn/observe",
  "/api/v1/workbench/scans",
  "/api/v1/workbench/scans/:id/cancel",
  "/api/v1/workbench/scans/:id/retry",
  "/api/v1/config/export",
  "/api/v1/config/import/preview",
  "/api/v1/resources/impact",
  "/api/v1/recovery/video/reconstruct/preview",
  "/api/v1/recovery/video/reconstruct-series/preview",
  "/api/v1/recovery/video/reconstruct-series-pack/preview",
  "/api/v1/workbench/plan",
  "/api/v1/download-clients/:id/speed-mode/preview",
  "/api/v1/migration/letterboxd/preview",
  "/api/v1/video/watched-downsize/:profileId/:sourceRepresentationId/preview",
  "/api/v1/audiobooks/:id/audible-proposal/preview",
  "/api/v1/periodicals/:publicationId/issues/:issueId/read",
  "/api/v1/integrations/:id/reading-progress/preview",
  "/api/v1/integrations/:id/reading-progress/read",
  "/api/v1/integrations/:id/music-play-count/preview",
  "/api/v1/integrations/:id/music-playlists/preview",
  "/api/v1/integrations/:id/music-playlists/m3u",
  "/api/v1/comics/issues/:id/creators/observe",
  "/api/v1/comics/creators/index",
  "/api/v1/download-clients/:id/jobs/:externalId/move-completed/preview",
  "/api/v1/integrations/:id/music-listening-gaps/preview",
  "/api/v1/integrations/:id/music-play-count/coverage",
  "/api/v1/integrations/:id/music-play-count/refresh-status",
  "/api/v1/integrations/:id/music-play-count/refresh",
  "/api/v1/creator-follows/people/search",
  "/api/v1/creator-follows/preview",
  "/api/v1/integrations/:id/music-play-count/read",
  "/api/v1/series/:id/episode-order/options",
  "/api/v1/series/:id/episode-order/preview",
  "/api/v1/workbench/scan",
  "/api/v1/workbench/unregistered-media/analyze",
  "/api/v1/podcasts/preview",
  "/api/v1/periodicals/preview",
  "/api/v1/assistant/ask",
  "/api/v1/subtitles/search",
  "/api/v1/workbench/plans",
  "/api/v1/representation-profiles/:id/retention/:fileAssetId",
  "/api/v1/workbench/repairs/preview",
  "/api/v1/workbench/representation-gaps/preview",
  "/release-push/test",
  // D2b: reviewed own-bookkeeping pruning (DB rows only; re-authorized as MAINTENANCE)
  "/api/v1/system/retention/prune",
  // Owner decision 2026-11-12: queues the library integrity scan (re-authorized as MAINTENANCE)
  "/api/v1/library/integrity/scan",
].sort();

const EXPECTED_CLASSIFICATION: Record<string, DenyAllExemptionClass> = {
  "/api/v1/games/metadata/credentials": "SECURITY_CONTROL",
  "/api/v1/games/:id/artwork/search": "READ_ONLY_ANALYSIS",
  "/api/v1/games/:id/artwork": "LIBRARY_TRUTH_OBSERVATION",
  "/api/v1/music/artists/:id/source-link": "LIBRARY_TRUTH_OBSERVATION",
  "/api/v1/music/artists/:id/catalog/refresh": "READ_ONLY_ANALYSIS",
  "/api/v1/music/deduplication/recover-lock": "OPERATIONAL_AUDIT",
  "/api/v1/music/deduplication/scan": "READ_ONLY_ANALYSIS",
  "/api/v1/music/deduplication/plans": "OPERATIONAL_AUDIT",
  "/api/v1/integrity/audio-duplicates/plans": "OPERATIONAL_AUDIT",
  "/api/v1/integrity/duplicate-assessments": "OPERATIONAL_AUDIT",
  "/api/v1/integrity/duplicate-assessments/:id/review": "OPERATIONAL_AUDIT",
  "/api/v1/integrity/audio-duplicates/plans/:id/approve": "OPERATIONAL_AUDIT",
  "/api/v1/integrity/audio-duplicates/plans/:id/revalidate": "OPERATIONAL_AUDIT",
  "/api/v1/integrity/audio-duplicates/plans/:id/remediations": "OPERATIONAL_AUDIT",
  "/api/v1/integrity/audio-duplicates/recover-lock": "OPERATIONAL_AUDIT",
  "/api/v1/integrity/duplicate-copies/:candidateId/remediations": "OPERATIONAL_AUDIT",
  "/api/v1/integrity/duplicate-copy-remediations/recover-lock": "OPERATIONAL_AUDIT",
  "/api/v1/integrity/repairs/dry-run": "READ_ONLY_ANALYSIS",
  "/api/v1/integrity/repairs/plans": "OPERATIONAL_AUDIT",
  "/api/v1/migration/takeover/preview": "OPERATIONAL_AUDIT",
  "/api/v1/migration/takeover/backup": "RECOVERY_SNAPSHOT",
  "/api/v1/download-clients/adoption/preview": "OPERATIONAL_AUDIT",
  "/api/v1/download-clients/adoption/apply": "LIBRARY_TRUTH_OBSERVATION",
  "/api/v1/download-clients/adoption/batches": "OPERATIONAL_AUDIT",
  "/api/v1/download-clients/adoption/batches/:id/items/:itemId/resolve": "OPERATIONAL_AUDIT",
  "/api/v1/download-clients/adoption/batches/:id/apply": "LIBRARY_TRUTH_OBSERVATION",
  "/api/v1/download-clients/adoption/adoptions/:grabId/release": "LIBRARY_TRUTH_OBSERVATION",
  "/api/v1/migration/takeover/transition": "SECURITY_CONTROL",
  "/api/v1/migration/takeover/rollback": "SECURITY_CONTROL",
  "/api/v1/account/password": "SECURITY_CONTROL",
  "/api/v1/metadata/artwork-credentials/:key": "SECURITY_CONTROL",
  "/api/v1/download-clients/:id/credentials": "SECURITY_CONTROL",
  "/api/v1/download-clients/:id/disable-duplicate": "SECURITY_CONTROL",
  "/api/v1/download-clients/:id/disable-unused": "SECURITY_CONTROL",
  "/api/v1/download-clients/:id/prepare-path-mappings": "CONFIGURATION_IMPORT",
  "/api/v1/download-clients/:id/prepare-deluge-replacement": "CONFIGURATION_IMPORT",
  "/api/v1/download-clients/:id/domain-categories": "CONFIGURATION_IMPORT",
  "/api/v1/migration/arr/profile-roots": "CONFIGURATION_IMPORT",
  "/api/v1/migration/registration-roots": "CONFIGURATION_IMPORT",
  "/api/v1/migration/daily-services": "CONFIGURATION_IMPORT",
  "/api/v1/operations/attention/:id/resolve-deluge-rejection": "OPERATIONAL_AUDIT",
  "/api/v1/account/sessions/:id": "SECURITY_CONTROL",
  "/api/v1/account/sessions/revoke-others": "SECURITY_CONTROL",
  "/api/v1/admin/users/:id/mfa/reset": "SECURITY_CONTROL",
  "/api/v1/admin/users/:id/sessions/revoke": "SECURITY_CONTROL",
  "/api/v1/admin/users": "SECURITY_CONTROL",
  "/api/v1/admin/users/:id/role": "SECURITY_CONTROL",
  "/api/v1/admin/users/:id/adult-access": "SECURITY_CONTROL",
  "/api/v1/admin/users/:id/disabled": "SECURITY_CONTROL",
  "/api/v1/auth/login": "AUTH_CONTROL",
  "/api/v1/auth/logout": "AUTH_CONTROL",
  "/api/v1/auth/session/extend": "AUTH_CONTROL",
  "/api/v1/system/backups/:name/download-ticket": "SECURITY_CONTROL",
  "/api/v1/tokens": "SECURITY_CONTROL",
  "/api/v1/tokens/:id/revoke": "SECURITY_CONTROL",
  "/api/v1/system/backups/:name/verify": "READ_ONLY_ANALYSIS",
  "/api/v1/system/backups/:name/restore-drill": "RECOVERY_SNAPSHOT",
  "/api/v1/migration/conflict-reviews": "OPERATIONAL_AUDIT",
  "/api/v1/migration/arr/apply": "CONFIGURATION_IMPORT",
  "/api/v1/auth/mfa/confirm": "SECURITY_CONTROL",
  "/api/v1/auth/mfa/disable": "SECURITY_CONTROL",
  "/api/v1/auth/mfa/enroll": "SECURITY_CONTROL",
  "/api/v1/auth/mfa/recovery-codes": "SECURITY_CONTROL",
  "/api/v1/auth/mfa/step-up": "SECURITY_CONTROL",
  "/api/v1/auth/mfa-policy": "SECURITY_CONTROL",
  "/api/v1/auth/mfa/verify": "AUTH_CONTROL",
  "/api/v1/auth/mfa/passkey/options": "AUTH_CONTROL",
  "/api/v1/auth/mfa/passkey/verify": "AUTH_CONTROL",
  "/api/v1/auth/oidc/link": "SECURITY_CONTROL",
  "/api/v1/auth/oidc/login": "AUTH_CONTROL",
  "/api/v1/auth/oidc/step-up": "SECURITY_CONTROL",
  "/api/v1/auth/passkeys/:id": "SECURITY_CONTROL",
  "/api/v1/auth/passkeys/register/options": "SECURITY_CONTROL",
  "/api/v1/auth/passkeys/register/verify": "SECURITY_CONTROL",
  "/api/v1/auth/passkeys/step-up/options": "SECURITY_CONTROL",
  "/api/v1/auth/passkeys/step-up/verify": "SECURITY_CONTROL",
  "/api/v1/auth/setup": "AUTH_CONTROL",
  "/api/v1/auth/restore/list": "AUTH_CONTROL",
  "/api/v1/auth/restore/preview": "AUTH_CONTROL",
  "/api/v1/auth/restore/stage": "RECOVERY_SNAPSHOT",
  "/api/v1/migration/aonarr/preview": "OPERATIONAL_AUDIT",
  "/api/v1/download-clients/observe": "LIBRARY_TRUTH_OBSERVATION",
  "/api/v1/migration/arr/files/reconcile": "LIBRARY_TRUTH_OBSERVATION",
  "/api/v1/migration/source-links": "CONFIGURATION_IMPORT",
  "/api/v1/migration/source-links/:id": "CONFIGURATION_IMPORT",
  "/api/v1/migration/source-links/local": "CONFIGURATION_IMPORT",
  "/api/v1/migration/source-links/sync": "CONFIGURATION_IMPORT",
  "/api/v1/migration/source-items/review": "CONFIGURATION_IMPORT",
  "/api/v1/workbench/existing-libraries/scan": "LIBRARY_TRUTH_OBSERVATION",
  "/api/v1/workbench/existing-libraries/jobs/:id/cancel": "SECURITY_CONTROL",
  "/api/v1/migration/arr/preview": "OPERATIONAL_AUDIT",
  "/api/v1/migration/arr/backup/preview": "OPERATIONAL_AUDIT",
  "/api/v1/migration/arr/quality-bases/preview": "OPERATIONAL_AUDIT",
  "/api/v1/migration/arr/quality-bases/apply": "CONFIGURATION_IMPORT",
  "/api/v1/migration/radarr/links-rules/preview": "OPERATIONAL_AUDIT",
  "/api/v1/migration/radarr/links-rules/apply": "CONFIGURATION_IMPORT",
  "/api/v1/migration/sonarr/links-rules/preview": "OPERATIONAL_AUDIT",
  "/api/v1/migration/sonarr/links-rules/apply": "CONFIGURATION_IMPORT",
  "/api/v1/migration/prowlarr/reconcile": "OPERATIONAL_AUDIT",
  "/api/v1/migration/prowlarr/credentials/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/migration/prowlarr/credentials/apply": "CONFIGURATION_IMPORT",
  "/api/v1/migration/prowlarr/takeover": "CONFIGURATION_IMPORT",
  "/api/v1/library/empty-movie-root": "CONFIGURATION_IMPORT",
  "/api/v1/migration/shadow/compare": "LIBRARY_TRUTH_OBSERVATION",
  "/api/v1/naming/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/operations/changes/plan-root": "READ_ONLY_ANALYSIS",
  "/api/v1/operations/changes/plan-profile": "READ_ONLY_ANALYSIS",
  "/api/v1/operations/changes/plan-naming": "READ_ONLY_ANALYSIS",
  "/api/v1/config-drafts": "PLANNING_DRAFT",
  "/api/v1/config-drafts/:id": "PLANNING_DRAFT",
  "/api/v1/operations/changes/plan-representation": "READ_ONLY_ANALYSIS",
  "/api/v1/series/:id/file-assignments/:fileAssetId/review": "READ_ONLY_ANALYSIS",
  "/api/v1/movies/:id/file-assignments/:fileAssetId/review": "READ_ONLY_ANALYSIS",
  "/api/v1/music/albums/:albumId/file-assignments/:fileAssetId/review": "READ_ONLY_ANALYSIS",
  "/api/v1/operations/mode": "SECURITY_CONTROL",
  "/api/v1/operations/observe": "SECURITY_CONTROL",
  "/api/v1/policy/formats/plan": "READ_ONLY_ANALYSIS",
  "/api/v1/policy/formats/rollback/plan": "READ_ONLY_ANALYSIS",
  "/api/v1/migration/formats/repair/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/policy/formats/test": "READ_ONLY_ANALYSIS",
  "/api/v1/policy/formats/test-recent": "READ_ONLY_ANALYSIS",
  "/api/v1/policy/release-lab": "READ_ONLY_ANALYSIS",
  "/api/v1/policy/release-restrictions/test": "READ_ONLY_ANALYSIS",
  "/api/v1/policy/simulate": "READ_ONLY_ANALYSIS",
  "/api/v1/policy/effective": "READ_ONLY_ANALYSIS",
  "/api/v1/policy/for": "READ_ONLY_ANALYSIS",
  "/api/v1/policy/for/simulate": "READ_ONLY_ANALYSIS",
  "/api/v1/series/season-pass/review": "READ_ONLY_ANALYSIS",
  "/api/v1/workbench/orphans/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/games/wishlist/search": "READ_ONLY_ANALYSIS",
  "/api/v1/download-clients/:id/vpn/observe": "LIBRARY_TRUTH_OBSERVATION",
  "/api/v1/workbench/scans": "LIBRARY_TRUTH_OBSERVATION",
  "/api/v1/workbench/scans/:id/cancel": "LIBRARY_TRUTH_OBSERVATION",
  "/api/v1/workbench/scans/:id/retry": "LIBRARY_TRUTH_OBSERVATION",
  "/api/v1/config/export": "READ_ONLY_ANALYSIS",
  "/api/v1/config/import/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/resources/impact": "READ_ONLY_ANALYSIS",
  "/api/v1/policy/sources/:id/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/recovery/video/reconstruct/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/recovery/video/reconstruct-series/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/recovery/video/reconstruct-series-pack/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/workbench/plan": "READ_ONLY_ANALYSIS",
  "/api/v1/download-clients/:id/speed-mode/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/migration/letterboxd/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/video/watched-downsize/:profileId/:sourceRepresentationId/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/audiobooks/:id/audible-proposal/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/periodicals/:publicationId/issues/:issueId/read": "READ_ONLY_ANALYSIS",
  "/api/v1/integrations/:id/reading-progress/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/integrations/:id/reading-progress/read": "READ_ONLY_ANALYSIS",
  "/api/v1/integrations/:id/music-play-count/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/integrations/:id/media-collections/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/integrations/media-server/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/telegram/download-actions/:id/callback": "AUTH_CONTROL",
  "/api/v1/integrations/trakt/watchlist/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/observe-intents": "PLANNING_DRAFT",
  "/api/v1/observe-intents/:id": "PLANNING_DRAFT",
  "/api/v1/integrations/:id/music-account/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/integrations/:id/music-playlists/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/integrations/:id/music-playlists/m3u": "READ_ONLY_ANALYSIS",
  "/api/v1/comics/issues/:id/creators/observe": "LIBRARY_TRUTH_OBSERVATION",
  "/api/v1/comics/creators/index": "LIBRARY_TRUTH_OBSERVATION",
  "/api/v1/download-clients/:id/jobs/:externalId/move-completed/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/integrations/:id/music-listening-gaps/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/integrations/:id/music-play-count/coverage": "READ_ONLY_ANALYSIS",
  "/api/v1/integrations/:id/music-play-count/refresh-status": "READ_ONLY_ANALYSIS",
  "/api/v1/integrations/:id/music-play-count/refresh": "LIBRARY_TRUTH_OBSERVATION",
  "/api/v1/creator-follows/people/search": "READ_ONLY_ANALYSIS",
  "/api/v1/creator-follows/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/integrations/:id/music-play-count/read": "READ_ONLY_ANALYSIS",
  "/api/v1/series/:id/episode-order/options": "READ_ONLY_ANALYSIS",
  "/api/v1/series/:id/episode-order/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/workbench/plans": "OPERATIONAL_AUDIT",
  "/api/v1/representation-profiles/:id/retention/:fileAssetId": "OPERATIONAL_AUDIT",
  "/api/v1/workbench/scan": "READ_ONLY_ANALYSIS",
  "/api/v1/workbench/unregistered-media/analyze": "READ_ONLY_ANALYSIS",
  "/api/v1/podcasts/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/periodicals/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/assistant/ask": "READ_ONLY_ANALYSIS",
  "/api/v1/subtitles/search": "READ_ONLY_ANALYSIS",
  "/api/v1/workbench/repairs/preview": "READ_ONLY_ANALYSIS",
  "/api/v1/workbench/representation-gaps/preview": "READ_ONLY_ANALYSIS",
  "/release-push/test": "OPERATIONAL_AUDIT",
  "/api/v1/system/retention/prune": "BOOKKEEPING_MAINTENANCE",
  "/api/v1/library/integrity/scan": "LIBRARY_TRUTH_OBSERVATION",
};

describe("V4-C1e exhaustive deny-all inventory (routes)", () => {
  it("EVERY mutating route is hosted under a guarded prefix â€” nothing can bypass at a new root", () => {
    const mutating = routes.filter((r) => MUTATING_METHODS.has(r.method));
    expect(mutating.length).toBeGreaterThan(50);
    const unguarded = [
      ...new Set(
        mutating
          .filter((r) => !GUARDED_PREFIXES.some((p) => r.url.startsWith(p)))
          .map((r) => `${r.method} ${r.url}`)
      ),
    ].sort();
    expect(unguarded).toEqual([]);
  });

  it("the guard's EXEMPT set exactly equals the reviewed allowlist (no silent over-exemption)", () => {
    const mutating = routes.filter((r) => MUTATING_METHODS.has(r.method));
    const exempt = [
      ...new Set(mutating.filter((r) => isExempt(concrete(r.url))).map((r) => r.url)),
    ].sort();
    expect(exempt).toEqual(EXPECTED_EXEMPT);

    const inventory = Object.fromEntries(
      DENY_ALL_EXEMPTION_INVENTORY.map((entry) => [entry.route, entry.classification])
    );
    expect(inventory).toEqual(EXPECTED_CLASSIFICATION);
    expect(
      DENY_ALL_EXEMPTION_INVENTORY.filter((entry) =>
        ["PRODUCT_MUTATION", "EXTERNAL_EFFECT", "FILESYSTEM_EFFECT"].includes(entry.classification)
      )
    ).toEqual([]);

    for (const route of EXPECTED_EXEMPT) {
      expect(exemptionForPath(concrete(route))?.route, route).toBe(route);
    }
  });

  it("behavioral: the guarded /webhooks ingress remains fail-closed under DENY_ALL (503)", async () => {
    await dbCtx.handle.db
      .insertInto("app_settings")
      .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
      .onConflict((oc) => oc.column("key").doUpdateSet({
        value: (eb) => eb.ref("excluded.value"),
        updated_at: (eb) => eb.ref("excluded.updated_at"),
      }))
      .execute();
    try {
      const res = await app.inject({
        method: "POST",
        url: "/webhooks/plex",
        payload: { event: "library.new" },
      });
      expect(res.statusCode, JSON.stringify(res.json())).toBe(503);
      expect(res.json().code).toBe("EFFECT_DENIED");
    } finally {
      await dbCtx.handle.db
        .updateTable("app_settings")
        .set({ value: "0", updated_at: nowIso() })
        .where("key", "=", "runtime.denyAllSideEffects")
        .execute();
    }
  });
});

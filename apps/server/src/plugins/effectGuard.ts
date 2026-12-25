import { applicationMessage } from "@mediarr/contracts/api-messages";
import type { FastifyInstance } from "fastify";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";

/**
 * V3-C1 (Section 1.5) â€” the central ROUTE half of the DENY_ALL gate (the job half lives in the
 * runtime's registerHandler interceptor). Under the deny-all (Observe/Shadow) profile, every
 * side-effecting HTTP request is refused centrally, *default-closed*: any mutating verb
 * (POST/PUT/PATCH/DELETE) on any `/api/` or `/compat/` route is blocked UNLESS it is explicitly
 * exempted as operational/auth/read-only. A new mutating route therefore cannot silently bypass
 * deny-all â€” it is blocked until someone consciously exempts it (and the effect-route gate test
 * proves business routes stay blocked).
 */

export type DenyAllExemptionClass =
  | "AUTH_CONTROL"
  | "SECURITY_CONTROL"
  | "READ_ONLY_ANALYSIS"
  | "OPERATIONAL_AUDIT"
  | "RECOVERY_SNAPSHOT"
  | "LIBRARY_TRUTH_OBSERVATION"
  // D2b: pruning of Mediarr's own inert bookkeeping rows (see effects/maintenance.ts)
  | "BOOKKEEPING_MAINTENANCE"
  // ST004: preparing a settings change as a draft; writes only config_drafts and applies nothing
  | "PLANNING_DRAFT"
  // Owner decision 2026-11-11: importing an old app's settings into Mediarr's own tables
  | "CONFIGURATION_IMPORT"
  | "PRODUCT_MUTATION"
  | "EXTERNAL_EFFECT"
  | "FILESYSTEM_EFFECT";

export interface DenyAllExemption {
  route: string;
  classification: DenyAllExemptionClass;
  rationale: string;
}

const exact = (
  route: string,
  classification: DenyAllExemption["classification"],
  rationale: string
) => ({ route, classification, rationale, matches: (path: string) => path === route });

const parameterized = (
  route: string,
  pattern: RegExp,
  classification: DenyAllExemption["classification"],
  rationale: string
) => ({ route, classification, rationale, matches: (path: string) => pattern.test(path) });

const UUID_PATH = "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";

/**
 * Complete reviewed exemption inventory. The matcher and audit metadata are one structure. A new
 * mutating route is denied until it appears here with a reviewed non-business-effect rationale.
 * PRODUCT_MUTATION / EXTERNAL_EFFECT / FILESYSTEM_EFFECT are valid classification vocabulary but
 * deliberately absent: those classes may never bypass DENY_ALL.
 */
const EXEMPTIONS = [
  parameterized("/api/v1/operations/attention/:id/resolve-deluge-rejection",
    new RegExp(`^/api/v1/operations/attention/${UUID_PATH}/resolve-deluge-rejection$`, "i"),
    "OPERATIONAL_AUDIT", "Current administrator reviews one stale public incident after a proven terminal Deluge rejection. Only the incident and receipt change."),
  exact("/api/v1/tokens", "SECURITY_CONTROL",
    "during Observe and Partial, current administrators may provision one Seerr library scope; compat writes remain separately guarded"),
  parameterized("/api/v1/tokens/:id/revoke", new RegExp(`^/api/v1/tokens/${UUID_PATH}/revoke$`, "i"),
    "SECURITY_CONTROL", "current administrator can revoke a credential without modifying the library or external state"),
  exact("/api/v1/migration/arr/profile-roots", "CONFIGURATION_IMPORT",
    "current administrator repairs only reviewed imported profile destinations without touching title assignments, realized representations or files"),
  exact("/api/v1/migration/registration-roots", "CONFIGURATION_IMPORT",
    "current administrator registers one reviewed explicitly configured Music, Book or Audiobook mount; writes only root metadata after a verified recovery snapshot"),
  exact("/api/v1/migration/daily-services", "CONFIGURATION_IMPORT",
    "current administrator stages first Plex, subtitle and ntfy settings after a verified snapshot; no external calls or delivery jobs"),
  exact("/api/v1/integrations/media-server/preview", "READ_ONLY_ANALYSIS", "current administrator checks a draft media server via its read-only library endpoint; no credential storage, remote changes or authority grants"),
  parameterized("/api/v1/integrations/:id/media-collections/preview", new RegExp(`^/api/v1/integrations/${UUID_PATH}/media-collections/preview$`, "i"), "READ_ONLY_ANALYSIS", "current administrator reviews exact canonical collection/tag membership and native server/library/owned-collection evidence in an expiring ticket; no remote collection, policy, tag or media mutation"),
  parameterized("/api/v1/telegram/download-actions/:id/callback", new RegExp(`^/api/v1/telegram/download-actions/${UUID_PATH}/callback$`, "i"), "AUTH_CONTROL", "exact Telegram callback verifier consumes a one-use private-chat/admin-bound opaque nonce; Observe records only a definitive inert refusal and never queues or sends an action"),
  exact("/api/v1/integrations/trakt/watchlist/preview", "READ_ONLY_ANALYSIS", "current administrator reviews the exact linked Trakt account in an expiring private ticket; no saved policy, canonical Wanted change or watchlist publication"),
  exact("/api/v1/observe-intents", "PLANNING_DRAFT", "current administrator explicitly remembers only a typed inert personal action; no request body, credentials, review ticket, execution or mode change"),
  parameterized("/api/v1/observe-intents/:id", new RegExp(`^/api/v1/observe-intents/${UUID_PATH}$`, "i"), "PLANNING_DRAFT", "current owner discards only its inert saved action; no execution or product mutation"),
  parameterized("/api/v1/integrations/:id/music-account/preview", new RegExp(`^/api/v1/integrations/${UUID_PATH}/music-account/preview$`, "i"), "READ_ONLY_ANALYSIS", "current administrator explicitly inspects the configured Plex token account; bounded native read, no token, account binding or playlist mutation"),
  parameterized("/api/v1/integrations/:id/music-playlists/preview", new RegExp(`^/api/v1/integrations/${UUID_PATH}/music-playlists/preview$`, "i"), "READ_ONLY_ANALYSIS", "current administrator reviews a bounded canonical music selection and exact configured native account/owned playlist; no native playlist, policy or media mutation"),
  parameterized("/api/v1/integrations/:id/music-playlists/m3u", new RegExp(`^/api/v1/integrations/${UUID_PATH}/music-playlists/m3u$`, "i"), "READ_ONLY_ANALYSIS", "current administrator explicitly downloads the reviewed source-bound M3U selection; bounded original server paths, no native publication or filesystem write"),
  parameterized("/api/v1/comics/issues/:id/creators/observe", new RegExp(`^/api/v1/comics/issues/${UUID_PATH}/creators/observe$`, "i"), "LIBRARY_TRUTH_OBSERVATION", "current administrator observes one exact registered comic source into bounded revision-bound literal-credit cache; no canonical identity, monitoring, provider or media mutation"),
  exact("/api/v1/comics/creators/index", "LIBRARY_TRUTH_OBSERVATION", "current administrator explicitly queues bounded actor/generation/root-bound comic credit observations in the existing READ engine; only observation cache and job bookkeeping change"),
  parameterized("/api/v1/download-clients/:id/jobs/:externalId/move-completed/preview", new RegExp(`^/api/v1/download-clients/${UUID_PATH}/jobs/[^/?]{1,768}/move-completed/preview$`, "i"), "READ_ONLY_ANALYSIS", "current administrator reviews one native job, current configured path mapping and registered download/import folder; private expiring review only, no client, media or persistent operation mutation"),
  parameterized("/api/v1/integrations/:id/music-listening-gaps/preview", new RegExp(`^/api/v1/integrations/${UUID_PATH}/music-listening-gaps/preview$`, "i"), "READ_ONLY_ANALYSIS", "current administrator explicitly reads a bounded period of the configured listening account and exact MusicBrainz album evidence; no identity, follow, acquisition, playback or media mutation"),
  parameterized("/api/v1/integrations/:id/music-play-count/coverage", new RegExp(`^/api/v1/integrations/${UUID_PATH}/music-play-count/coverage$`, "i"), "READ_ONLY_ANALYSIS", "current library scope projects bounded dated account/file observations from Mediarr's own cache; no provider, filesystem or playback mutation"),
  parameterized("/api/v1/integrations/:id/music-play-count/refresh-status", new RegExp(`^/api/v1/integrations/${UUID_PATH}/music-play-count/refresh-status$`, "i"), "READ_ONLY_ANALYSIS", "current library scope reads only existing music observation job status; no enqueue or provider call"),
  parameterized("/api/v1/integrations/:id/music-play-count/refresh", new RegExp(`^/api/v1/integrations/${UUID_PATH}/music-play-count/refresh$`, "i"), "LIBRARY_TRUTH_OBSERVATION", "current administrator explicitly queues bounded account/file-bound provider reads through the existing EXTERNAL_READ job engine; only Mediarr observation cache and job bookkeeping change, no playback, scrobble, binding or media authority"),
  exact("/api/v1/creator-follows/people/search", "READ_ONLY_ANALYSIS", "current administrator explicitly reads bounded exact provider person identities; no follow, canonical identity or monitoring mutation"),
  exact("/api/v1/creator-follows/preview", "READ_ONLY_ANALYSIS", "current administrator reviews provider identity and current native follow defaults through a private expiring ticket; no saved follow or canonical library change"),
  parameterized("/api/v1/integrations/:id/music-play-count/preview", new RegExp(`^/api/v1/integrations/${UUID_PATH}/music-play-count/preview$`, "i"), "READ_ONLY_ANALYSIS", "current administrator's exact account/file music-count binding review; no binding, playback, scrobble or media mutation"),
  parameterized("/api/v1/integrations/:id/music-play-count/read", new RegExp(`^/api/v1/integrations/${UUID_PATH}/music-play-count/read$`, "i"), "READ_ONLY_ANALYSIS", "current library scope reads a dated provider count through its already reviewed exact binding; no playback, retention or media authority"),
  parameterized("/api/v1/integrations/:id/reading-progress/preview",
    new RegExp(`^/api/v1/integrations/${UUID_PATH}/reading-progress/preview$`, "i"), "READ_ONLY_ANALYSIS",
    "current administrator reviews one exact physical library file and configured remote reader account/item; private expiring review, no mapping or media mutation"),
  parameterized("/api/v1/integrations/:id/reading-progress/read",
    new RegExp(`^/api/v1/integrations/${UUID_PATH}/reading-progress/read$`, "i"), "READ_ONLY_ANALYSIS",
    "current authenticated library scope reads presentation-only progress through an already reviewed exact account/file binding; no playback, retention, extraction or media mutation"),
  parameterized("/api/v1/periodicals/:publicationId/issues/:issueId/read",
    new RegExp(`^/api/v1/periodicals/${UUID_PATH}/issues/${UUID_PATH}/read$`, "i"), "READ_ONLY_ANALYSIS",
    "authenticated current-scope bounded reading of the exact registered feed issue; typed sanitized blocks only, no article/enclosure fetch, persisted metadata, job or file effects"),
  parameterized("/api/v1/audiobooks/:id/audible-proposal/preview",
    new RegExp(`^/api/v1/audiobooks/${UUID_PATH}/audible-proposal/preview$`, "i"), "READ_ONLY_ANALYSIS",
    "current administrator's explicit bounded ASIN metadata read through its configured Audiobookshelf connection; private review only, no persisted metadata, file or acquisition mutation"),
  parameterized("/api/v1/video/watched-downsize/:profileId/:sourceRepresentationId/preview",
    new RegExp(`^/api/v1/video/watched-downsize/${UUID_PATH}/${UUID_PATH}/preview$`, "i"), "READ_ONLY_ANALYSIS",
    "administrator-only bounded current source/replacement ownership and import receipt inspection; no acquisition, retirement or media mutation"),
  exact("/api/v1/migration/letterboxd/preview", "READ_ONLY_ANALYSIS", "admin-only bounded uploaded CSV matching; private expiring review only, no history, provider, file or acquisition mutation"),
  exact(
    "/api/v1/games/metadata/credentials",
    "SECURITY_CONTROL",
    "administrator-only encrypted IGDB credential configuration; no library or media mutations"
  ),
  parameterized(
    "/api/v1/games/:id/artwork/search",
    new RegExp(`^/api/v1/games/${UUID_PATH}/artwork/search$`, "i"),
    "READ_ONLY_ANALYSIS",
    "administrator-only bounded game metadata search with no acquisition or file effects"
  ),
  parameterized(
    "/api/v1/games/:id/artwork",
    new RegExp(`^/api/v1/games/${UUID_PATH}/artwork$`, "i"),
    "LIBRARY_TRUTH_OBSERVATION",
    "administrator-reviewed game artwork identity and source metadata only; preserves media files and monitoring"
  ),
  parameterized(
    "/api/v1/music/artists/:id/source-link",
    new RegExp(`^/api/v1/music/artists/${UUID_PATH}/source-link$`, "i"),
    "LIBRARY_TRUTH_OBSERVATION",
    "administrator-reviewed missing artist metadata identity only; preserves albums, monitoring and files and cannot replace an existing identity"
  ),
  parameterized(
    "/api/v1/music/artists/:id/catalog/refresh",
    new RegExp(`^/api/v1/music/artists/${UUID_PATH}/catalog/refresh$`, "i"),
    "READ_ONLY_ANALYSIS",
    "admin-only governed metadata discovery; persists observed catalog pages without album adoption, monitoring or acquisition"
  ),
  exact(
    "/api/v1/music/deduplication/recover-lock",
    "OPERATIONAL_AUDIT",
    "admin-only Observe recovery of a local lock whose owning process is proven dead; no media write"
  ),
  exact(
    "/api/v1/music/deduplication/scan",
    "READ_ONLY_ANALYSIS",
    "admin-only bounded music-file hashing; writes only a durable observation job result"
  ),
  exact(
    "/api/v1/music/deduplication/plans",
    "OPERATIONAL_AUDIT",
    "admin-only immutable exact-content deduplication preview; no media or filesystem mutation"
  ),
  exact(
    "/api/v1/integrity/audio-duplicates/plans",
    "OPERATIONAL_AUDIT",
    "admin-only durable exact-audio duplicate review plan; no media, filesystem, hardlink, recycle or torrent mutation"
  ),
  exact(
    "/api/v1/integrity/duplicate-assessments",
    "OPERATIONAL_AUDIT",
    "admin-only advisory pair assessment with immutable audit; no identity, ownership, media, job or filesystem mutation"
  ),
  parameterized(
    "/api/v1/integrity/duplicate-assessments/:id/review",
    new RegExp(`^/api/v1/integrity/duplicate-assessments/${UUID_PATH}/review$`, "i"),
    "OPERATIONAL_AUDIT",
    "admin-only revisioned advisory reclassification/reopen; byte effects retain separate destructive authorization"
  ),
  parameterized(
    "/api/v1/integrity/audio-duplicates/plans/:id/approve",
    new RegExp(`^/api/v1/integrity/audio-duplicates/plans/${UUID_PATH}/approve$`, "i"),
    "OPERATIONAL_AUDIT",
    "admin-only review approval for an immutable duplicate evidence plan; byte effects remain separately gated"
  ),
  parameterized(
    "/api/v1/integrity/audio-duplicates/plans/:id/revalidate",
    new RegExp(`^/api/v1/integrity/audio-duplicates/plans/${UUID_PATH}/revalidate$`, "i"),
    "OPERATIONAL_AUDIT",
    "admin-only current-evidence revalidation that can only update audit state or fail stale; no media mutation"
  ),
  parameterized(
    "/api/v1/integrity/audio-duplicates/plans/:id/remediations",
    new RegExp(`^/api/v1/integrity/audio-duplicates/plans/${UUID_PATH}/remediations$`, "i"),
    "OPERATIONAL_AUDIT",
    "admin-only complete-file byte verification and immutable remediation journal preview; execute/finalize remain deny-all gated"
  ),
  parameterized(
    "/api/v1/integrity/duplicate-copies/:candidateId/remediations",
    new RegExp(`^/api/v1/integrity/duplicate-copies/[a-f0-9]{64}/remediations$`, "i"),
    "OPERATIONAL_AUDIT",
    "admin-only fresh ownership/root validation, complete-file hashing and immutable journal preview; execute/finalize remain deny-all gated"
  ),
  exact(
    "/api/v1/integrity/repairs/dry-run",
    "READ_ONLY_ANALYSIS",
    "admin-only read-only repair plan projection from current Integrity evidence; persists nothing"
  ),
  exact(
    "/api/v1/integrity/repairs/plans",
    "OPERATIONAL_AUDIT",
    "admin-only durable reviewed Integrity repair plan evidence; step execution remains deny-all gated"
  ),
  exact(
    "/api/v1/integrity/duplicate-copy-remediations/recover-lock",
    "OPERATIONAL_AUDIT",
    "admin-only recovery of a local duplicate-repair lock whose owning process is proven dead; no media write"
  ),
  exact(
    "/api/v1/integrity/audio-duplicates/recover-lock",
    "OPERATIONAL_AUDIT",
    "admin-only release of a verified abandoned local duplicate-remediation process lock; no media or ownership mutation"
  ),
  parameterized(
    "/api/v1/workbench/existing-libraries/jobs/:id/cancel",
    new RegExp(`^/api/v1/workbench/existing-libraries/jobs/${UUID_PATH}/cancel$`, "i"),
    "SECURITY_CONTROL",
    "admin-only cancellation of a verified existing-library observation job; no acquisition or external changes"
  ),
  exact(
    "/api/v1/workbench/existing-libraries/scan",
    "LIBRARY_TRUTH_OBSERVATION",
    "admin-only bounded registered-root inspection and internal file links; no source mutation, acquisition or monitoring activation"
  ),
  parameterized(
    "/api/v1/metadata/artwork-credentials/:key",
    /^\/api\/v1\/metadata\/artwork-credentials\/(tmdb|tvdb|comicvine)$/,
    "SECURITY_CONTROL",
    "admin-only encrypted TMDB, TVDB and ComicVine credential setup; only bounded metadata observation follows"
  ),
  parameterized(
    "/api/v1/system/backups/:name/download-ticket",
    /^\/api\/v1\/system\/backups\/[A-Za-z0-9._-]+\/download-ticket$/,
    "SECURITY_CONTROL",
    "owner-approved (2026-11-11) admin password re-entry that issues a one-minute, single-use, in-memory read ticket for an existing backup file; writes nothing"
  ),
  parameterized(
    "/api/v1/system/backups/:name/verify",
    // "offsite" is its own route family (it contacts the offsite target) and stays refused
    /^\/api\/v1\/system\/backups\/(?!offsite\/)[A-Za-z0-9._-]+\/verify$/,
    "READ_ONLY_ANALYSIS",
    "admin-only checksum and manifest check of an existing backup file; writes nothing"
  ),
  parameterized(
    "/api/v1/system/backups/:name/restore-drill",
    /^\/api\/v1\/system\/backups\/(?!offsite\/)[A-Za-z0-9._-]+\/restore-drill$/,
    "RECOVERY_SNAPSHOT",
    "admin-only restore of an existing backup into a disposable copy; records only the pass/fail proof beside the backups. The cutover checklist asks for this proof while Observe is still on, and the daily backup already runs the same drill under Observe (owner decision 2026-11-11); the live database is never restored"
  ),
  exact(
    "/api/v1/migration/takeover/backup",
    "RECOVERY_SNAPSHOT",
    "admin-only immutable recovery snapshot writes only application backup storage; no caller path, restore, pruning or media effects"
  ),
  exact(
    "/api/v1/download-clients/adoption/preview",
    "OPERATIONAL_AUDIT",
    "immutable explicit observed-job mapping preview; no external effects"
  ),
  exact(
    "/api/v1/download-clients/adoption/apply",
    "LIBRARY_TRUTH_OBSERVATION",
    "admin-reviewed exact observed-job ownership registration with source hold; no enqueue or external mutation"
  ),
  // Ledger #219 batch adoption (reviewed 2026-10-29). Propose/resolve persist only batch review
  // rows (audit/planning); apply/release register or undo local ownership through the same
  // re-inspected evidence path as the one-job apply. None calls a download client, enqueues work
  // or touches media.
  exact(
    "/api/v1/download-clients/adoption/batches",
    "OPERATIONAL_AUDIT",
    "admin-only read-only batch adoption proposal; persists review rows only, no ownership, enqueue or external effect"
  ),
  parameterized(
    "/api/v1/download-clients/adoption/batches/:id/items/:itemId/resolve",
    new RegExp(
      `^/api/v1/download-clients/adoption/batches/${UUID_PATH}/items/${UUID_PATH}/resolve$`,
      "i"
    ),
    "OPERATIONAL_AUDIT",
    "admin-only review decision on one batch item (re-inspected candidate or dismissal); planning rows only"
  ),
  parameterized(
    "/api/v1/download-clients/adoption/batches/:id/apply",
    new RegExp(`^/api/v1/download-clients/adoption/batches/${UUID_PATH}/apply$`, "i"),
    "LIBRARY_TRUTH_OBSERVATION",
    "admin-reviewed per-item ownership registration with source hold via the re-inspected one-job apply body; no enqueue, client call or media effect"
  ),
  parameterized(
    "/api/v1/download-clients/adoption/adoptions/:grabId/release",
    new RegExp(`^/api/v1/download-clients/adoption/adoptions/${UUID_PATH}/release$`, "i"),
    "LIBRARY_TRUTH_OBSERVATION",
    "admin-only undo of a never-imported adoption: local grab/observation ownership only; the download client and files are never touched"
  ),
  exact(
    "/api/v1/migration/takeover/preview",
    "OPERATIONAL_AUDIT",
    "immutable takeover eligibility preview without business effects"
  ),
  exact(
    "/api/v1/migration/takeover/transition",
    "SECURITY_CONTROL",
    "admin-only version-pinned runtime control with revalidated cutover evidence"
  ),
  exact(
    "/api/v1/migration/takeover/rollback",
    "SECURITY_CONTROL",
    "admin-only return to Observe without media changes"
  ),
  exact("/api/v1/auth/login", "AUTH_CONTROL", "password-login control plane"),
  exact("/api/v1/auth/oidc/login", "AUTH_CONTROL", "begin OIDC authorization code + PKCE login"),
  exact("/api/v1/account/password", "SECURITY_CONTROL", "authenticated password rotation"),
  parameterized(
    "/api/v1/download-clients/:id/disable-unused",
    new RegExp(`^/api/v1/download-clients/${UUID_PATH}/disable-unused$`, "i"),
    "SECURITY_CONTROL",
    "admin-only reviewed narrowing of an unused client in persisted Observe with no currently running job; preserves history and makes no external call"
  ),
  parameterized(
    "/api/v1/download-clients/:id/prepare-path-mappings",
    new RegExp(`^/api/v1/download-clients/${UUID_PATH}/prepare-path-mappings$`, "i"),
    "CONFIGURATION_IMPORT",
    "current admin stages equal configured Deluge path prefixes in Observe after a complete read-only queue check"
  ),
  parameterized(
    "/api/v1/download-clients/:id/prepare-deluge-replacement",
    new RegExp(`^/api/v1/download-clients/${UUID_PATH}/prepare-deluge-replacement$`, "i"),
    "CONFIGURATION_IMPORT",
    "current admin registers a verified empty Deluge with a dedicated path, without changing legacy registrations or starting downloads"
  ),
  parameterized(
    "/api/v1/download-clients/:id/domain-categories",
    new RegExp(`^/api/v1/download-clients/${UUID_PATH}/domain-categories$`, "i"),
    "CONFIGURATION_IMPORT",
    "current administrator stages the reviewed movie, series and music labels on the enabled Deluge client in Observe"
  ),
  parameterized(
    "/api/v1/download-clients/:id/disable-duplicate",
    new RegExp(`^/api/v1/download-clients/${UUID_PATH}/disable-duplicate$`, "i"),
    "SECURITY_CONTROL",
    "admin-only narrowing control for an unused equivalent Deluge entry; retains history and makes no external call"
  ),
  parameterized(
    "/api/v1/download-clients/:id/credentials",
    new RegExp(`^/api/v1/download-clients/${UUID_PATH}/credentials$`, "i"),
    "SECURITY_CONTROL",
    "admin-only credential repair for an existing endpoint; no routing change or external call"
  ),
  parameterized(
    "/api/v1/account/sessions/:id",
    /^\/api\/v1\/account\/sessions\/[0-9a-f]{16}$/i,
    "SECURITY_CONTROL",
    "caller-scoped revocation of one 16-hex session-hash prefix"
  ),
  exact(
    "/api/v1/account/sessions/revoke-others",
    "SECURITY_CONTROL",
    "caller-scoped session revocation"
  ),
  parameterized(
    "/api/v1/admin/users/:id/mfa/reset",
    new RegExp(`^/api/v1/admin/users/${UUID_PATH}/mfa/reset$`, "i"),
    "SECURITY_CONTROL",
    "admin-only, password-reverified MFA recovery"
  ),
  exact(
    "/api/v1/admin/users",
    "SECURITY_CONTROL",
    "admin-only, password-reverified account creation; no media effects"
  ),
  parameterized(
    "/api/v1/admin/users/:id/role",
    new RegExp(`^/api/v1/admin/users/${UUID_PATH}/role$`, "i"),
    "SECURITY_CONTROL",
    "admin-only, password-reverified role change with a last-admin guard; no media effects"
  ),
  parameterized(
    "/api/v1/admin/users/:id/adult-access",
    new RegExp(`^/api/v1/admin/users/${UUID_PATH}/adult-access$`, "i"),
    "SECURITY_CONTROL",
    "admin-only, password-reverified grant or revoke of the adult content permission; no media effects"
  ),
  parameterized(
    "/api/v1/admin/users/:id/disabled",
    new RegExp(`^/api/v1/admin/users/${UUID_PATH}/disabled$`, "i"),
    "SECURITY_CONTROL",
    "admin-only, password-reverified account disable/enable with a last-admin guard; no media effects"
  ),
  parameterized(
    "/api/v1/admin/users/:id/sessions/revoke",
    new RegExp(`^/api/v1/admin/users/${UUID_PATH}/sessions/revoke$`, "i"),
    "SECURITY_CONTROL",
    "admin-only emergency session revocation"
  ),
  exact("/api/v1/auth/logout", "AUTH_CONTROL", "end the caller's authenticated session"),
  exact("/api/v1/auth/session/extend", "AUTH_CONTROL", "extend the caller's own session within its absolute bound"),
  exact("/api/v1/auth/setup", "AUTH_CONTROL", "single-use first-boot authentication setup"),
  exact("/api/v1/auth/restore/list", "AUTH_CONTROL", "bootstrap-secret or direct nonproduction loopback plus zero-account proof before bounded local backup listing"),
  exact("/api/v1/auth/restore/preview", "AUTH_CONTROL", "single-use first-boot restore review with bootstrap trust and zero accounts; verifies a local configuration backup without activation"),
  exact("/api/v1/auth/restore/stage", "RECOVERY_SNAPSHOT", "bootstrap-proven empty-install restoration stages one verified local database snapshot under app data; no media writes, live database replacement or job execution; activation requires a new pre-worker startup proof"),
  exact("/api/v1/auth/mfa/verify", "AUTH_CONTROL", "second half of password login"),
  exact(
    "/api/v1/auth/mfa/passkey/options",
    "AUTH_CONTROL",
    "begin password-first passkey assertion"
  ),
  exact(
    "/api/v1/auth/mfa/passkey/verify",
    "AUTH_CONTROL",
    "complete password-first passkey assertion"
  ),
  exact("/api/v1/auth/mfa/enroll", "SECURITY_CONTROL", "begin caller MFA enrollment"),
  exact("/api/v1/auth/mfa/confirm", "SECURITY_CONTROL", "confirm caller MFA enrollment"),
  exact("/api/v1/auth/mfa/step-up", "SECURITY_CONTROL", "refresh caller MFA assurance"),
  exact("/api/v1/auth/mfa-policy", "SECURITY_CONTROL", "deployment MFA enforcement policy"),
  exact("/api/v1/auth/mfa/disable", "SECURITY_CONTROL", "password-and-code gated MFA disable"),
  exact(
    "/api/v1/auth/mfa/recovery-codes",
    "SECURITY_CONTROL",
    "password-and-fresh-MFA-gated recovery-code rotation"
  ),
  exact(
    "/api/v1/auth/passkeys/register/options",
    "SECURITY_CONTROL",
    "begin caller passkey registration"
  ),
  exact(
    "/api/v1/auth/passkeys/register/verify",
    "SECURITY_CONTROL",
    "complete caller passkey registration"
  ),
  exact(
    "/api/v1/auth/passkeys/step-up/options",
    "SECURITY_CONTROL",
    "begin caller passkey step-up"
  ),
  exact(
    "/api/v1/auth/passkeys/step-up/verify",
    "SECURITY_CONTROL",
    "complete caller passkey step-up"
  ),
  parameterized(
    "/api/v1/auth/passkeys/:id",
    /^\/api\/v1\/auth\/passkeys\/[A-Za-z0-9_-]{16,1365}$/,
    "SECURITY_CONTROL",
    "remove one caller-owned base64url passkey credential"
  ),
  exact(
    "/api/v1/auth/oidc/link",
    "SECURITY_CONTROL",
    "caller-scoped OIDC identity link/unlink after password and fresh-MFA proof"
  ),
  exact(
    "/api/v1/auth/oidc/step-up",
    "SECURITY_CONTROL",
    "begin caller-scoped OIDC assurance ceremony"
  ),
  exact(
    "/api/v1/operations/mode",
    "SECURITY_CONTROL",
    "runtime control required to leave deny-all"
  ),
  exact(
    "/api/v1/operations/observe",
    "SECURITY_CONTROL",
    "SHADOW_OBSERVE control required to enter or leave Observe"
  ),
  exact("/api/v1/naming/preview", "READ_ONLY_ANALYSIS", "in-memory filename projection"),
  exact(
    "/api/v1/games/wishlist/search",
    "READ_ONLY_ANALYSIS",
    "admin-only bounded IGDB metadata search; short-lived in-memory review tokens only, no durable intent or external mutation; create/monitor remain guarded"
  ),
  exact(
    "/api/v1/operations/changes/plan-root",
    "READ_ONLY_ANALYSIS",
    "admin-only Change Planner impact count over file paths; no write"
  ),
  exact(
    "/api/v1/operations/changes/plan-representation",
    "READ_ONLY_ANALYSIS",
    "admin-only Change Planner count of slot representations and files for draft slots; no write"
  ),
  exact(
    "/api/v1/config-drafts",
    "PLANNING_DRAFT",
    "admin-only ST004 draft save: writes only config_drafts (no secrets accepted); the draft is applied later through the normal guarded route"
  ),
  parameterized(
    "/api/v1/config-drafts/:id",
    new RegExp(`^/api/v1/config-drafts/${UUID_PATH}$`),
    "PLANNING_DRAFT",
    "admin-only ST004 draft discard: marks a config_drafts row discarded; touches nothing else"
  ),
  exact(
    "/api/v1/operations/changes/plan-naming",
    "READ_ONLY_ANALYSIS",
    "admin-only Change Planner rename projection of draft templates; no rename or save"
  ),
  exact(
    "/api/v1/operations/changes/plan-profile",
    "READ_ONLY_ANALYSIS",
    "admin-only Change Planner evaluation of a draft profile against Hunt eligibility; no write, search or save"
  ),
  parameterized(
    "/api/v1/series/:id/file-assignments/:fileAssetId/review",
    new RegExp(`^/api/v1/series/${UUID_PATH}/file-assignments/${UUID_PATH}/review$`, "i"),
    "READ_ONLY_ANALYSIS",
    "authenticated bounded assignment evidence and selection hash; no database, filesystem or external writes; apply remains gated"
  ),
  parameterized(
    "/api/v1/movies/:id/file-assignments/:fileAssetId/review",
    new RegExp(`^/api/v1/movies/${UUID_PATH}/file-assignments/${UUID_PATH}/review$`, "i"),
    "READ_ONLY_ANALYSIS",
    "authenticated bounded assignment evidence and selection hash; no database, filesystem or external writes; apply remains gated"
  ),
  parameterized(
    "/api/v1/music/albums/:albumId/file-assignments/:fileAssetId/review",
    new RegExp(`^/api/v1/music/albums/${UUID_PATH}/file-assignments/${UUID_PATH}/review$`, "i"),
    "READ_ONLY_ANALYSIS",
    "authenticated bounded Music track assignment evidence and selection hash; no business, filesystem or external writes; apply remains gated"
  ),
  exact(
    "/api/v1/migration/formats/repair/preview",
    "READ_ONLY_ANALYSIS",
    "read-only custom-format repair diff"
  ),
  exact("/api/v1/policy/simulate", "READ_ONLY_ANALYSIS", "in-memory policy simulation"),
  exact(
    "/api/v1/policy/effective",
    "READ_ONLY_ANALYSIS",
    "caller-chain policy resolution from SELECTs and in-memory evaluation only; no settings, jobs or media writes"
  ),
  exact(
    "/api/v1/policy/for",
    "READ_ONLY_ANALYSIS",
    "canonical descriptor policy and representation explanation reads only; no configuration or library mutation"
  ),
  exact(
    "/api/v1/policy/for/simulate",
    "READ_ONLY_ANALYSIS",
    "descriptor-based policy simulation over current reads and caller overrides; never persists the override"
  ),
  exact(
    "/api/v1/series/season-pass/review",
    "READ_ONLY_ANALYSIS",
    "bounded server-derived season monitoring proposal and revision hashes; apply remains separately gated"
  ),
  exact(
    "/api/v1/workbench/orphans/preview",
    "READ_ONLY_ANALYSIS",
    "current orphan ownership, containment and full-byte observation only; creates no plan, job or filesystem effect"
  ),
  // D12: reviewed read-only POSTs that Observe used to refuse
  exact(
    "/api/v1/config/export",
    "READ_ONLY_ANALYSIS",
    "admin-only configuration bundle built from SELECTs only (secrets as references); persists nothing"
  ),
  exact(
    "/api/v1/config/import/preview",
    "READ_ONLY_ANALYSIS",
    "admin-only import plan/diff projection over a caller bundle and current rows; persists nothing (apply stays deny-all gated)"
  ),
  exact(
    "/api/v1/resources/impact",
    "READ_ONLY_ANALYSIS",
    "in-memory impact estimate from caller figures and the governor policy; no read of media, no write"
  ),
  exact("/api/v1/policy/formats/test", "READ_ONLY_ANALYSIS", "in-memory format scoring"),
  exact("/api/v1/policy/formats/test-recent", "READ_ONLY_ANALYSIS", "bounded recorded decision-candidate format evaluation"),
  exact("/api/v1/policy/formats/plan", "READ_ONLY_ANALYSIS", "in-memory policy diff"),
  exact(
    "/api/v1/policy/formats/rollback/plan",
    "READ_ONLY_ANALYSIS",
    "read-only historical policy diff"
  ),
  exact("/api/v1/policy/release-lab", "READ_ONLY_ANALYSIS", "parser and decision projection"),
  exact(
    "/api/v1/policy/release-restrictions/test",
    "READ_ONLY_ANALYSIS",
    "bounded in-memory draft rule evaluation; no configuration, snapshot, job or client write"
  ),
  parameterized(
    "/api/v1/policy/sources/:id/preview",
    new RegExp(`^/api/v1/policy/sources/${UUID_PATH}/preview$`, "i"),
    "READ_ONLY_ANALYSIS",
    "server-computed desired-state diff; sync remains gated"
  ),
  exact("/api/v1/workbench/plan", "READ_ONLY_ANALYSIS", "in-memory import projection"),
  parameterized(
    "/api/v1/download-clients/:id/speed-mode/preview",
    new RegExp(`^/api/v1/download-clients/${UUID_PATH}/speed-mode/preview$`, "i"),
    "READ_ONLY_ANALYSIS",
    "current-admin explicit native mode read and one-shot actor/config-bound memory receipt; no limits, jobs or external mutation"
  ),
  parameterized(
    "/api/v1/series/:id/episode-order/options",
    new RegExp(`^/api/v1/series/${UUID_PATH}/episode-order/options$`, "i"),
    "READ_ONLY_ANALYSIS",
    "current-admin explicit governed provider order read; no canonical identity, selected order, job or media write"
  ),
  parameterized(
    "/api/v1/series/:id/episode-order/preview",
    new RegExp(`^/api/v1/series/${UUID_PATH}/episode-order/preview$`, "i"),
    "READ_ONLY_ANALYSIS",
    "current-admin exact provider/canonical episode comparison and short-lived actor-bound memory preview; applying remains mutation-gated"
  ),
  exact("/api/v1/workbench/scan", "READ_ONLY_ANALYSIS", "registered-root analysis without writes"),
  exact(
    "/api/v1/recovery/video/reconstruct/preview",
    "READ_ONLY_ANALYSIS",
    "admin-only bounded Movie NFO and full-file evidence preview; creates no identity, inventory, ownership or media mutation"
  ),
  exact(
    "/api/v1/recovery/video/reconstruct-series/preview",
    "READ_ONLY_ANALYSIS",
    "admin-only bounded Series tvshow/episode NFO and full-file evidence preview; creates no identity, inventory, ownership or media mutation"
  ),
  exact(
    "/api/v1/recovery/video/reconstruct-series-pack/preview",
    "READ_ONLY_ANALYSIS",
    "admin-only bounded same-season Series pack evidence preview; creates no identity, inventory, ownership or media mutation"
  ),
  exact(
    "/api/v1/workbench/unregistered-media/analyze",
    "READ_ONLY_ANALYSIS",
    "revalidate and analyze server-derived unknown-media evidence without a plan or filesystem effect"
  ),
  exact(
    "/api/v1/workbench/repairs/preview",
    "READ_ONLY_ANALYSIS",
    "admin-only DB repair preview; revalidates source identity without database or media mutation"
  ),
  exact(
    "/api/v1/workbench/representation-gaps/preview",
    "READ_ONLY_ANALYSIS",
    "admin-only exact-representation evidence preview without database, filesystem or external mutation"
  ),
  exact(
    "/api/v1/podcasts/preview",
    "READ_ONLY_ANALYSIS",
    "fetch + parse one RSS feed in memory; persists nothing"
  ),
  exact(
    "/api/v1/periodicals/preview",
    "READ_ONLY_ANALYSIS",
    "fetch + parse one periodical RSS/Atom feed in memory; persists nothing"
  ),
  exact(
    "/api/v1/assistant/ask",
    "READ_ONLY_ANALYSIS",
    "owner-enabled assistant answer drafted from sanitized read-only health/explanation evidence; no tools and no filesystem or acquisition effects (only an audit event is recorded)"
  ),
  exact(
    "/api/v1/subtitles/search",
    "READ_ONLY_ANALYSIS",
    "bounded subtitle-provider search; returns scored candidates in memory and never places a file"
  ),
  exact(
    "/api/v1/workbench/plans",
    "OPERATIONAL_AUDIT",
    "persist immutable reviewed plan evidence; execution remains gated"
  ),
  parameterized(
    "/api/v1/representation-profiles/:id/retention/:fileAssetId",
    new RegExp(`^/api/v1/representation-profiles/${UUID_PATH}/retention/${UUID_PATH}$`, "i"),
    "OPERATIONAL_AUDIT",
    "admin-only durable representation-retention preview; Observe reaches only the command's plan-only journal/ownership recheck, never job, recycle, or Media Truth mutation"
  ),
  exact(
    "/api/v1/migration/arr/preview",
    "OPERATIONAL_AUDIT",
    "persist immutable migration preview evidence"
  ),
  exact(
    "/api/v1/migration/arr/quality-bases/preview",
    "OPERATIONAL_AUDIT",
    "admin-only immutable review of bounded native quality bases; no profile, assignment, file or job changes"
  ),
  exact(
    "/api/v1/migration/arr/quality-bases/apply",
    "CONFIGURATION_IMPORT",
    "admin-only append of exact reviewed unbound native quality bases and an own-database restore point; no existing profile, assignment, file, external call or job"
  ),
  exact(
    "/api/v1/migration/radarr/links-rules/preview",
    "OPERATIONAL_AUDIT",
    "admin-only immutable review of new Radarr movie links and active release restrictions"
  ),
  exact(
    "/api/v1/migration/radarr/links-rules/apply",
    "CONFIGURATION_IMPORT",
    "admin-only scoped Radarr migration in Observe after a recovery snapshot, limited to database links and active restrictions"
  ),
  exact(
    "/api/v1/migration/sonarr/links-rules/preview",
    "OPERATIONAL_AUDIT",
    "admin-only immutable review of Sonarr episode files, native episode identities and active release restrictions"
  ),
  exact(
    "/api/v1/migration/sonarr/links-rules/apply",
    "CONFIGURATION_IMPORT",
    "admin-only append of reviewed Sonarr episode records, file links and release restrictions in Observe after a recovery snapshot"
  ),
  exact(
    "/api/v1/migration/arr/backup/preview",
    "OPERATIONAL_AUDIT",
    "bounded uploaded configuration backup read and redacted immutable migration preview only; no extraction, configuration apply, media writes, external request or job"
  ),
  exact(
    "/api/v1/migration/arr/apply",
    "CONFIGURATION_IMPORT",
    "owner decision 2026-11-11: admin-only import of a previewed *arr configuration into Mediarr's own tables after a recovery snapshot; no file, external request or job, and every effect the imported settings could cause stays denied. Full takeover needs this import fresh while deny-all is still on"
  ),
  exact(
    "/api/v1/migration/conflict-reviews",
    "OPERATIONAL_AUDIT",
    "ST119 (owner decision 2026-11-11): admin review marks on existing migration preview notes; changes no configuration, media, job or external state"
  ),
  exact(
    "/api/v1/migration/aonarr/preview",
    "OPERATIONAL_AUDIT",
    "persist immutable migration preview evidence"
  ),
  exact(
    "/api/v1/migration/prowlarr/reconcile",
    "OPERATIONAL_AUDIT",
    "read Prowlarr's indexer view and persist a secret-free comparison report; nothing is changed"
  ),
  exact(
    "/api/v1/migration/prowlarr/credentials/preview",
    "READ_ONLY_ANALYSIS",
    "produce a redacted review of credential replacement for existing Prowlarr feeds without persisting configuration"
  ),
  exact(
    "/api/v1/migration/prowlarr/credentials/apply",
    "CONFIGURATION_IMPORT",
    "admin-only key replacement for exact verified existing Prowlarr feeds without jobs, media or upstream changes"
  ),
  exact(
    "/api/v1/migration/prowlarr/takeover",
    "CONFIGURATION_IMPORT",
    "admin-only add of reviewed missing Prowlarr feeds as proxy indexers in Mediarr's own table; Prowlarr is only read and no job or search starts"
  ),
  exact(
    "/api/v1/library/empty-movie-root",
    "CONFIGURATION_IMPORT",
    "admin-only reviewed destination settings for a single empty movie slot; no file transfer or job"
  ),
  exact(
    "/api/v1/migration/shadow/compare",
    "LIBRARY_TRUTH_OBSERVATION",
    "admin-only bounded Radarr/Sonarr history observation plus normal Mediarr search/decision evidence; persists a secret-free comparison report and never acquires or mutates the donor"
  ),
  exact(
    "/api/v1/migration/source-links",
    "CONFIGURATION_IMPORT",
    "owner decision 2026-12-16: admin-only keep of an already-applied donor's sealed API key and path mappings in Mediarr's own table so the import can be repeated; no file, external request or job"
  ),
  exact(
    "/api/v1/migration/source-links/local",
    "CONFIGURATION_IMPORT",
    "admin-only keep of donor keys a local administrator prepared in the container's private tmpfs, for the reviewed revision only; same sealed table write as a kept link, then the prepared file is removed; no external request or job"
  ),
  parameterized(
    "/api/v1/migration/source-links/:id",
    new RegExp(`^/api/v1/migration/source-links/${UUID_PATH}$`, "i"),
    "CONFIGURATION_IMPORT",
    "owner decision 2026-12-16: pause, resume, re-map or forget a kept donor link in Mediarr's own table; nothing imported changes"
  ),
  exact(
    "/api/v1/migration/source-links/sync",
    "CONFIGURATION_IMPORT",
    "owner decision 2026-12-16: enqueue the source sync, which repeats only the reviewed *arr import (migration.arr.backup / migration.arr.apply) and the read-only file and Prowlarr comparisons"
  ),
  exact(
    "/api/v1/migration/source-items/review",
    "CONFIGURATION_IMPORT",
    "owner rule 2026-12-16: admin review of an item a kept donor no longer lists; keeps it or clears only its monitored flag, the way the donor import sets it; never deletes, moves or searches"
  ),
  exact(
    "/api/v1/migration/arr/files/reconcile",
    "LIBRARY_TRUTH_OBSERVATION",
    "enqueue read-only donor/filesystem file-truth reconciliation; no file or external mutation"
  ),
  exact(
    "/api/v1/download-clients/observe",
    "LIBRARY_TRUTH_OBSERVATION",
    "enqueue read-only download-client observation (connection test + job list); no client mutation"
  ),
  parameterized(
    "/api/v1/download-clients/:id/vpn/observe",
    new RegExp(`^/api/v1/download-clients/${UUID_PATH}/vpn/observe$`, "i"),
    "LIBRARY_TRUTH_OBSERVATION",
    "admin-only signed namespace egress observation; records bounded local evidence only, no client pause, resume, configuration or media effect"
  ),
  exact(
    "/api/v1/workbench/scans",
    "LIBRARY_TRUTH_OBSERVATION",
    "admin-only selected-file analysis through the governed read-only job handler; writes job progress/checkpoints only; never imports, moves, renames or acquires"
  ),
  parameterized(
    "/api/v1/workbench/scans/:id/cancel",
    new RegExp(`^/api/v1/workbench/scans/${UUID_PATH}/cancel$`, "i"),
    "LIBRARY_TRUTH_OBSERVATION",
    "current owner/admin cancellation of its verified selected-file observation job; no media or external changes"
  ),
  parameterized(
    "/api/v1/workbench/scans/:id/retry",
    new RegExp(`^/api/v1/workbench/scans/${UUID_PATH}/retry$`, "i"),
    "LIBRARY_TRUTH_OBSERVATION",
    "current owner/admin re-proves selection and queues a fresh governed read-only scan; predecessor evidence retained and no import authority granted"
  ),
  exact(
    "/release-push/test",
    "OPERATIONAL_AUDIT",
    "dry-run ingress that records only an audit event"
  ),
  exact(
    "/api/v1/system/retention/prune",
    "BOOKKEEPING_MAINTENANCE",
    "admin-only bounded pruning of Mediarr's own aged bookkeeping rows (history, released leases, expired challenges); never deletes a file; re-authorized as reviewed MAINTENANCE"
  ),
  exact(
    "/api/v1/library/integrity/scan",
    "LIBRARY_TRUTH_OBSERVATION",
    "owner-approved (2026-11-12) admin-only start of the library integrity scan; it only queues the job, which is re-authorized as reviewed MAINTENANCE and records observed library truth in Mediarr's own database without touching a media file or what is followed"
  ),
] as const;

export const DENY_ALL_EXEMPTION_INVENTORY: readonly DenyAllExemption[] = EXEMPTIONS.map(
  ({ route, classification, rationale }) => ({ route, classification, rationale })
);

export const GATED_EFFECTFUL_TEST_ENDPOINTS = [
  /\/indexers\/[^/]+\/test$/,
  /\/indexers\/definitions\/[^/]+\/test$/,
  /\/integrations\/[^/]+\/test$/,
  /\/notifications\/targets\/[^/]+\/test$/,
  /\/subtitles\/providers\/[^/]+\/test$/,
];

export const GUARDED_PREFIXES = ["/api/", "/compat/", "/release-push", "/webhooks/"];
export const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function isExempt(path: string): boolean {
  return EXEMPTIONS.some((entry) => entry.matches(path));
}

export function exemptionForPath(path: string): DenyAllExemption | null {
  const match = EXEMPTIONS.find((entry) => entry.matches(path));
  return match
    ? { route: match.route, classification: match.classification, rationale: match.rationale }
    : null;
}

export function registerEffectGuard(app: FastifyInstance, db: Db): void {
  const denyAll = async (): Promise<boolean> =>
    (
      await db
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", "runtime.denyAllSideEffects")
        .executeTakeFirst()
    )?.value === "1";

  app.addHook("onRequest", async (req) => {
    if (!MUTATING_METHODS.has(req.method)) return;
    const path = req.url.split("?")[0] ?? req.url;
    if (!GUARDED_PREFIXES.some((prefix) => path.startsWith(prefix))) return;
    if (isExempt(path)) return;
    if (await denyAll()) {
      if (req.method === "POST" && (path === "/api/v1/migration/takeover/acquire" ||
          path === "/api/v1/migration/takeover/acquire-candidate" ||
          path === "/compat/radarr-library/api/v3/movie" ||
          path === "/compat/radarr-library/api/v3/command" ||
          path === "/compat/sonarr-library/api/v3/command")) {
        const row = await db
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", "migration.takeover.state")
          .executeTakeFirst();
        try {
          if (row && JSON.parse(row.value)?.mode === "partial") return;
        } catch {
          /* malformed control state remains denied */
        }
      }
      throw new AppError(
        ErrorCode.EFFECT_DENIED,
        applicationMessage("apiMessage.runtime_is_in_deny_all_264f3c2bde"),
        503,
        { path, method: req.method }
      );
    }
  });
}

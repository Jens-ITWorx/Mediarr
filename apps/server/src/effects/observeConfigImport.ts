/**
 * The reviewed DENY_ALL allowlist for preparing migration configuration (owner decision
 * 2026-11-11, "Configuration import under Observe"). The route half lives in plugins/effectGuard.ts.
 *
 * Full takeover asks for a configuration import younger than 24 hours, while every stage before Full
 * keeps deny-all on. With the import refused there, the only way to refresh it was to switch Observe
 * off, which makes every side effect live at once. The owner chose to allow the import itself.
 *
 * A reviewed operation writes Mediarr's own configuration, a cutover review receipt or one recovery snapshot under
 * its data directory. It starts no job and makes no native or media changes. A path
 * preparation may read the queue and local folders to verify the proposed configuration.
 * The effects that later consume the configuration remain under the same guard.
 */
export interface DenyAllConfigImportExemption {
  /** The exact guard op. */
  op: string;
  rationale: string;
}

export const ARR_QUALITY_BASES_APPLY = "migration.arr.quality-bases.apply";
export const ARR_PROFILE_ROOTS_APPLY = "migration.arr.profile-roots.apply";
export const PREPARE_DOWNLOAD_PATH_MAPPINGS = "download-client.prepare-identity-paths";
export const PREPARE_DELUGE_VIDEO_LABELS = "download-client.prepare-deluge-video-labels";
export const PREPARE_DELUGE_REPLACEMENT = "download-client.prepare-deluge-replacement";
export const PREPARE_EMPTY_MOVIE_ROOT = "library.prepare-empty-movie-root";
export const PROWLARR_CREDENTIALS_APPLY = "migration.prowlarr.credentials.apply";
export const PROWLARR_TAKEOVER_APPLY = "migration.prowlarr.takeover";
export const REGISTRATION_ROOT_APPLY = "migration.registration-root.apply";
export const DAILY_SERVICES_APPLY = "migration.daily-services.apply";
export const REVIEW_DELUGE_REJECTION = "operations.attention.resolve-deluge-rejection";

export const DENY_ALL_CONFIG_IMPORT_INVENTORY: readonly DenyAllConfigImportExemption[] = [
  {
    op: REVIEW_DELUGE_REJECTION,
    rationale: "record a current administrator's explicit review of a terminal Deluge URL rejection before cutover, changing only the stale incident and its receipt",
  },
  {
    op: DAILY_SERVICES_APPLY,
    rationale: "stage the first Plex, subtitle and ntfy settings after a verified snapshot; no remote requests, media processing or delivery jobs",
  },
  {
    op: PREPARE_DELUGE_REPLACEMENT,
    rationale: "register an independently verified empty Deluge with a contained download path and the reviewed labels, without changing legacy jobs or routing state",
  },
  {
    op: PREPARE_EMPTY_MOVIE_ROOT,
    rationale: "store a reviewed per-title destination for an empty movie slot without any transfer, job, shared profile or external change",
  },
  {
    op: PROWLARR_CREDENTIALS_APPLY,
    rationale: "refresh only the connection credentials of existing, verified Prowlarr feeds without adding feeds, jobs or media mutations",
  },
  {
    op: PROWLARR_TAKEOVER_APPLY,
    rationale: "add only the reviewed Prowlarr feeds Mediarr is missing as Prowlarr proxy indexers in Mediarr's own table, after re-reading Prowlarr read-only; nothing changes in Prowlarr and no job or search starts",
  },
  {
    op: PREPARE_DOWNLOAD_PATH_MAPPINGS,
    rationale: "append the verified identical prefixes for an existing Deluge in Observe. Only the client path-mapping settings change, with no job, media or native mutation",
  },
  {
    op: PREPARE_DELUGE_VIDEO_LABELS,
    rationale: "stage only the reviewed movie, series and music label names on the enabled Deluge client without touching jobs, media, or Deluge itself",
  },
  {
    op: "migration.arr.backup",
    rationale:
      "the recovery snapshot taken before the *arr import: one database snapshot under Mediarr's own data directory; no media, library or download path",
  },
  {
    op: "migration.arr.apply",
    rationale:
      "writes the previewed *arr configuration into Mediarr's own tables; no file, external request or job",
  },
  {
    op: ARR_QUALITY_BASES_APPLY,
    rationale: "stage exact previewed unbound native quality profiles and their configuration restore point, without media, external calls, assignments or jobs",
  },
  {
    op: ARR_PROFILE_ROOTS_APPLY,
    rationale: "repair the reviewed imported Arr profile destinations while retaining existing assignments and pinned representations",
  },
  {
    op: REGISTRATION_ROOT_APPLY,
    rationale: "register the reviewed explicit Music, Book or Audiobook mount in Mediarr's own configuration without changing files, profiles, mode or jobs",
  },
  {
    op: "migration.arr.subtitle-default",
    rationale:
      "the Bazarr default language profile, one of Mediarr's own settings rows, written in the import's transaction",
  },
];

const REVIEWED = new Set(DENY_ALL_CONFIG_IMPORT_INVENTORY.map((entry) => entry.op));

/** True only for an op on the reviewed configuration-import allowlist. */
export function isReviewedConfigImportOp(op: string): boolean {
  return REVIEWED.has(op);
}

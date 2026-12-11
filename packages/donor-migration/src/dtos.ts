/**
 * Versioned DTOs mirroring the AoNarr donor schema (source format, NOT the Mediarr shape —
 * MIGRATION_STRATEGY.md). Column names/semantics verified against donor
 * `server/src/db/schema.sql` at M02. The transformation to Mediarr aggregates happens in M14;
 * these types only make the old data readable and testable.
 */

/** Bump when the reader's interpretation of the donor schema changes. */
export const DONOR_DTO_VERSION = 1;

export interface DonorMediaItemDTO {
  id: number;
  /** donor media type key: movie|series|anime|artist|author|audiobook|comic|manga|rom|video|course|adult */
  type: string;
  title: string;
  sortTitle: string | null;
  year: number | null;
  overview: string | null;
  posterUrl: string | null;
  /** parsed from the donor's JSON `external_ids` column, e.g. {"tmdb":"603"} */
  externalIds: Record<string, string>;
  path: string | null;
  rootFolderId: number | null;
  qualityProfileId: number | null;
  monitored: boolean;
  hasFile: boolean;
  quality: string | null;
  protected: boolean;
  status: string | null;
  addedAt: string | null;
  releaseDate: string | null;
}

export interface DonorEpisodeDTO {
  id: number;
  mediaItemId: number;
  seasonNumber: number;
  episodeNumber: number;
  title: string | null;
  airDate: string | null;
  overview: string | null;
  monitored: boolean;
  hasFile: boolean;
  quality: string | null;
  filePath: string | null;
}

export interface DonorSubItemDTO {
  id: number;
  mediaItemId: number;
  title: string;
  releaseDate: string | null;
  externalId: string | null;
  externalProvider: string | null;
  monitored: boolean;
  hasFile: boolean;
  quality: string | null;
  filePath: string | null;
}

export interface DonorRootFolderDTO {
  id: number;
  path: string;
  mediaType: string | null;
}

export interface DonorQualityProfileDTO {
  id: number;
  name: string;
  /** parsed JSON array */
  allowedQualities: string[];
  cutoff: string | null;
  minFormatScore: number | null;
}

export interface DonorQualityDTO {
  id: number;
  name: string;
  rank: number;
  minSizeMb: number | null;
  maxSizeMb: number | null;
  preferredSizeMb: number | null;
}

export interface DonorCustomFormatDTO {
  id: number;
  name: string;
  /** raw JSON condition groups (see fixtures/donor/custom-format-matching.json semantics) */
  patterns: string;
  mediaTypes: string[] | null;
  trashId: string | null;
}

export interface DonorIndexerDTO {
  id: number;
  name: string;
  protocol: string;
  url: string;
  /** secret — carried for migration only, must be redacted from any report */
  apiKey: string | null;
  categories: string | null;
  mediaTypes: string[] | null;
  enabled: boolean;
  priority: number | null;
  config: string | null;
}

export interface DonorDownloadClientDTO {
  id: number;
  name: string;
  type: string;
  host: string | null;
  port: number | null;
  useSsl: boolean;
  username: string | null;
  /** secret — migration only */
  password: string | null;
  /** secret — migration only */
  apiKey: string | null;
  category: string | null;
  enabled: boolean;
  audioOnly: boolean;
}

export interface DonorTagDTO {
  id: number;
  name: string;
}

export interface DonorSettingDTO {
  key: string;
  value: string;
}

export interface DonorSnapshot {
  dtoVersion: typeof DONOR_DTO_VERSION;
  mediaItems: DonorMediaItemDTO[];
  episodes: DonorEpisodeDTO[];
  subItems: DonorSubItemDTO[];
  rootFolders: DonorRootFolderDTO[];
  qualityProfiles: DonorQualityProfileDTO[];
  qualities: DonorQualityDTO[];
  customFormats: DonorCustomFormatDTO[];
  indexers: DonorIndexerDTO[];
  downloadClients: DonorDownloadClientDTO[];
  tags: DonorTagDTO[];
  settings: DonorSettingDTO[];
}

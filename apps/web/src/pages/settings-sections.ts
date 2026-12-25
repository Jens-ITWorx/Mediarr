import type { MessageKey } from "../i18n/messages.js";
import { t } from "../i18n/messages.js";
import { termMatches } from "../lib/forgiving-search.js";

export type SettingsRoute =
  | "/settings"
  | "/settings/profiles"
  | "/settings/release-restrictions"
  | "/subtitles"
  | "/indexers"
  | "/studio"
  | "/import-lists"
  | "/integrations"
  | "/security"
  | "/operations"
  | "/system";

export type SettingsSectionId =
  | "general"
  | "media-management"
  | "profiles"
  | "release-restrictions"
  | "quality-definitions"
  | "custom-formats"
  | "download-clients"
  | "indexers"
  | "import-lists"
  | "connections-notifications"
  | "metadata-providers"
  | "subtitle-providers"
  | "subtitle-profiles"
  | "media-servers"
  | "publishers"
  | "users-security"
  | "api-tokens"
  | "operations"
  | "backup-restore"
  | "updates"
  | "advanced";

export interface SettingsSection {
  id: SettingsSectionId;
  labelKey: MessageKey;
  descriptionKey: MessageKey;
  to: SettingsRoute;
  /** Every directory entry lands on the concrete editor or operator panel it describes. */
  hash: string;
  /** Search terms an operator might type that are not in the label — product names, synonyms. */
  keywords: readonly string[];
  /** Concrete scope or deployment instructions shown before and after navigation. */
  guidance?: string;
}

/** Ignore accents and separators, so “two factor” also finds “two-factor”. */
export function normalizeSettingsText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** All query terms must match; punctuation-only queries behave like an empty search. */
export function matchesSettingsQuery(
  section: SettingsSection,
  query: string,
  translate: (key: MessageKey) => string
): boolean {
  const q = normalizeSettingsText(query);
  if (!q) return true;
  const haystack = normalizeSettingsText(
    [
      translate(section.labelKey),
      translate(section.descriptionKey),
      section.id,
      ...section.keywords,
    ].join(" ")
  );
  // SN035: a small typo still finds the section ("dowloads", "indexr")
  return q.split(/\s+/).every((term) => termMatches(haystack, term));
}

/** Intent groups retain the stable, concrete editor destinations. */
export const SETTINGS_GROUPS = [
  {
    id: "library",
    get label() { return t("residual.organize_your_library_adb6d2"); },
    get description() { return t("residual.folders_naming_quality_release_rules_and_subtitle_pr_6b61f0"); },
    sections: [
      "media-management",
      "profiles",
      "release-restrictions",
      "quality-definitions",
      "custom-formats",
      "subtitle-providers",
      "subtitle-profiles",
    ],
  },
  {
    id: "acquisition",
    get label() { return t("residual.find_and_download_media_26cc8c"); },
    get description() { return t("residual.search_sources_download_engines_and_automatic_additi_267f74"); },
    sections: ["indexers", "download-clients", "import-lists"],
  },
  {
    id: "connections",
    get label() { return t("residual.connect_and_publish_ec65f3"); },
    get description() { return t("residual.metadata_notifications_media_servers_and_audiobook_p_d46ac6"); },
    sections: ["metadata-providers", "connections-notifications", "media-servers", "publishers"],
  },
  {
    id: "access",
    get label() { return t("residual.protect_access_d66570"); },
    get description() { return t("residual.account_security_sessions_and_scoped_api_credentials_b7c67c"); },
    sections: ["users-security", "api-tokens"],
  },
  {
    id: "system",
    get label() { return t("residual.run_and_maintain_mediarr_359679"); },
    get description() { return t("residual.general_preferences_runtime_safety_backups_updates_a_75c8ef"); },
    sections: ["general", "operations", "backup-restore", "updates", "advanced"],
  },
] as const satisfies readonly {
  id: string;
  label: string;
  description: string;
  sections: readonly SettingsSectionId[];
}[];

/**
 * Canonical Settings information architecture. Specialist editors keep their focused routes, but
 * an operator never has to discover configuration through the global application navigation.
 */
export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  {
    id: "general",
    labelKey: "settings.sections.general",
    descriptionKey: "settings.sections.general.description",
    to: "/system",
    hash: "general",
    get guidance() { return t("residual.host_port_and_logging_are_deployment_settings_edit_m_0b1301"); },
    keywords: ["hostname", "port", "ssl", "proxy", "logging"],
  },
  {
    id: "media-management",
    labelKey: "settings.sections.mediaManagement",
    descriptionKey: "settings.sections.mediaManagement.description",
    to: "/studio",
    hash: "media-management",
    get guidance() { return t("residual.this_editor_manages_naming_templates_root_folder_sel_f1346b"); },
    keywords: [
      "naming",
      "rename",
      "folders",
      "root folder",
      "permissions",
      "hardlink",
      "recycle",
      "import",
      "episode format",
      "template",
    ],
  },
  {
    id: "profiles",
    labelKey: "settings.sections.profiles",
    descriptionKey: "settings.sections.profiles.description",
    to: "/settings/profiles",
    hash: "profiles",
    // Resolved at read time: the active catalog loads after this module is evaluated.
    get guidance() {
      return t("settings.sections.profiles.guidance");
    },
    keywords: ["quality profile", "cutoff", "upgrade", "delay profile"],
  },
  {
    id: "release-restrictions",
    labelKey: "settings.sections.releaseRestrictions",
    descriptionKey: "settings.sections.releaseRestrictions.description",
    to: "/settings/release-restrictions",
    hash: "release-restrictions",
    // Resolved at read time: the active catalog loads after this module is evaluated.
    get guidance() {
      return t("settings.sections.releaseRestrictions.guidance");
    },
    keywords: [
      "release profile",
      "must contain",
      "must not contain",
      "preferred words",
      "reject",
      "require",
      "regex",
      "Dutch",
      "tag",
    ],
  },
  {
    id: "quality-definitions",
    labelKey: "settings.sections.qualityDefinitions",
    descriptionKey: "settings.sections.qualityDefinitions.description",
    to: "/studio",
    hash: "quality-definitions",
    keywords: [
      "quality",
      "size limits",
      "bitrate",
      "resolution",
      "1080p",
      "2160p",
      "4k",
      "flac",
      "mp3",
    ],
  },
  {
    id: "custom-formats",
    labelKey: "settings.sections.customFormats",
    descriptionKey: "settings.sections.customFormats.description",
    to: "/studio",
    hash: "custom-formats",
    keywords: [
      "custom format",
      "score",
      "hdr",
      "dolby vision",
      "atmos",
      "codec",
      "x265",
      "hevc",
      "av1",
      "release group",
      "regex",
    ],
  },
  {
    id: "download-clients",
    labelKey: "settings.sections.downloadClients",
    descriptionKey: "settings.sections.downloadClients.description",
    to: "/settings",
    hash: "download-clients",
    keywords: [
      "qbittorrent",
      "deluge",
      "transmission",
      "sabnzbd",
      "nzbget",
      "rtorrent",
      "torrent",
      "usenet",
      "nzb",
      "category",
      "remote path mapping",
      "completed download handling",
      "failed download handling",
    ],
  },
  {
    id: "indexers",
    labelKey: "settings.sections.indexers",
    descriptionKey: "settings.sections.indexers.description",
    to: "/indexers",
    hash: "indexers",
    keywords: [
      "prowlarr",
      "torznab",
      "newznab",
      "jackett",
      "rss",
      "tracker",
      "seeders",
      "minimum seeders",
      "api key",
      "categories",
    ],
  },
  {
    id: "import-lists",
    labelKey: "settings.sections.importLists",
    descriptionKey: "settings.sections.importLists.description",
    to: "/import-lists",
    hash: "import-lists",
    keywords: [
      "trakt",
      "imdb",
      "tmdb list",
      "plex watchlist",
      "letterboxd",
      "mdblist",
      "exclusions",
      "auto add",
    ],
  },
  {
    id: "connections-notifications",
    labelKey: "settings.sections.connectionsNotifications",
    descriptionKey: "settings.sections.connectionsNotifications.description",
    to: "/integrations",
    hash: "connections-notifications",
    keywords: [
      "notification",
      "discord",
      "telegram",
      "email",
      "smtp",
      "webhook",
      "pushover",
      "gotify",
      "ntfy",
      "slack",
      "notifiarr",
      "apprise",
      "pushbullet",
      "join",
      "signal",
      "script",
      "plex",
      "jellyfin",
      "emby",
      "seerr",
      "tdarr",
      "cross-seed",
    ],
  },
  {
    id: "metadata-providers",
    labelKey: "settings.sections.metadataProviders",
    descriptionKey: "settings.sections.metadataProviders.description",
    to: "/integrations",
    hash: "metadata-providers",
    keywords: [
      "tmdb",
      "thetvdb",
      "tvdb",
      "musicbrainz",
      "comicvine",
      "igdb",
      "twitch",
      "game covers",
      "open library",
      "audible",
      "api key",
      "artwork",
      "poster",
      "metadata",
    ],
  },
  {
    id: "subtitle-providers",
    labelKey: "settings.sections.subtitleProviders",
    descriptionKey: "settings.sections.subtitleProviders.description",
    to: "/subtitles",
    hash: "providers",
    keywords: [
      "subtitle",
      "bazarr",
      "opensubtitles",
      "subtitle provider",
      "subtitle translation",
      "translation provider",
      "libretranslate",
      "translation endpoint",
      "api key",
      "credentials",
      "language",
      "forced",
      "hearing impaired",
      "srt",
    ],
  },
  {
    id: "subtitle-profiles",
    labelKey: "settings.sections.subtitleProfiles",
    descriptionKey: "settings.sections.subtitleProfiles.description",
    to: "/subtitles",
    hash: "profiles",
    keywords: ["subtitle language", "language profiles", "default subtitle profile", "forced", "hearing impaired", "sdh"],
  },
  {
    id: "media-servers",
    labelKey: "settings.sections.mediaServers",
    descriptionKey: "settings.sections.mediaServers.description",
    to: "/integrations",
    hash: "media-servers",
    keywords: ["plex", "jellyfin", "emby", "library refresh", "media server"],
  },
  {
    id: "publishers",
    labelKey: "settings.sections.publishers",
    descriptionKey: "settings.sections.publishers.description",
    to: "/integrations",
    hash: "publishers",
    keywords: ["audiobookshelf", "publish", "audiobook", "podcast", "m4b"],
  },
  {
    id: "users-security",
    labelKey: "settings.sections.usersSecurity",
    descriptionKey: "settings.sections.usersSecurity.description",
    to: "/security",
    hash: "users-security",
    keywords: [
      "password",
      "passkey",
      "webauthn",
      "windows hello",
      "touch id",
      "security key",
      "fido2",
      "mfa",
      "two-factor",
      "totp",
      "oidc",
      "sso",
      "session",
      "recovery codes",
      "user",
    ],
  },
  {
    id: "api-tokens",
    labelKey: "settings.sections.apiTokens",
    descriptionKey: "settings.sections.apiTokens.description",
    to: "/security",
    hash: "api-tokens",
    keywords: ["api token", "api key", "scoped token", "feed token", "calendar feed", "ical"],
  },
  {
    id: "operations",
    labelKey: "settings.sections.operations",
    descriptionKey: "settings.sections.operations.description",
    to: "/operations",
    hash: "operations",
    keywords: [
      "observe",
      "shadow",
      "mode",
      "attention",
      "incidents",
      "runtime mode",
      "dry run",
      "mutation",
    ],
  },
  {
    id: "backup-restore",
    labelKey: "settings.sections.backupRestore",
    descriptionKey: "settings.sections.backupRestore.description",
    to: "/system",
    hash: "backup-restore",
    keywords: ["backup", "restore", "export", "snapshot", "disaster recovery", "secrets key"],
  },
  {
    id: "updates",
    labelKey: "settings.sections.updates",
    descriptionKey: "settings.sections.updates.description",
    to: "/system",
    hash: "updates",
    keywords: ["update", "version", "release", "changelog", "revision", "deploy"],
  },
  {
    id: "advanced",
    labelKey: "settings.sections.advanced",
    descriptionKey: "settings.sections.advanced.description",
    to: "/system",
    hash: "advanced",
    keywords: [
      "advanced",
      "resource policy",
      "governor",
      "concurrency",
      "rate limit",
      "jobs",
      "scheduler",
      "diagnostics",
      "logs",
    ],
  },
] as const;

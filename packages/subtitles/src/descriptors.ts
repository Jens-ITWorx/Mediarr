/**
 * Subtitle provider descriptors (§31).
 *
 * The engine already treats providers generically (`SubtitleProviderAdapter`). What was missing is
 * the machine-readable CONTRACT around each one: how it authenticates, what it can actually do, how
 * hard it may be hit, and under what terms. Subtitle Studio reads these descriptors instead of
 * hardcoding per-provider behavior — so adding a provider never means adding a branch to the UI.
 *
 * This deliberately mirrors the metadata layer's `PROVIDER_DESCRIPTORS` model, because the governance
 * problem is the same one: a provider's API terms, its source licence and any commercial rights are
 * three different things, and conflating them is how a project ends up shipping something it may not.
 */

import { GESTDOWN_DEFAULT_BASE_URL } from "./gestdown.js";
import { OPENSUBTITLES_DEFAULT_BASE_URL } from "./opensubtitles.js";
import { PODNAPISI_DEFAULT_BASE_URL } from "./podnapisi.js";

export type SubtitleProviderAuth = "none" | "api-key" | "username-password";

export interface SubtitleProviderCapabilities {
  /** can match by file hash, not just title — a hash match is near-certain, so scoring weights it */
  hashMatching: boolean;
  /** reports the "forced" (foreign-parts-only) flag */
  forcedFlag: boolean;
  /** reports the hearing-impaired flag */
  hearingImpairedFlag: boolean;
  /** supports episode-level (TV) lookups */
  episodes: boolean;
  /** supports movie lookups */
  movies: boolean;
  /** subtitle formats the provider serves */
  formats: string[];
}

export interface SubtitleProviderUsage {
  /** how sensitive the provider is to request velocity — drives the engine's throttling */
  velocitySensitivity: "low" | "medium" | "high";
  /** attribution is required when redistributing/displaying results */
  attributionRequired: boolean;
  /** the deployer may use it commercially (per the provider's own terms) */
  commercialUse: "yes" | "no" | "unclear";
  /** the provider's terms, so the operator can read them rather than trust us */
  termsUrl: string | null;
  /** anything the operator should know before enabling it */
  usageNotice: string | null;
}

export interface SubtitleProviderDescriptor {
  key: string;
  label: string;
  auth: SubtitleProviderAuth;
  /** true when the provider works with no configuration at all */
  keyless: boolean;
  /** upstream this provider actually sources from, when it is a proxy/aggregator */
  sources: string[];
  capabilities: SubtitleProviderCapabilities;
  usage: SubtitleProviderUsage;
  /** default engine priority (lower runs first) */
  defaultPriority: number;
  /**
   * The provider's own API origin. A configured provider cookie is bound to this origin and is
   * never sent anywhere else (master TODO 186).
   */
  defaultBaseUrl: string;
  /**
   * The provider also accepts an optional account (username + password) on top of its key, e.g.
   * OpenSubtitles, whose login raises the daily download quota.
   */
  optionalAccount?: boolean;
}

export const SUBTITLE_PROVIDER_DESCRIPTORS: Record<string, SubtitleProviderDescriptor> = {
  opensubtitles: {
    key: "opensubtitles",
    label: "OpenSubtitles",
    auth: "api-key",
    keyless: false,
    sources: ["opensubtitles.com"],
    capabilities: {
      hashMatching: true,
      forcedFlag: true,
      hearingImpairedFlag: true,
      episodes: true,
      movies: true,
      formats: ["srt"],
    },
    usage: {
      velocitySensitivity: "high",
      attributionRequired: false,
      commercialUse: "unclear",
      termsUrl: "https://www.opensubtitles.com/en/terms",
      usageNotice:
        "Requires a personal API key. Download quotas are enforced per account and per day; add your OpenSubtitles username and password to use your account's quota. The engine backs off on 429 rather than burning the quota.",
    },
    defaultPriority: 0,
    defaultBaseUrl: OPENSUBTITLES_DEFAULT_BASE_URL,
    optionalAccount: true,
  },
  gestdown: {
    key: "gestdown",
    label: "Gestdown (Addic7ed proxy)",
    auth: "none",
    keyless: true,
    sources: ["addic7ed.com", "supersubtitles.com"],
    capabilities: {
      hashMatching: false,
      forcedFlag: false,
      hearingImpairedFlag: true,
      // Addic7ed is a TV-subtitle community — this provider is deliberately episodes-only rather
      // than pretending to serve movies badly.
      episodes: true,
      movies: false,
      formats: ["srt"],
    },
    usage: {
      velocitySensitivity: "medium",
      attributionRequired: true,
      commercialUse: "no",
      termsUrl: "https://www.gestdown.info/",
      usageNotice:
        "A community proxy in front of Addic7ed. Keyless, but rate limited (429) and it may answer 423 while a show's data refreshes — that is a retry-later, not a failure.",
    },
    defaultPriority: 10,
    defaultBaseUrl: GESTDOWN_DEFAULT_BASE_URL,
  },
  podnapisi: {
    key: "podnapisi",
    label: "Podnapisi",
    auth: "none",
    keyless: true,
    sources: ["podnapisi.net"],
    capabilities: {
      hashMatching: false,
      forcedFlag: false,
      hearingImpairedFlag: true,
      episodes: true,
      movies: true,
      formats: ["srt"],
    },
    usage: {
      velocitySensitivity: "medium",
      attributionRequired: true,
      commercialUse: "no",
      termsUrl: "https://www.podnapisi.net/",
      usageNotice:
        "A keyless community catalogue for movies and episodes. Matching is by title and release name only (no file hash), so candidates are scored on release evidence; the engine backs off on 429/503.",
    },
    defaultPriority: 20,
    defaultBaseUrl: PODNAPISI_DEFAULT_BASE_URL,
  },
};

export function subtitleProviderDescriptor(key: string): SubtitleProviderDescriptor | null {
  return Object.hasOwn(SUBTITLE_PROVIDER_DESCRIPTORS, key)
    ? SUBTITLE_PROVIDER_DESCRIPTORS[key]!
    : null;
}

/** Providers that can serve a given media kind — Studio uses this instead of per-provider branches. */
export function providersForKind(kind: "movie" | "episode"): SubtitleProviderDescriptor[] {
  return Object.values(SUBTITLE_PROVIDER_DESCRIPTORS).filter((d) =>
    kind === "movie" ? d.capabilities.movies : d.capabilities.episodes
  );
}

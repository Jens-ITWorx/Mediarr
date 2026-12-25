import { downloadGlobalPauseReceiptSchema, downloadGlobalPauseReviewSchema, type DownloadGlobalPauseReview } from "@mediarr/contracts";
import { t } from "../i18n/messages.js";

/** FE101: the review the server returned for one global pause/resume. */
export function readGlobalPauseReview(value: unknown, action: "pause" | "resume"): DownloadGlobalPauseReview {
  const parsed = downloadGlobalPauseReviewSchema.safeParse(value);
  if (!parsed.success || parsed.data.action !== action) throw new Error(t("globalPause.invalid"));
  return parsed.data;
}

export interface GlobalPauseSummary {
  confirmed: number;
  unconfirmed: number;
  changed: number;
  /** reviewed but not attempted because the batch stopped (Observe or lost authority) */
  notAttempted: number;
}
/** FE101: what happened to each reviewed download; nothing is assumed for a missing result. */
export function summarizeGlobalPause(value: unknown, action: "pause" | "resume", requested: readonly string[]): GlobalPauseSummary {
  const parsed = downloadGlobalPauseReceiptSchema.safeParse(value);
  if (!parsed.success || parsed.data.action !== action) throw new Error(t("globalPause.invalid"));
  const wanted = new Set(requested);
  const summary: GlobalPauseSummary = { confirmed: 0, unconfirmed: 0, changed: 0, notAttempted: 0 };
  const seen = new Set<string>();
  for (const result of parsed.data.results) {
    if (!wanted.has(result.grabId) || seen.has(result.grabId)) throw new Error(t("globalPause.invalid"));
    seen.add(result.grabId);
    summary[result.outcome]++;
  }
  summary.notAttempted = requested.length - seen.size;
  return summary;
}

export interface FollowedSuggestion {
  grabId: string;
  title: string;
  seriesTitle: string;
  season: number;
  episode: number;
  lastPlayedAt: string;
  downloadClientId: string;
  externalClientJobId: string;
}
export interface FollowedPriority {
  recentDays: number;
  suggestions: FollowedSuggestion[];
  backfill: number;
}
const isText = (value: unknown, max = 2048): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** FE012: strict reader; a malformed row drops the whole answer rather than showing a guess. */
export function readFollowedPriority(value: unknown): FollowedPriority {
  const raw = value as Partial<FollowedPriority> | null;
  if (!raw || typeof raw !== "object" || !isCount(raw.recentDays) || !isCount(raw.backfill) || !Array.isArray(raw.suggestions) || raw.suggestions.length > 50)
    throw new Error(t("followedPriority.invalid"));
  const suggestions = raw.suggestions.map((row: Partial<FollowedSuggestion>) => {
    if (!row || !isText(row.grabId, 64) || !isText(row.title) || !isText(row.seriesTitle) || !isCount(row.season) || !isCount(row.episode) ||
      !isText(row.lastPlayedAt, 64) || !isText(row.downloadClientId, 128) || !isText(row.externalClientJobId, 512))
      throw new Error(t("followedPriority.invalid"));
    return row as FollowedSuggestion;
  });
  return { recentDays: raw.recentDays, backfill: raw.backfill, suggestions };
}
export const episodeCode = (season: number, episode: number) =>
  `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;

export interface HeldGrab {
  id: string;
  title: string;
  resourceRef: string;
  clientId: string;
  clientName: string | null;
  heldAt: string;
}
/** FE082: held grabs grouped per client for the outage banner. */
export function readHeldGrabs(value: unknown): { enabled: boolean; held: HeldGrab[] } {
  const raw = value as { enabled?: unknown; held?: unknown } | null;
  if (!raw || typeof raw.enabled !== "boolean" || !Array.isArray(raw.held) || raw.held.length > 200) throw new Error(t("heldGrabs.invalid"));
  const held = raw.held.map((row: Partial<HeldGrab>) => {
    if (!row || !isText(row.id, 64) || !isText(row.title) || !isText(row.resourceRef, 512) || !isText(row.clientId, 128) || !isText(row.heldAt, 64) ||
      !(row.clientName === null || isText(row.clientName, 512)))
      throw new Error(t("heldGrabs.invalid"));
    return row as HeldGrab;
  });
  return { enabled: raw.enabled, held };
}
export function heldGrabsByClient(held: readonly HeldGrab[]): { clientId: string; clientName: string | null; count: number; since: string }[] {
  const groups = new Map<string, { clientId: string; clientName: string | null; count: number; since: string }>();
  for (const row of held) {
    const group = groups.get(row.clientId) ?? { clientId: row.clientId, clientName: row.clientName, count: 0, since: row.heldAt };
    group.count++;
    if (row.heldAt < group.since) group.since = row.heldAt;
    groups.set(row.clientId, group);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || a.clientId.localeCompare(b.clientId));
}

export interface UpgradeStopRule {
  watched: boolean;
  afterYears: number | null;
}
export interface AcquisitionOptIns {
  holdGrabs: boolean;
  subtitleTags: { id: number; label: string }[];
  tagSubtitleProfile: { tagId: number; profileId: string; missing: boolean } | null;
  tagSubtitleProfileInvalid: boolean;
  foreignAudioSubtitleProfile: { id: string; name: string | null; missing: boolean } | null;
  familyDutchAudioScore: number | null;
  upgradeStop: Record<string, UpgradeStopRule>;
  /** free space every library import leaves; bytes null = the default is in force */
  importMinFreeSpace: ImportMinFreeSpace;
  revisionPreference: RevisionPreferenceSetting;
  languageProfiles: { id: string; name: string }[];
  qualityProfiles: { id: string; name: string }[];
}
export interface ImportMinFreeSpace {
  bytes: number | null;
  defaultBytes: number;
  donors: { app: string; location: string; bytes: number; at: string }[];
}
const MAX_FLOOR = 10 * 1024 ** 4;
const isFloor = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_FLOOR;

/** The floor is a safety value: an unreadable answer throws instead of showing a floor that is not in force. */
function readImportMinFreeSpace(value: unknown): ImportMinFreeSpace {
  const raw = value as Partial<ImportMinFreeSpace> | null;
  if (!raw || typeof raw !== "object" || (raw.bytes !== null && !isFloor(raw.bytes)) || !isFloor(raw.defaultBytes) || !Array.isArray(raw.donors))
    throw new Error(t("acquisitionOptIns.invalid"));
  return {
    bytes: raw.bytes ?? null,
    defaultBytes: raw.defaultBytes,
    donors: raw.donors.filter((row) => row && isText(row.app, 32) && isText(row.location) && isFloor(row.bytes) && isText(row.at, 64)),
  };
}

const GIB = 1024 ** 3;
/** Gibibytes as typed (comma or dot decimals) to whole bytes; empty means "use the default". */
export function parseFloorGib(raw: string): number | null | "invalid" {
  const text = raw.trim().replace(",", ".");
  if (text === "") return null;
  if (!/^\d{1,5}(\.\d{1,3})?$/.test(text)) return "invalid";
  const bytes = Math.round(Number(text) * GIB);
  return bytes <= MAX_FLOOR ? bytes : "invalid";
}
export const floorGib = (bytes: number): string => String(Math.round((bytes / GIB) * 1000) / 1000);

export const REVISION_PREFERENCES = ["preferAndUpgrade", "doNotUpgrade", "doNotPrefer"] as const;
export type RevisionPreference = (typeof REVISION_PREFERENCES)[number];
export interface RevisionPreferenceSetting {
  movie?: RevisionPreference;
  series?: RevisionPreference;
  donors: { app: string; location: string; value: RevisionPreference; at: string }[];
}
const isRevision = (value: unknown): value is RevisionPreference =>
  typeof value === "string" && (REVISION_PREFERENCES as readonly string[]).includes(value);

/** An unknown stored value shows as the default, which is also what the server applies. */
function readRevisionPreference(value: unknown): RevisionPreferenceSetting {
  const raw = value as Partial<Record<string, unknown>> | null;
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.donors)) throw new Error(t("acquisitionOptIns.invalid"));
  return {
    ...(isRevision(raw.movie) ? { movie: raw.movie } : {}),
    ...(isRevision(raw.series) ? { series: raw.series } : {}),
    donors: (raw.donors as Partial<RevisionPreferenceSetting["donors"][number]>[]).filter(
      (row): row is RevisionPreferenceSetting["donors"][number] =>
        !!row && isText(row.app, 32) && isText(row.location) && isRevision(row.value) && isText(row.at, 64)),
  };
}

/** Opt-in rules: anything malformed reads as "off" in the summary, never as on. */
export function readAcquisitionOptIns(value: unknown): AcquisitionOptIns {
  const raw = value as Partial<AcquisitionOptIns> | null;
  if (!raw || typeof raw !== "object" || typeof raw.holdGrabs !== "boolean" || !Array.isArray(raw.languageProfiles) || !Array.isArray(raw.qualityProfiles))
    throw new Error(t("acquisitionOptIns.invalid"));
  const rules: Record<string, UpgradeStopRule> = {};
  for (const [id, rule] of Object.entries(raw.upgradeStop ?? {}))
    if (rule && typeof rule.watched === "boolean" && (rule.afterYears === null || (Number.isInteger(rule.afterYears) && rule.afterYears >= 1 && rule.afterYears <= 50)))
      rules[id] = { watched: rule.watched, afterYears: rule.afterYears };
  const score = raw.familyDutchAudioScore;
  const languageProfiles = raw.languageProfiles.filter((row) => row && isText(row.id, 128) && typeof row.name === "string");
  const subtitleTags = Array.isArray(raw.subtitleTags)
    ? raw.subtitleTags.filter((tag) => tag && isCount(tag.id) && tag.id > 0 && isText(tag.label) && tag.label.trim())
    : [];
  const tagRule = raw.tagSubtitleProfile;
  const tagSubtitleProfile = tagRule && isCount(tagRule.tagId) && tagRule.tagId > 0 &&
      isText(tagRule.profileId, 128) && typeof tagRule.missing === "boolean"
    ? {
        tagId: tagRule.tagId,
        profileId: tagRule.profileId,
        missing: tagRule.missing || !subtitleTags.some((tag) => tag.id === tagRule.tagId) ||
          !languageProfiles.some((profile) => profile.id === tagRule.profileId),
      }
    : null;
  return {
    holdGrabs: raw.holdGrabs,
    subtitleTags,
    tagSubtitleProfile,
    tagSubtitleProfileInvalid: raw.tagSubtitleProfileInvalid === true || (tagRule != null && !tagSubtitleProfile) || tagSubtitleProfile?.missing === true,
    foreignAudioSubtitleProfile: raw.foreignAudioSubtitleProfile && isText(raw.foreignAudioSubtitleProfile.id, 128) ? raw.foreignAudioSubtitleProfile : null,
    familyDutchAudioScore: typeof score === "number" && Number.isInteger(score) && score >= 1 && score <= 10_000 ? score : null,
    upgradeStop: rules,
    importMinFreeSpace: readImportMinFreeSpace((raw as { importMinFreeSpace?: unknown }).importMinFreeSpace),
    revisionPreference: readRevisionPreference((raw as { revisionPreference?: unknown }).revisionPreference),
    languageProfiles,
    qualityProfiles: raw.qualityProfiles.filter((row) => row && isText(row.id, 128) && typeof row.name === "string"),
  };
}

/** How many opt-in rules are switched on (for the panel heading). */
export function activeOptInCount(optIns: AcquisitionOptIns): number {
  return [optIns.holdGrabs, optIns.foreignAudioSubtitleProfile !== null, optIns.familyDutchAudioScore !== null,
    optIns.tagSubtitleProfile !== null && !optIns.tagSubtitleProfileInvalid].filter(Boolean).length +
    Object.keys(optIns.upgradeStop).length;
}

/** FE014: a short sentence for one profile's rule. */
export function describeUpgradeStop(rule: UpgradeStopRule | undefined): string {
  if (!rule || (!rule.watched && rule.afterYears === null)) return t("upgradeStop.off");
  if (rule.watched && rule.afterYears !== null) return t("upgradeStop.watchedOrAge", { years: rule.afterYears });
  if (rule.watched) return t("upgradeStop.watched");
  return t("upgradeStop.age", { years: rule.afterYears! });
}

/** Parse a free-typed years box: empty = no age limit; anything else must be 1–50. */
export function parseYears(raw: string): number | null | "invalid" {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^\d{1,2}$/.test(trimmed)) return "invalid";
  const value = Number(trimmed);
  return value >= 1 && value <= 50 ? value : "invalid";
}
/** Parse the Dutch-audio bonus: empty = off; else 1–10000. */
export function parseBonus(raw: string): number | null | "invalid" {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^\d{1,5}$/.test(trimmed)) return "invalid";
  const value = Number(trimmed);
  return value >= 1 && value <= 10_000 ? value : "invalid";
}

export interface UpgradeStopExplanation {
  configured: { profileId: string; profileName: string | null; rule: UpgradeStopRule }[];
  items: number;
  stopped: { watched: number; age: number };
}
/** FE014: the per-title explanation; malformed input is an error, never a guessed "stopped". */
export function readUpgradeStopExplanation(value: unknown): UpgradeStopExplanation {
  const raw = value as Partial<UpgradeStopExplanation> | null;
  if (!raw || !Array.isArray(raw.configured) || !isCount(raw.items) || !raw.stopped || !isCount(raw.stopped.watched) || !isCount(raw.stopped.age))
    throw new Error(t("upgradeStopExplain.invalid"));
  const configured = raw.configured.map((entry) => {
    if (!entry || !isText(entry.profileId, 128) || !(entry.profileName === null || typeof entry.profileName === "string") || !entry.rule ||
      typeof entry.rule.watched !== "boolean" || !(entry.rule.afterYears === null || isCount(entry.rule.afterYears)))
      throw new Error(t("upgradeStopExplain.invalid"));
    return entry;
  });
  return { configured, items: raw.items, stopped: { watched: raw.stopped.watched, age: raw.stopped.age } };
}

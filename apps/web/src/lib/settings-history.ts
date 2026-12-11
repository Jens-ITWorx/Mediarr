import { t, type MessageKey } from "../i18n/messages.js";
import { SETTINGS_SECTIONS, type SettingsSection, type SettingsSectionId } from "../pages/settings-sections.js";
import { readablePath } from "./settings-change-review.js";

/** ST003: one recorded settings change (GET /settings/history). Field names only, never values. */
export type SettingsHistoryAction = "added" | "changed" | "removed" | "applied";
export interface SettingsHistoryEntry {
  id: string;
  at: string;
  actor: { id: string; username: string | null } | null;
  area: string;
  action: SettingsHistoryAction;
  method: string;
  route: string;
  params: Record<string, string>;
  fields: string[];
}
export interface SettingsHistoryPage {
  entries: SettingsHistoryEntry[];
  next: string | null;
}

export const SETTINGS_HISTORY_AREAS = [
  "runtime",
  "planned-change",
  "undo",
  "download-clients",
  "indexers",
  "notifications",
  "import-lists",
  "integrations",
  "metadata",
  "naming",
  "profiles",
  "representation-profiles",
  "delay-profiles",
  "subtitles",
  "storage",
  "updates",
  "creators",
  "users",
  "tokens",
  "root-folders",
  "automation",
  "config-import",
  "general",
] as const;
export type SettingsHistoryArea = (typeof SETTINGS_HISTORY_AREAS)[number];

const ACTIONS: readonly SettingsHistoryAction[] = ["added", "changed", "removed", "applied"];
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** Fail-closed: any unexpected shape throws, so a half-read history is never shown as complete. */
export function parseSettingsHistory(value: unknown): SettingsHistoryPage {
  if (!isObject(value) || !Array.isArray(value.entries) || !(value.next === null || typeof value.next === "string"))
    throw new Error(t("settingsHistory.invalid"));
  for (const entry of value.entries) {
    if (
      !isObject(entry) ||
      typeof entry.id !== "string" ||
      typeof entry.at !== "string" ||
      !Number.isFinite(Date.parse(entry.at)) ||
      typeof entry.area !== "string" ||
      !ACTIONS.includes(entry.action as SettingsHistoryAction) ||
      typeof entry.route !== "string" ||
      !isObject(entry.params) ||
      !Array.isArray(entry.fields) ||
      !entry.fields.every((field) => typeof field === "string") ||
      !(
        entry.actor === null ||
        (isObject(entry.actor) &&
          typeof entry.actor.id === "string" &&
          (entry.actor.username === null || typeof entry.actor.username === "string"))
      )
    )
      throw new Error(t("settingsHistory.invalid"));
  }
  return value as unknown as SettingsHistoryPage;
}

/** An area outside the known list still reads as itself, never as something else. */
export function areaLabel(area: string): string {
  return (SETTINGS_HISTORY_AREAS as readonly string[]).includes(area)
    ? t(`settingsHistory.area.${area}` as MessageKey)
    : area;
}

export function actionLabel(action: SettingsHistoryAction): string {
  return t(`settingsHistory.action.${action}`);
}

const AREA_SECTION: Record<SettingsHistoryArea, SettingsSectionId> = {
  runtime: "operations",
  "planned-change": "operations",
  undo: "operations",
  "download-clients": "download-clients",
  indexers: "indexers",
  notifications: "connections-notifications",
  "import-lists": "import-lists",
  integrations: "media-servers",
  metadata: "metadata-providers",
  naming: "media-management",
  profiles: "profiles",
  "representation-profiles": "profiles",
  "delay-profiles": "profiles",
  subtitles: "subtitle-profiles",
  storage: "media-management",
  updates: "updates",
  creators: "advanced",
  users: "users-security",
  tokens: "api-tokens",
  "root-folders": "media-management",
  automation: "operations",
  "config-import": "backup-restore",
  general: "general",
};

/** Where the operator opens the area's settings; null for an unknown area (no blind link). */
export function areaSection(area: string): SettingsSection | null {
  const id = AREA_SECTION[area as SettingsHistoryArea];
  return id ? (SETTINGS_SECTIONS.find((section) => section.id === id) ?? null) : null;
}

/** "Codec, Target" — the submitted field names in words; values are never part of the history. */
export function fieldsText(fields: readonly string[]): string {
  return fields.map((field) => readablePath([field])).join(", ");
}

/** Who made the change; a removed account or an API token without a user still says so. */
export function actorText(entry: SettingsHistoryEntry): string {
  if (!entry.actor) return t("settingsHistory.actor.system");
  return entry.actor.username ?? t("settingsHistory.actor.removed");
}

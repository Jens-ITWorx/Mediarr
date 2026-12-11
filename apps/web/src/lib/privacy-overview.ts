import { t, type MessageKey } from "../i18n/messages.js";

/**
 * FE124: the privacy overview per external service. The server lists what is configured (names
 * and kinds only); this groups it by what each kind of service receives. Inactive services are
 * listed separately: configured, but nothing goes to them now.
 */
export const PRIVACY_CATEGORIES = [
  "metadata",
  "indexer",
  "downloadClient",
  "mediaServer",
  "requests",
  "transcode",
  "soulseek",
  "notification",
  "webPush",
  "subtitles",
  "assistant",
] as const;
export type PrivacyCategory = (typeof PRIVACY_CATEGORIES)[number];

export interface PrivacyFlow {
  category: PrivacyCategory;
  name: string;
  kind: string;
  active: boolean;
}

/** Where each category is switched off (its own settings surface). */
export const PRIVACY_SETTINGS_LINK: Record<PrivacyCategory, string> = {
  metadata: "/integrations#metadata-providers",
  indexer: "/indexers#indexers",
  downloadClient: "/settings#download-clients",
  mediaServer: "/integrations#media-servers",
  requests: "/integrations#media-servers",
  transcode: "/integrations#media-servers",
  soulseek: "/integrations#media-servers",
  notification: "/integrations#connections-notifications",
  webPush: "/integrations#web-push",
  subtitles: "/subtitles#providers",
  assistant: "/operations",
};

export function parsePrivacyFlows(raw: unknown): PrivacyFlow[] {
  const flows = (raw as { flows?: unknown } | null)?.flows;
  if (!Array.isArray(flows)) throw new Error(t("privacyOverview.invalid"));
  return flows.flatMap((flow): PrivacyFlow[] => {
    const value = flow as Partial<Record<keyof PrivacyFlow, unknown>>;
    if (!PRIVACY_CATEGORIES.includes(value.category as PrivacyCategory)) return [];
    if (typeof value.name !== "string" || typeof value.kind !== "string" || typeof value.active !== "boolean") return [];
    return [{ category: value.category as PrivacyCategory, name: value.name.slice(0, 80), kind: value.kind.slice(0, 40), active: value.active }];
  });
}

export interface PrivacyGroup {
  category: PrivacyCategory;
  active: PrivacyFlow[];
  inactive: PrivacyFlow[];
}

/** Groups in a fixed order; a category with nothing configured is left out. */
export function groupPrivacyFlows(flows: readonly PrivacyFlow[]): PrivacyGroup[] {
  return PRIVACY_CATEGORIES.flatMap((category): PrivacyGroup[] => {
    const inCategory = flows.filter((flow) => flow.category === category);
    if (inCategory.length === 0) return [];
    return [{ category, active: inCategory.filter((flow) => flow.active), inactive: inCategory.filter((flow) => !flow.active) }];
  });
}

export const privacyCategoryLabel = (category: PrivacyCategory): string => t(`privacyOverview.cat.${category}` as MessageKey);
export const privacyCategorySends = (category: PrivacyCategory): string => t(`privacyOverview.sends.${category}` as MessageKey);

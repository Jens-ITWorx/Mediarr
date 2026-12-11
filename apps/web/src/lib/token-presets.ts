import { t, type MessageKey } from "../i18n/messages.js";

/** ST099: well-known consumers and the narrowest scopes they need. */
export interface TokenPreset {
  id: string;
  label: MessageKey;
  name: string;
  scopes: string[];
}

export const TOKEN_PRESETS: readonly TokenPreset[] = [
  { id: "prometheus", label: "tokenPresets.prometheus", name: "Prometheus", scopes: ["metrics"] },
  { id: "seerr", label: "tokenPresets.seerr", name: "Seerr", scopes: ["compat:radarr", "compat:sonarr"] },
  {
    id: "homepage",
    label: "tokenPresets.homepage",
    name: "Homepage widget",
    scopes: ["compat:radarr", "compat:sonarr", "compat:lidarr"],
  },
  { id: "calendar", label: "tokenPresets.calendar", name: "Calendar app", scopes: ["calendar-feed"] },
];

export function tokenPresetLabel(preset: TokenPreset): string {
  return t(preset.label);
}

/** ST098: how many days remain before a token expires; null when it never does or is gone. */
export const REPLACEMENT_WINDOW_DAYS = 7;

export function daysUntilExpiry(
  token: { expiresAt: string | null; expired: boolean; revokedAt: string | null },
  now: number = Date.now()
): number | null {
  if (!token.expiresAt || token.expired || token.revokedAt) return null;
  const at = Date.parse(token.expiresAt);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, Math.ceil((at - now) / 86_400_000));
}

/** ST098: a token close to expiry offers a replacement with the same name and scopes. */
export function needsReplacement(
  token: { expiresAt: string | null; expired: boolean; revokedAt: string | null },
  now: number = Date.now()
): boolean {
  const days = daysUntilExpiry(token, now);
  return days != null && days <= REPLACEMENT_WINDOW_DAYS;
}
